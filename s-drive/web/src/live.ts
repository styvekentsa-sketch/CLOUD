import { useEffect, useRef } from 'react'

// =============================================================================
//  Temps réel : une seule connexion (EventSource) par onglet vers /api/me/stream,
//  partagée par tous les composants. Le serveur signale « il y a du nouveau » ;
//  chaque composant recharge ce qui le concerne.
// =============================================================================

export type LiveType = 'notifications' | 'password-resets' | 'reset-status'
type Listener = () => void

const listeners = new Map<LiveType, Set<Listener>>()
let source: EventSource | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null

const count = () => [...listeners.values()].reduce((n, s) => n + s.size, 0)

function dispatch(type: LiveType) {
	for (const fn of listeners.get(type) ?? []) fn()
}

function connect() {
	if (source || !count()) return
	const es = new EventSource('/api/me/stream')
	source = es
	es.onmessage = (e) => {
		try { dispatch((JSON.parse(e.data) as { type: LiveType }).type) } catch { /* message illisible */ }
	}
	// Reconnexion : le navigateur réessaie seul après une coupure réseau ; si le serveur a
	// refusé (session fermée), il abandonne : on retente plus tard tant que quelqu'un écoute.
	es.onerror = () => {
		if (es.readyState !== EventSource.CLOSED) return
		source = null
		if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = null; connect() }, 30_000)
	}
	// Au retour de connexion, rattrape ce qui a pu être manqué
	es.onopen = () => { for (const t of listeners.keys()) dispatch(t) }
}

function disconnectIfIdle() {
	if (count()) return
	source?.close()
	source = null
	if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
}

/** Appelle `fn` à chaque signal `type` du serveur (tant que le composant est affiché). */
export function useLive(type: LiveType, fn: () => void) {
	const ref = useRef(fn)
	ref.current = fn
	useEffect(() => {
		const l: Listener = () => ref.current()
		let set = listeners.get(type)
		if (!set) listeners.set(type, (set = new Set()))
		set.add(l)
		connect()
		return () => {
			set!.delete(l)
			if (!set!.size) listeners.delete(type)
			disconnectIfIdle()
		}
	}, [type])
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
