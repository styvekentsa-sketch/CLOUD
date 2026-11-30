import { AsyncLocalStorage } from 'node:async_hooks'

// =============================================================================
//  Changements de fichiers : le service « fichiers » les annonce ici, quelle que soit
//  leur origine (interface web, WebDAV, application Windows, API). Les intégrations
//  s'y abonnent pour prévenir les applications reliées (webhooks).
//  Un abonné en panne ne fait jamais échouer l'opération sur le fichier.
// =============================================================================

export type ChangeType = 'file.created' | 'file.updated' | 'file.moved' | 'file.trashed' | 'file.restored' | 'file.deleted'
export type PathEntry = { id: string; name: string }
export type FileChange = {
	ownerId: string
	type: ChangeType
	item: { id: string; kind: 'file' | 'folder'; name: string; size: number; mime: string | null }
	/** Chemin complet depuis la racine du compte, élément compris. */
	path: PathEntry[]
	/** Chemin avant un déplacement ou un renommage. */
	previousPath?: PathEntry[]
	/** Intégration à l'origine du changement (elle n'est pas prévenue de ses propres actions). */
	origin: string | null
	/** D'où vient l'action : navigateur, application Windows, lecteur réseau, application reliée. */
	source: Source
}
export type Source = 'web' | 'desktop' | 'webdav' | 'api'

type Listener = { wants: (ownerId: string) => Promise<boolean>; handle: (c: FileChange) => Promise<void> }
const listeners: Listener[] = []
export const addChangeListener = (l: Listener): void => { listeners.push(l) }

const context = new AsyncLocalStorage<{ source: Source; integrationId: string | null }>()
/** Contexte d'une requête (voir app.ts). */
export const withSource = (source: Source, fn: () => void): void => context.run({ source, integrationId: null }, fn)
/** Exécute `fn` au nom d'une intégration (voir `origin`). */
export const asIntegration = <T>(integrationId: string, fn: () => Promise<T>): Promise<T> => context.run({ source: 'api', integrationId }, fn)

/** Quelqu'un suit-il ce compte ? (évite de calculer les chemins pour rien) */
export async function watched(ownerId: string): Promise<boolean> {
	for (const l of listeners) {
		try { if (await l.wants(ownerId)) return true } catch { /* abonné en panne : ignoré */ }
	}
	return false
}

export async function announceChange(c: Omit<FileChange, 'origin' | 'source'>): Promise<void> {
	const ctx = context.getStore()
	const change: FileChange = { ...c, origin: ctx?.integrationId ?? null, source: ctx?.source ?? 'web' }
	for (const l of listeners) {
		try {
			if (await l.wants(c.ownerId)) await l.handle(change)
		} catch (e) {
			console.error('[changes] annonce impossible :', (e as Error).message)
		}
	}
}
