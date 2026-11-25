// Installation de S-Drive comme application (PWA) : bureau Windows/Mac/Linux, Android, iPhone.
// Le navigateur envoie « beforeinstallprompt » très tôt : on le capture dès le chargement.

type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }

let deferred: InstallPrompt | null = null
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((l) => l())

export function initInstall(): void {
	window.addEventListener('beforeinstallprompt', (e) => {
		e.preventDefault()
		deferred = e as InstallPrompt
		notify()
	})
	window.addEventListener('appinstalled', () => {
		deferred = null
		notify()
	})
	// Le service worker rend l'application installable (HTTPS ou localhost uniquement)
	if ('serviceWorker' in navigator && window.isSecureContext) {
		navigator.serviceWorker.register('/sw.js').catch(() => { /* installation manuelle encore possible */ })
	}
}

export function onInstallChange(fn: () => void): () => void {
	listeners.add(fn)
	return () => listeners.delete(fn)
}

export const canPrompt = () => deferred !== null

export const isInstalled = () =>
	window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true

export type Platform = 'ios' | 'android' | 'desktop'
export function platform(): Platform {
	const ua = navigator.userAgent
	if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ios'
	if (/Android/i.test(ua)) return 'android'
	return 'desktop'
}

/** Ouvre la fenêtre d'installation du navigateur. Renvoie true si l'utilisateur a accepté. */
export async function promptInstall(): Promise<boolean> {
	if (!deferred) return false
	const p = deferred
	deferred = null
	notify()
	await p.prompt()
	return (await p.userChoice).outcome === 'accepted'
}
