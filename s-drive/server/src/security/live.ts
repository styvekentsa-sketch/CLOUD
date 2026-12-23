import type { FastifyReply } from 'fastify'

// =============================================================================
//  Temps réel (Server-Sent Events) : l'API signale « il y a du nouveau » aux pages
//  ouvertes, qui rechargent alors ce qui les concerne (notifications, demandes…).
//  Canaux : `user:<id>` (une personne), `admins` (tous les administrateurs), `all` (tout le monde),
//  `reset:<id>` (le navigateur qui attend la validation d'une demande de mot de passe).
//  Un seul processus API : la diffusion se fait en mémoire.
// =============================================================================

/**
 *  notifications    la cloche
 *  files            fichiers, dossiers, favoris, étiquettes, partages, espace utilisé, activité
 *  media            analyse des photos / vidéos / musiques terminée
 *  account          compte modifié (profil, rôle, préférences, mots de passe d'application, sessions)
 *  admin            données de l'administration (comptes, sessions, journal, partages, stockage…)
 *  settings         paramètres de la plateforme (maintenance, inscriptions…)
 *  password-resets  demandes « mot de passe oublié » (administrateurs)
 *  reset-status     état d'une demande (navigateur qui attend)
 */
export type LiveType = 'notifications' | 'files' | 'media' | 'account' | 'admin' | 'settings' | 'password-resets' | 'reset-status'
export type LiveSignal = { type: LiveType }
type Listener = (s: LiveSignal) => void

const channels = new Map<string, Set<Listener>>()
const open = new Set<() => void>()

function send(channel: string, signal: LiveSignal): void {
	for (const fn of channels.get(channel) ?? []) {
		try { fn(signal) } catch { /* connexion fermée entre-temps */ }
	}
}

// Regroupement : une rafale (ex. envoi de 1 000 fichiers) donne au plus un signal toutes les
// 400 ms par canal et par type, le premier tout de suite, le dernier à la fin de la rafale.
const GAP_MS = 400
const last = new Map<string, number>()
const pending = new Map<string, ReturnType<typeof setTimeout>>()

export function publish(channel: string, signal: LiveSignal): void {
	if (!channels.has(channel)) return
	if (last.size > 5000) last.clear()
	const key = `${channel}|${signal.type}`
	const wait = (last.get(key) ?? 0) + GAP_MS - Date.now()
	if (wait <= 0) {
		last.set(key, Date.now())
		send(channel, signal)
		return
	}
	if (pending.has(key)) return
	pending.set(key, setTimeout(() => {
		pending.delete(key)
		last.set(key, Date.now())
		send(channel, signal)
	}, wait))
}

/** Raccourcis */
export const toUser = (userId: string, type: LiveType) => publish(`user:${userId}`, { type })
export const toAdmins = (type: LiveType) => publish('admins', { type })
export const toAll = (type: LiveType) => publish('all', { type })

function subscribe(keys: string[], fn: Listener): () => void {
	for (const k of keys) {
		let set = channels.get(k)
		if (!set) channels.set(k, (set = new Set()))
		set.add(fn)
	}
	return () => {
		for (const k of keys) {
			const set = channels.get(k)
			set?.delete(fn)
			if (set && !set.size) channels.delete(k)
		}
	}
}

/**
 * Ouvre un flux SSE sur `reply` abonné à `keys`. `alive` est rappelé toutes les 25 s :
 * s'il répond false (session fermée…), le flux est coupé.
 */
export function openStream(reply: FastifyReply, keys: string[], alive: () => Promise<boolean>): void {
	reply.hijack()
	const out = reply.raw
	out.writeHead(200, {
		'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive',
		'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff',
	})
	out.write('retry: 3000\n\n')
	const off = subscribe(keys, (s) => { out.write(`data: ${JSON.stringify(s)}\n\n`) })
	const end = () => out.end()
	open.add(end)
	const beat = setInterval(() => {
		alive().then((ok) => { if (ok) out.write(': ok\n\n'); else out.end() }).catch(() => out.end())
	}, 25_000)
	out.on('close', () => { clearInterval(beat); off(); open.delete(end) })
}

/** Arrêt du serveur : ferme les flux pour ne pas bloquer l'arrêt. */
export function closeAllStreams(): void {
	for (const end of open) end()
}

export const openStreamCount = () => open.size
