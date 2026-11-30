import { join, resolve, sep } from 'node:path'
import { config } from '../config.js'

// Organisation du stockage sur le disque (partagée par l'envoi de fichiers et la maintenance) :
//   <STORAGE_DIR>/blobs/<owner_id>/<storage_key>   contenu des fichiers
//   <STORAGE_DIR>/tmp/<nom>                        envois en cours (déplacés dans blobs à la fin)

export const ROOT = resolve(config.storageDir)
export const BLOBS_DIR = join(ROOT, 'blobs')
export const TMP_DIR = join(ROOT, 'tmp')
/** Vignettes (cache : peut être effacé sans perte, hors quota). */
export const THUMBS_DIR = join(ROOT, 'thumbs')

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const KEY_RE = /^[A-Za-z0-9_-]{16,64}$/

export function blobPath(ownerId: string, key: string): string {
	if (!UUID_RE.test(ownerId) || !KEY_RE.test(key)) throw new Error('Chemin de stockage invalide.')
	return join(BLOBS_DIR, ownerId, key)
}

export function thumbPath(ownerId: string, key: string, size: 'grid' | 'large'): string {
	if (!UUID_RE.test(ownerId) || !KEY_RE.test(key)) throw new Error('Chemin de vignette invalide.')
	return join(THUMBS_DIR, ownerId, `${key}.${size}.webp`)
}

/** Garde-fou : aucune suppression en dehors du dossier de stockage. */
export function insideStorage(path: string): boolean {
	const p = resolve(path)
	return p.startsWith(BLOBS_DIR + sep) || p.startsWith(TMP_DIR + sep)
}
