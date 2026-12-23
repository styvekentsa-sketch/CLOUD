import type { FastifyReply } from 'fastify'

// =============================================================================
//  Temps réel (Server-Sent Events) : l'API signale « il y a du nouveau » aux pages
//  ouvertes, qui rechargent alors ce qui les concerne (notifications, demandes…).
//  Canaux : `user:<id>` (une personne), `admins` (tous les administrateurs),
//  `reset:<id>` (le navigateur qui attend la validation d'une demande de mot de passe).
//  Un seul processus API : la diffusion se fait en mémoire.
// =============================================================================

export type LiveSignal = { type: 'notifications' } | { type: 'password-resets' } | { type: 'reset-status' }
type Listener = (s: LiveSignal) => void

const channels = new Map<string, Set<Listener>>()
const open = new Set<() => void>()

export function publish(channel: string, signal: LiveSignal): void {
	for (const fn of channels.get(channel) ?? []) {
		try { fn(signal) } catch { /* connexion fermée entre-temps */ }
	}
}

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
