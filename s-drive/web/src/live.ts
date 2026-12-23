import { useEffect, useRef } from 'react'

// =============================================================================
//  Temps réel : une seule connexion (EventSource) par onglet vers /api/me/stream,
//  partagée par tous les composants. Le serveur signale « il y a du nouveau » ;
//  chaque composant recharge ce qui le concerne. Après une reconnexion (redémarrage
//  du serveur, réseau coupé), tout est relu pour rattraper ce qui a été manqué, et
//  une nouvelle version de S-Drive est chargée automatiquement.
// =============================================================================

export type LiveType = 'notifications' | 'files' | 'media' | 'account' | 'admin' | 'settings' | 'password-resets' | 'reset-status'
type Listener = () => void

const listeners = new Map<LiveType, Set<Listener>>()
let source: EventSource | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let everOpened = false

const count = () => [...listeners.values()].reduce((n, s) => n + s.size, 0)

function dispatch(type: LiveType) {
	for (const fn of listeners.get(type) ?? []) fn()
}
function dispatchAll() {
	for (const t of listeners.keys()) dispatch(t)
}

function connect() {
	if (source || !count()) return
	const es = new EventSource('/api/me/stream')
	source = es
	es.onmessage = (e) => {
		try { dispatch((JSON.parse(e.data) as { type: LiveType }).type) } catch { /* message illisible */ }
	}
	// Le navigateur réessaie seul après une coupure ; s'il abandonne (session refusée,
	// serveur arrêté longtemps), on retente toutes les 15 s tant que quelqu'un écoute.
	es.onerror = () => {
		if (es.readyState !== EventSource.CLOSED) return
		es.close()
		source = null
		if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = null; connect() }, 15_000)
	}
	es.onopen = () => {
		if (everOpened) { dispatchAll(); void checkVersion() }
		everOpened = true
	}
}

function disconnectIfIdle() {
	if (count()) return
	source?.close()
	source = null
	if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
}

// Retour sur l'onglet après une mise en veille (ordinateur, téléphone) : la connexion a pu
// être coupée sans que le navigateur le remarque ; on relit tout.
let hiddenAt = 0
document.addEventListener('visibilitychange', () => {
	if (document.hidden) { hiddenAt = Date.now(); return }
	if (hiddenAt && Date.now() - hiddenAt > 60_000 && count()) { dispatchAll(); void checkVersion() }
})

/**
 * Appelle `fn` quand le serveur signale du nouveau pour `type` (un ou plusieurs types),
 * tant que le composant est affiché. Les rafales sont regroupées (300 ms).
 */
export function useLive(type: LiveType | LiveType[], fn: () => void, enabled = true) {
	const ref = useRef(fn)
	ref.current = fn
	const key = Array.isArray(type) ? type.join(',') : type
	useEffect(() => {
		if (!enabled) return
		const types = key.split(',') as LiveType[]
		let timer: ReturnType<typeof setTimeout> | null = null
		const l: Listener = () => {
			if (timer) return
			timer = setTimeout(() => { timer = null; ref.current() }, 300)
		}
		for (const t of types) {
			let set = listeners.get(t)
			if (!set) listeners.set(t, (set = new Set()))
			set.add(l)
		}
		connect()
		return () => {
			if (timer) clearTimeout(timer)
			for (const t of types) {
				const set = listeners.get(t)
				set?.delete(l)
				if (set && !set.size) listeners.delete(t)
			}
			disconnectIfIdle()
		}
	}, [key, enabled])
}

/** Flux public d'une demande « mot de passe oublié » (page de la personne qui attend). */
export function useResetStream(token: string | null, fn: () => void) {
	const ref = useRef(fn)
	ref.current = fn
	useEffect(() => {
		if (!token) return
		const es = new EventSource(`/api/auth/password-reset/stream?token=${encodeURIComponent(token)}`)
		es.onmessage = () => ref.current()
		es.onopen = () => ref.current()
		return () => es.close()
	}, [token])
}

// --- Nouvelle version de S-Drive ---------------------------------------------------------------
// Le script principal porte une empreinte (/assets/index-XXXX.js) : si la page d'accueil du
// serveur en annonce une autre, une nouvelle version a été déployée. Elle est chargée dès que
// rien n'est en cours (envoi de fichiers, formulaire ouvert).

let busyCheck: () => boolean = () => false
/** Indique comment savoir si un rechargement interromprait quelque chose (envois…). */
export function setBusyCheck(fn: () => boolean) { busyCheck = fn }

const currentScript = () => document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute('src') ?? null
let updating = false

export async function checkVersion(): Promise<void> {
	if (updating) return // (en développement, pas de script /assets/ : rien à comparer)
	const mine = currentScript()
	if (!mine) return
	try {
		const html = await (await fetch('/', { cache: 'no-store', credentials: 'same-origin' })).text()
		const m = /<script[^>]+type="module"[^>]+src="([^"]*\/assets\/[^"]+)"/.exec(html)
		if (!m || m[1] === mine) return
	} catch { return }
	updating = true
	window.dispatchEvent(new CustomEvent('sdrive:update'))
	const tryReload = () => {
		const formOpen = !!document.querySelector('dialog[open]')
		if (busyCheck() || formOpen) { setTimeout(tryReload, 5000); return }
		window.location.reload()
	}
	setTimeout(tryReload, 2500)
}

// Vérification de secours toutes les 10 minutes (onglet resté ouvert longtemps)
setInterval(() => { if (!document.hidden) void checkVersion() }, 600_000)
