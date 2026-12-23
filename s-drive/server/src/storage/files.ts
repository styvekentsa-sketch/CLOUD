import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { pool } from '../db.js'
import { BLOBS_DIR, TMP_DIR, blobPath, thumbPath } from './layout.js'
import { assertUploadAllowed, releaseSpace } from './quota.js'
import { announceChange, watched, type ChangeType, type PathEntry } from './changes.js'
import { toAdmins, toUser } from '../security/live.js'

// =============================================================================
//  Service « fichiers » : seule porte d'entrée vers les fichiers et dossiers d'un
//  utilisateur (interface web, et plus tard WebDAV / applications). Toutes les
//  fonctions sont limitées au propriétaire : un identifiant d'un autre compte
//  se comporte comme un élément inexistant.
//
//  Corbeille : seul l'élément jeté reçoit trashed_at ; le contenu d'un dossier jeté
//  est « à la corbeille » par héritage (même règle que la maintenance).
// =============================================================================

export type Item = {
	id: string
	parentId: string | null
	kind: 'file' | 'folder'
	name: string
	size: number
	mime: string | null
	createdAt: string
	updatedAt: string
	trashedAt: string | null
}

type Row = {
	id: string; owner_id: string; parent_id: string | null; kind: 'file' | 'folder'; name: string; size: string; mime: string | null
	storage_key: string | null; created_at: Date; updated_at: Date; trashed_at: Date | null
}

const toItem = (r: Row): Item => ({
	id: r.id,
	parentId: r.parent_id,
	kind: r.kind,
	name: r.name,
	size: Number(r.size),
	mime: r.mime,
	createdAt: r.created_at.toISOString(),
	updatedAt: r.updated_at.toISOString(),
	trashedAt: r.trashed_at ? r.trashed_at.toISOString() : null,
})

export class FileError extends Error {
	constructor(public statusCode: number, public code: string, message: string, public fields: Record<string, string> = {}) {
		super(message)
	}
}
const notFound = () => new FileError(404, 'not_found', 'Élément introuvable (supprimé ou déplacé).')
const conflict = (name: string) =>
	new FileError(409, 'name_taken', `« ${name} » existe déjà dans ce dossier.`, { name: 'Un élément porte déjà ce nom ici.' })

// --- Noms ------------------------------------------------------------------------------
// Règles communes Windows / macOS / Linux : un fichier créé ici doit pouvoir être
// synchronisé ou ouvert depuis n'importe quel système.
const FORBIDDEN = /[\\/:*?"<>|\u0000-\u001f\u007f]/
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i

export function checkName(raw: unknown): string {
	const name = typeof raw === 'string' ? raw.normalize('NFC').trim() : ''
	const bad = (m: string) => new FileError(400, 'validation', m, { name: m })
	if (!name) throw bad('Indiquez un nom.')
	if (name.length > 255) throw bad('Nom trop long (255 caractères maximum).')
	if (name === '.' || name === '..') throw bad('Nom non autorisé.')
	if (FORBIDDEN.test(name)) throw bad('Caractères interdits : \\ / : * ? " < > |')
	if (RESERVED.test(name)) throw bad('Ce nom est réservé par Windows.')
	if (name.endsWith('.')) throw bad('Le nom ne peut pas finir par un point.')
	return name
}

/** « rapport.pdf » -> « rapport (2).pdf », premier nom libre dans le dossier. */
async function freeName(ownerId: string, parentId: string | null, name: string): Promise<string> {
	const dot = name.lastIndexOf('.')
	const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
	for (let i = 1; i < 1000; i++) {
		const candidate = i === 1 ? name : `${base} (${i})${ext}`
		if (!(await siblingByName(ownerId, parentId, candidate))) return candidate
	}
	return `${base} (${randomBytes(3).toString('hex')})${ext}`
}

async function siblingByName(ownerId: string, parentId: string | null, name: string): Promise<Row | null> {
	const { rows } = await pool.query<Row>(
		`SELECT * FROM files WHERE owner_id = $1 AND parent_id IS NOT DISTINCT FROM $2
		   AND lower(name) = lower($3) AND trashed_at IS NULL LIMIT 1`,
		[ownerId, parentId, name],
	)
	return rows[0] ?? null
}

/** Prévient les applications reliées (webhooks) ; sans effet si personne ne suit ce compte. */
async function announce(type: ChangeType, r: Pick<Row, 'id' | 'kind' | 'name' | 'size' | 'mime' | 'owner_id'>, previousPath?: PathEntry[]): Promise<void> {
	// Temps réel : les pages ouvertes du propriétaire (et l'administration) se mettent à jour
	toUser(r.owner_id, 'files')
	toAdmins('admin')
	if (!(await watched(r.owner_id))) return
	await announceChange({
		ownerId: r.owner_id, type, previousPath, path: await breadcrumb(r.owner_id, r.id),
		item: { id: r.id, kind: r.kind, name: r.name, size: Number(r.size), mime: r.mime },
	})
}

/** Efface le contenu d'un fichier et ses vignettes. */
async function removeBlob(ownerId: string, key: string): Promise<void> {
	for (const p of [blobPath(ownerId, key), thumbPath(ownerId, key, 'grid'), thumbPath(ownerId, key, 'large')]) await rm(p, { force: true }).catch(() => {})
}

const isUniqueViolation = (e: unknown) => (e as { code?: string }).code === '23505'

// --- Lecture ---------------------------------------------------------------------------
async function row(ownerId: string, id: string): Promise<Row | null> {
	if (!/^[0-9a-f-]{36}$/.test(id)) return null
	const { rows } = await pool.query<Row>('SELECT * FROM files WHERE id = $1 AND owner_id = $2', [id, ownerId])
	return rows[0] ?? null
}

/** Élément visible (ni lui ni un de ses dossiers parents à la corbeille). */
async function liveRow(ownerId: string, id: string): Promise<Row> {
	const { rows } = await pool.query<Row & { dead: boolean }>(
		`WITH RECURSIVE up AS (
		   SELECT f.*, 0 AS depth FROM files f WHERE f.id = $1 AND f.owner_id = $2
		   UNION ALL
		   SELECT p.*, up.depth + 1 FROM files p JOIN up ON p.id = up.parent_id
		 )
		 SELECT (SELECT bool_or(trashed_at IS NOT NULL) FROM up) AS dead, * FROM up WHERE depth = 0`,
		[/^[0-9a-f-]{36}$/.test(id) ? id : '00000000-0000-0000-0000-000000000000', ownerId],
	)
	if (!rows[0] || rows[0].dead) throw notFound()
	return rows[0]
}

/** Dossier de destination : null = racine ; sinon un dossier visible. */
async function liveFolder(ownerId: string, folderId: string | null): Promise<string | null> {
	if (folderId === null) return null
	const r = await liveRow(ownerId, folderId)
	if (r.kind !== 'folder') throw new FileError(400, 'not_folder', 'La destination n’est pas un dossier.')
	return r.id
}

export async function getItem(ownerId: string, id: string): Promise<Item> {
	return toItem(await liveRow(ownerId, id))
}

export async function listFolder(ownerId: string, folderId: string | null) {
	const folder = folderId === null ? null : await liveRow(ownerId, folderId)
	if (folder && folder.kind !== 'folder') throw new FileError(400, 'not_folder', 'Cet élément n’est pas un dossier.')
	const [children, path] = await Promise.all([
		pool.query<Row>(
			`SELECT * FROM files WHERE owner_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND trashed_at IS NULL
			  ORDER BY kind DESC, lower(name)`,
			[ownerId, folderId],
		),
		folderId === null ? Promise.resolve([]) : breadcrumb(ownerId, folderId),
	])
	return { folder: folder ? toItem(folder) : null, path, items: children.rows.map(toItem) }
}

/** Chemin depuis la racine jusqu'au dossier (inclus). */
export async function breadcrumb(ownerId: string, id: string): Promise<{ id: string; name: string }[]> {
	const { rows } = await pool.query<{ id: string; name: string; depth: number }>(
		`WITH RECURSIVE up AS (
		   SELECT id, parent_id, name, 0 AS depth FROM files WHERE id = $1 AND owner_id = $2
		   UNION ALL
		   SELECT p.id, p.parent_id, p.name, up.depth + 1 FROM files p JOIN up ON p.id = up.parent_id
		 ) SELECT id, name, depth FROM up ORDER BY depth DESC`,
		[id, ownerId],
	)
	return rows.map(({ id: i, name }) => ({ id: i, name }))
}

/** Résout un chemin « Dossier/Sous-dossier/fichier.txt » (pour WebDAV et les clients). */
export async function resolvePath(ownerId: string, segments: string[]): Promise<Item | null> {
	let parent: string | null = null
	let current: Row | null = null
	for (const seg of segments) {
		current = await siblingByName(ownerId, parent, seg)
		if (!current) return null
		parent = current.id
	}
	return current ? toItem(current) : null
}

export async function recentFiles(ownerId: string, limit = 50): Promise<Item[]> {
	const { rows } = await pool.query<Row>(
		`WITH RECURSIVE dead AS (
		   SELECT id FROM files WHERE owner_id = $1 AND trashed_at IS NOT NULL
		   UNION SELECT f.id FROM files f JOIN dead d ON f.parent_id = d.id
		 )
		 SELECT * FROM files WHERE owner_id = $1 AND kind = 'file' AND id NOT IN (SELECT id FROM dead)
		  ORDER BY updated_at DESC LIMIT $2`,
		[ownerId, limit],
	)
	return rows.map(toItem)
}

export async function search(ownerId: string, q: string, limit = 100): Promise<Item[]> {
	const { rows } = await pool.query<Row>(
		`WITH RECURSIVE dead AS (
		   SELECT id FROM files WHERE owner_id = $1 AND trashed_at IS NOT NULL
		   UNION SELECT f.id FROM files f JOIN dead d ON f.parent_id = d.id
		 )
		 SELECT * FROM files WHERE owner_id = $1 AND id NOT IN (SELECT id FROM dead)
		   AND lower(name) LIKE '%' || lower($2) || '%' ESCAPE '\\'
		  ORDER BY kind DESC, lower(name) LIMIT $3`,
		[ownerId, q.replace(/[\\%_]/g, (c) => `\\${c}`), limit],
	)
	return rows.map(toItem)
}

export async function listTrash(ownerId: string): Promise<Item[]> {
	const { rows } = await pool.query<Row>(
		'SELECT * FROM files WHERE owner_id = $1 AND trashed_at IS NOT NULL ORDER BY trashed_at DESC',
		[ownerId],
	)
	return rows.map(toItem)
}

/** Fichier à lire : chemin sur le disque + métadonnées. */
export async function openFile(ownerId: string, id: string) {
	const r = await liveRow(ownerId, id)
	if (r.kind !== 'file' || !r.storage_key) throw new FileError(400, 'not_file', 'Cet élément est un dossier.')
	return { item: toItem(r), path: blobPath(ownerId, r.storage_key), storageKey: r.storage_key }
}

// --- Écriture --------------------------------------------------------------------------
export async function createFolder(ownerId: string, parentId: string | null, rawName: string): Promise<Item> {
	const name = checkName(rawName)
	const parent = await liveFolder(ownerId, parentId)
	if (await siblingByName(ownerId, parent, name)) throw conflict(name)
	try {
		const { rows } = await pool.query<Row>(
			`INSERT INTO files (owner_id, parent_id, kind, name) VALUES ($1, $2, 'folder', $3) RETURNING *`,
			[ownerId, parent, name],
		)
		await announce('file.created', rows[0])
		return toItem(rows[0])
	} catch (e) {
		if (isUniqueViolation(e)) throw conflict(name)
		throw e
	}
}

const MIME: Record<string, string> = {
	jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
	heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff', jfif: 'image/jpeg', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
	mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
	m4v: 'video/mp4', '3gp': 'video/3gpp', mpg: 'video/mpeg', mpeg: 'video/mpeg', wmv: 'video/x-ms-wmv', flv: 'video/x-flv', ogv: 'video/ogg',
	mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac',
	opus: 'audio/ogg', oga: 'audio/ogg', wma: 'audio/x-ms-wma', aif: 'audio/aiff', aiff: 'audio/aiff', amr: 'audio/amr', weba: 'audio/webm',
	pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
	html: 'text/html', htm: 'text/html', xml: 'application/xml',
	zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed', tar: 'application/x-tar', gz: 'application/gzip',
	doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
	apk: 'application/vnd.android.package-archive', exe: 'application/vnd.microsoft.portable-executable',
}
export const mimeOf = (name: string) => MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'

/**
 * Enregistre un fichier à partir d'un flux de `size` octets.
 * - quota et taille max. vérifiés AVANT d'écrire (réservation atomique)
 * - écriture dans tmp/, puis déplacement : jamais de fichier à moitié écrit dans blobs/
 * - nom déjà pris : « replace » remplace le contenu (WebDAV, synchronisation),
 *   « rename » crée « nom (2).ext » (envoi depuis l'interface)
 * - sha256 (API) : empreinte attendue, contrôlée AVANT de remplacer quoi que ce soit
 */
export async function writeFile(ownerId: string, parentId: string | null, rawName: string, body: Readable, declared: number | null,
	onConflict: 'rename' | 'replace' | 'fail' = 'rename', sha256?: string): Promise<{ item: Item; replaced: boolean }> {
	const wanted = checkName(rawName)
	const parent = await liveFolder(ownerId, parentId)
	let existing = await siblingByName(ownerId, parent, wanted)
	if (existing && existing.kind === 'folder' && onConflict === 'replace') {
		throw new FileError(409, 'is_folder', `Un dossier « ${wanted} » existe déjà ici.`)
	}
	if (existing && onConflict === 'fail') throw conflict(wanted)
	const name = existing && onConflict === 'rename' ? await freeName(ownerId, parent, wanted) : wanted
	if (onConflict !== 'replace') existing = null

	// Taille annoncée : quota réservé AVANT d'écrire. Taille inconnue (envoi « par morceaux »,
	// ex. Finder de macOS) : on écrit d'abord dans tmp/, puis on réserve la taille réelle.
	if (declared !== null) await assertUploadAllowed(ownerId, declared) // réserve ou lève 413
	let reserved = declared ?? 0
	const key = randomBytes(24).toString('base64url')
	const tmp = join(TMP_DIR, `${ownerId}-${key}.part`)
	let written = 0
	try {
		await mkdir(TMP_DIR, { recursive: true })
		const hash = sha256 ? createHash('sha256') : null
		const counter = new Transform({
			transform(chunk: Buffer, _enc, cb) {
				written += chunk.length
				if (declared !== null && written > declared) return cb(new FileError(400, 'size_mismatch', 'Le fichier reçu est plus gros que annoncé.'))
				hash?.update(chunk)
				cb(null, chunk)
			},
		})
		await pipeline(body, counter, createWriteStream(tmp, { flags: 'wx' }))
		if (declared !== null && written !== declared) throw new FileError(400, 'incomplete', 'Envoi interrompu : le fichier est incomplet. Réessayez.')
		if (hash && hash.digest('hex') !== sha256) throw new FileError(422, 'sha256_mismatch', 'Le contenu reçu ne correspond pas à son empreinte : renvoyez le fichier.')
		if (declared === null) {
			await assertUploadAllowed(ownerId, written)
			reserved = written
		}
		await mkdir(join(BLOBS_DIR, ownerId), { recursive: true })
		await rename(tmp, blobPath(ownerId, key))
	} catch (e) {
		await rm(tmp, { force: true }).catch(() => {})
		await releaseSpace(ownerId, reserved)
		throw e
	}
	const size = written

	try {
		if (existing) {
			const { rows } = await pool.query<Row>(
				`UPDATE files SET storage_key = $3, size = $4, mime = $5, updated_at = now()
				  WHERE id = $1 AND owner_id = $2 RETURNING *`,
				[existing.id, ownerId, key, size, mimeOf(name)],
			)
			await releaseSpace(ownerId, Number(existing.size))
			if (existing.storage_key) await removeBlob(ownerId, existing.storage_key)
			await announce('file.updated', rows[0])
			return { item: toItem(rows[0]), replaced: true }
		}
		const { rows } = await pool.query<Row>(
			`INSERT INTO files (owner_id, parent_id, kind, name, size, mime, storage_key)
			 VALUES ($1, $2, 'file', $3, $4, $5, $6) RETURNING *`,
			[ownerId, parent, name, size, mimeOf(name), key],
		)
		await announce('file.created', rows[0])
		return { item: toItem(rows[0]), replaced: false }
	} catch (e) {
		await rm(blobPath(ownerId, key), { force: true }).catch(() => {})
		await releaseSpace(ownerId, size)
		if (isUniqueViolation(e)) throw conflict(name)
		throw e
	}
}

/** Renommer et/ou déplacer. Un dossier ne peut pas aller dans lui-même ni dans un de ses sous-dossiers. */
export async function updateItem(ownerId: string, id: string, change: { name?: string; parentId?: string | null }): Promise<Item> {
	const r = await liveRow(ownerId, id)
	const name = change.name === undefined ? r.name : checkName(change.name)
	const parent = change.parentId === undefined ? r.parent_id : await liveFolder(ownerId, change.parentId)
	if (r.kind === 'folder' && parent !== null) {
		const chain = await breadcrumb(ownerId, parent)
		if (chain.some((c) => c.id === r.id)) {
			throw new FileError(400, 'cycle', 'Impossible de déplacer un dossier dans lui-même ou dans un de ses sous-dossiers.')
		}
	}
	if (name === r.name && parent === r.parent_id) return toItem(r)
	const clash = await siblingByName(ownerId, parent, name)
	if (clash && clash.id !== r.id) throw conflict(name)
	const previousPath = (await watched(ownerId)) ? await breadcrumb(ownerId, r.id) : undefined
	try {
		const { rows } = await pool.query<Row>(
			`UPDATE files SET name = $3, parent_id = $4, updated_at = now(),
			        mime = CASE WHEN kind = 'file' THEN $5 ELSE NULL END
			  WHERE id = $1 AND owner_id = $2 RETURNING *`,
			[r.id, ownerId, name, parent, mimeOf(name)],
		)
		await announce('file.moved', rows[0], previousPath)
		return toItem(rows[0])
	} catch (e) {
		if (isUniqueViolation(e)) throw conflict(name)
		throw e
	}
}

/**
 * Copie un fichier ou un dossier (récursivement) sous `parentId`, avec le nom `rawName`.
 * Chaque fichier copié est réservé dans le quota avant d'être dupliqué sur le disque.
 */
export async function copyItem(ownerId: string, id: string, parentId: string | null, rawName: string): Promise<Item> {
	const src = await liveRow(ownerId, id)
	const name = checkName(rawName)
	const parent = await liveFolder(ownerId, parentId)
	if (src.kind === 'folder' && parent !== null && (await breadcrumb(ownerId, parent)).some((c) => c.id === src.id)) {
		throw new FileError(400, 'cycle', 'Impossible de copier un dossier dans lui-même.')
	}
	if (await siblingByName(ownerId, parent, name)) throw conflict(name)
	const copy = await copyRow(ownerId, src, parent, name)
	await announce('file.created', { ...src, id: copy.id, name: copy.name, mime: copy.mime })
	return copy
}

async function copyRow(ownerId: string, src: Row, parent: string | null, name: string): Promise<Item> {
	if (src.kind === 'folder') {
		const { rows } = await pool.query<Row>(
			`INSERT INTO files (owner_id, parent_id, kind, name) VALUES ($1, $2, 'folder', $3) RETURNING *`, [ownerId, parent, name])
		const children = await pool.query<Row>(
			'SELECT * FROM files WHERE owner_id = $1 AND parent_id = $2 AND trashed_at IS NULL', [ownerId, src.id])
		for (const c of children.rows) await copyRow(ownerId, c, rows[0].id, c.name)
		return toItem(rows[0])
	}
	const size = Number(src.size)
	await assertUploadAllowed(ownerId, size)
	const key = randomBytes(24).toString('base64url')
	try {
		await copyFile(blobPath(ownerId, src.storage_key!), blobPath(ownerId, key))
		const { rows } = await pool.query<Row>(
			`INSERT INTO files (owner_id, parent_id, kind, name, size, mime, storage_key)
			 VALUES ($1, $2, 'file', $3, $4, $5, $6) RETURNING *`,
			[ownerId, parent, name, size, mimeOf(name), key],
		)
		return toItem(rows[0])
	} catch (e) {
		await rm(blobPath(ownerId, key), { force: true }).catch(() => {})
		await releaseSpace(ownerId, size)
		if (isUniqueViolation(e)) throw conflict(name)
		throw e
	}
}

export async function trashItem(ownerId: string, id: string): Promise<void> {
	const r = await liveRow(ownerId, id)
	await pool.query('UPDATE files SET trashed_at = now() WHERE id = $1 AND owner_id = $2', [r.id, ownerId])
	await announce('file.trashed', r)
}

/** Restaure à son emplacement (ou à la racine si le dossier d'origine n'existe plus) ; renomme si le nom est pris. */
export async function restoreItem(ownerId: string, id: string): Promise<Item> {
	const r = await row(ownerId, id)
	if (!r || !r.trashed_at) throw notFound()
	let parent = r.parent_id
	if (parent !== null) {
		try { await liveFolder(ownerId, parent) } catch { parent = null }
	}
	const name = (await siblingByName(ownerId, parent, r.name)) ? await freeName(ownerId, parent, r.name) : r.name
	const { rows } = await pool.query<Row>(
		'UPDATE files SET trashed_at = NULL, parent_id = $3, name = $4 WHERE id = $1 AND owner_id = $2 RETURNING *',
		[r.id, ownerId, parent, name],
	)
	await announce('file.restored', rows[0])
	return toItem(rows[0])
}

/** Suppression définitive d'éléments à la corbeille (et de leur contenu) ; libère le quota. */
async function destroy(ownerId: string, rootIds: string[]): Promise<{ items: number; bytes: number }> {
	if (!rootIds.length) return { items: 0, bytes: 0 }
	toUser(ownerId, 'files')
	toAdmins('admin')
	// Chemins relevés avant la suppression (introuvables après)
	const gone: { row: Row; path: PathEntry[] }[] = []
	if (await watched(ownerId)) {
		const { rows: roots } = await pool.query<Row>('SELECT * FROM files WHERE owner_id = $1 AND id = ANY($2::uuid[])', [ownerId, rootIds])
		for (const r of roots) gone.push({ row: r, path: await breadcrumb(ownerId, r.id) })
	}
	const client = await pool.connect()
	let deleted: { storage_key: string | null; size: string; kind: string }[] = []
	try {
		await client.query('BEGIN')
		const { rows } = await client.query(
			`WITH RECURSIVE target AS (
			   SELECT id FROM files WHERE owner_id = $1 AND id = ANY($2::uuid[])
			   UNION SELECT f.id FROM files f JOIN target t ON f.parent_id = t.id
			 )
			 DELETE FROM files f USING target WHERE f.id = target.id RETURNING f.storage_key, f.size, f.kind`,
			[ownerId, rootIds],
		)
		deleted = rows
		const bytes = rows.filter((x) => x.kind === 'file').reduce((s, x) => s + Number(x.size), 0)
		if (bytes > 0) await client.query('UPDATE users SET storage_used = GREATEST(0, storage_used - $2) WHERE id = $1', [ownerId, bytes])
		await client.query('COMMIT')
	} catch (e) {
		await client.query('ROLLBACK')
		throw e
	} finally {
		client.release()
	}
	for (const g of gone) {
		await announceChange({
			ownerId, type: 'file.deleted', path: g.path,
			item: { id: g.row.id, kind: g.row.kind, name: g.row.name, size: Number(g.row.size), mime: g.row.mime },
		})
	}
	for (const d of deleted) {
		if (d.kind === 'file' && d.storage_key) await removeBlob(ownerId, d.storage_key)
	}
	return { items: deleted.length, bytes: deleted.filter((x) => x.kind === 'file').reduce((s, x) => s + Number(x.size), 0) }
}

export async function deleteForever(ownerId: string, id: string) {
	const r = await row(ownerId, id)
	if (!r || !r.trashed_at) throw new FileError(400, 'not_trashed', 'Mettez d’abord l’élément à la corbeille.')
	return destroy(ownerId, [r.id])
}

/** Suppression immédiate sans passer par la corbeille (clients WebDAV : la corbeille est côté poste). */
export async function deleteNow(ownerId: string, id: string) {
	const r = await liveRow(ownerId, id)
	return destroy(ownerId, [r.id])
}

export async function emptyTrash(ownerId: string) {
	const { rows } = await pool.query<{ id: string }>('SELECT id FROM files WHERE owner_id = $1 AND trashed_at IS NOT NULL', [ownerId])
	return destroy(ownerId, rows.map((x) => x.id))
}

// --- Vues : favoris, étiquettes, arborescence ----------------------------------------------

/** Éléments visibles (pas à la corbeille, ni dans un dossier à la corbeille) parmi `ids`. */
export async function liveItems(ownerId: string, ids: string[]): Promise<Item[]> {
	if (!ids.length) return []
	const { rows } = await pool.query<Row>(
		`WITH RECURSIVE dead AS (
		   SELECT id FROM files WHERE owner_id = $1 AND trashed_at IS NOT NULL
		   UNION SELECT f.id FROM files f JOIN dead d ON f.parent_id = d.id
		 )
		 SELECT * FROM files WHERE owner_id = $1 AND id = ANY($2::uuid[]) AND id NOT IN (SELECT id FROM dead)
		  ORDER BY kind DESC, lower(name)`,
		[ownerId, ids],
	)
	return rows.map(toItem)
}

/** Sous-dossiers d'un dossier, avec le nombre de sous-dossiers et de fichiers de chacun (arborescence). */
export async function listFolders(ownerId: string, parentId: string | null) {
	if (parentId !== null) await liveFolder(ownerId, parentId)
	const { rows } = await pool.query<Row & { folders: string; files: string }>(
		`SELECT f.*,
		        (SELECT count(*) FROM files c WHERE c.parent_id = f.id AND c.trashed_at IS NULL AND c.kind = 'folder') AS folders,
		        (SELECT count(*) FROM files c WHERE c.parent_id = f.id AND c.trashed_at IS NULL AND c.kind = 'file') AS files
		   FROM files f
		  WHERE f.owner_id = $1 AND f.parent_id IS NOT DISTINCT FROM $2 AND f.kind = 'folder' AND f.trashed_at IS NULL
		  ORDER BY lower(f.name)`,
		[ownerId, parentId],
	)
	return rows.map((r) => ({ ...toItem(r), folders: Number(r.folders), files: Number(r.files) }))
}

/** `id` est-il `ancestorId` lui-même ou un de ses descendants ? (dossiers partagés par lien) */
export async function isWithin(ownerId: string, ancestorId: string, id: string): Promise<boolean> {
	if (id === ancestorId) return true
	return (await breadcrumb(ownerId, id)).some((p) => p.id === ancestorId)
}
