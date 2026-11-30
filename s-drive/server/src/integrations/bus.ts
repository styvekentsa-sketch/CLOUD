import { EventEmitter } from 'node:events'

// Nouveautés des intégrations, diffusées en direct à la console (Server-Sent Events).
// Un simple signal « quelque chose a changé pour l'intégration X » : la console relit
// ensuite l'API, qui vérifie les droits.
const bus = new EventEmitter().setMaxListeners(0)

export type Signal = { integrationId: string; kind: 'event' | 'delivery' | 'state' }
export const announce = (s: Signal): void => { bus.emit('signal', s) }
export function onSignal(fn: (s: Signal) => void): () => void {
	bus.on('signal', fn)
	return () => { bus.off('signal', fn) }
}
