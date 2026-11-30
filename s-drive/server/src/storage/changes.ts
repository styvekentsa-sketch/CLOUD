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
}

type Listener = { wants: (ownerId: string) => Promise<boolean>; handle: (c: FileChange) => Promise<void> }
let listener: Listener | null = null
export const setChangeListener = (l: Listener): void => { listener = l }

const context = new AsyncLocalStorage<string>()
/** Exécute `fn` au nom d'une intégration (voir `origin`). */
export const asIntegration = <T>(integrationId: string, fn: () => Promise<T>): Promise<T> => context.run(integrationId, fn)

/** Quelqu'un suit-il ce compte ? (évite de calculer les chemins pour rien) */
export async function watched(ownerId: string): Promise<boolean> {
	try { return listener ? await listener.wants(ownerId) : false } catch { return false }
}

export async function announceChange(c: Omit<FileChange, 'origin'>): Promise<void> {
	if (!listener) return
	try {
		await listener.handle({ ...c, origin: context.getStore() ?? null })
	} catch (e) {
		console.error('[changes] annonce impossible :', (e as Error).message)
	}
}
