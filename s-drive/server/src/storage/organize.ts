import { pool } from '../db.js'
import { ACTIVE_SQL } from '../sharing/shares.js'
import { FileError, getItem, liveItems, type Item } from './files.js'

// =============================================================================
//  Organisation des fichiers : favoris et étiquettes (propres à chaque compte),
//  et « décoration » des listes (étoile, étiquettes, partagé par lien).
//  Les lignes disparaissent d'elles-mêmes quand le fichier est supprimé (clés étrangères).
// =============================================================================

export type Tag = { id: string; name: string; color: string }
export type DecoratedItem = Item & { favorite: boolean; tags: Tag[]; shared: boolean }

export const TAG_COLORS = ['#0b5563', '#2563eb', '#7c3aed', '#db2777', '#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#64748b'] as const

/** Ajoute à chaque élément : favori, étiquettes, lien de partage actif. */
export async function decorate(ownerId: string, items: Item[]): Promise<DecoratedItem[]> {
	if (!items.length) return []
	const ids = items.map((i) => i.id)
	const [fav, tags, shares] = await Promise.all([
		pool.query<{ file_id: string }>('SELECT file_id FROM file_favorites WHERE owner_id = $1 AND file_id = ANY($2::uuid[])', [ownerId, ids]),
		pool.query<{ file_id: string; id: string; name: string; color: string }>(
			`SELECT ft.file_id, t.id, t.name, t.color FROM file_tags ft JOIN tags t ON t.id = ft.tag_id
			  WHERE t.owner_id = $1 AND ft.file_id = ANY($2::uuid[]) ORDER BY lower(t.name)`,
			[ownerId, ids],
		),
		pool.query<{ item_id: string }>(
			`SELECT DISTINCT item_id FROM shares WHERE owner_id = $1 AND item_id = ANY($2::uuid[]) AND ${ACTIVE_SQL}`, [ownerId, ids]),
	])
	const favSet = new Set(fav.rows.map((r) => r.file_id))
	const shareSet = new Set(shares.rows.map((r) => r.item_id))
	const byFile = new Map<string, Tag[]>()
	for (const t of tags.rows) {
		const list = byFile.get(t.file_id) ?? []
		list.push({ id: t.id, name: t.name, color: t.color })
		byFile.set(t.file_id, list)
	}
	return items.map((i) => ({ ...i, favorite: favSet.has(i.id), tags: byFile.get(i.id) ?? [], shared: shareSet.has(i.id) }))
}

// --- Favoris -------------------------------------------------------------------------------
export async function setFavorite(ownerId: string, id: string, favorite: boolean): Promise<void> {
	const item = await getItem(ownerId, id)
	if (favorite) {
		await pool.query('INSERT INTO file_favorites (owner_id, file_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ownerId, item.id])
	} else {
		await pool.query('DELETE FROM file_favorites WHERE owner_id = $1 AND file_id = $2', [ownerId, item.id])
	}
}

export async function listFavorites(ownerId: string): Promise<DecoratedItem[]> {
	const { rows } = await pool.query<{ file_id: string }>('SELECT file_id FROM file_favorites WHERE owner_id = $1', [ownerId])
	return decorate(ownerId, await liveItems(ownerId, rows.map((r) => r.file_id)))
}

// --- Étiquettes -----------------------------------------------------------------------------
const tagError = (m: string) => new FileError(400, 'validation', m, { name: m })

function checkTag(name: unknown, color: unknown): { name: string; color: string } {
	const n = typeof name === 'string' ? name.normalize('NFC').trim().replace(/\s+/g, ' ') : ''
	if (!n) throw tagError('Indiquez un nom.')
	if (n.length > 40) throw tagError('Nom trop long (40 caractères maximum).')
	const c = typeof color === 'string' && (TAG_COLORS as readonly string[]).includes(color) ? color : TAG_COLORS[0]
	return { name: n, color: c }
}

const taken = (name: string) => new FileError(409, 'name_taken', `L’étiquette « ${name} » existe déjà.`, { name: 'Cette étiquette existe déjà.' })
const isUnique = (e: unknown) => (e as { code?: string }).code === '23505'

export async function listTags(ownerId: string): Promise<(Tag & { count: number })[]> {
	// Le nombre ne compte que les éléments visibles (hors corbeille)
	const { rows } = await pool.query<{ id: string; name: string; color: string; count: number }>(
		`WITH RECURSIVE dead AS (
		   SELECT id FROM files WHERE owner_id = $1 AND trashed_at IS NOT NULL
		   UNION SELECT f.id FROM files f JOIN dead d ON f.parent_id = d.id
		 )
		 SELECT t.id, t.name, t.color,
		        (SELECT count(*) FROM file_tags ft WHERE ft.tag_id = t.id AND ft.file_id NOT IN (SELECT id FROM dead))::int AS count
		   FROM tags t WHERE t.owner_id = $1 ORDER BY lower(t.name)`,
		[ownerId],
	)
	return rows
}

export async function createTag(ownerId: string, name: unknown, color: unknown): Promise<Tag> {
	const t = checkTag(name, color)
	try {
		const { rows } = await pool.query<Tag>(
			'INSERT INTO tags (owner_id, name, color) VALUES ($1, $2, $3) RETURNING id, name, color', [ownerId, t.name, t.color])
		return rows[0]
	} catch (e) {
		if (isUnique(e)) throw taken(t.name)
		throw e
	}
}

export async function updateTag(ownerId: string, id: string, name: unknown, color: unknown): Promise<Tag> {
	const t = checkTag(name, color)
	try {
		const { rows } = await pool.query<Tag>(
			'UPDATE tags SET name = $3, color = $4 WHERE id = $1 AND owner_id = $2 RETURNING id, name, color', [id, ownerId, t.name, t.color])
		if (!rows[0]) throw new FileError(404, 'not_found', 'Étiquette introuvable.')
		return rows[0]
	} catch (e) {
		if (isUnique(e)) throw taken(t.name)
		throw e
	}
}

export async function deleteTag(ownerId: string, id: string): Promise<void> {
	const { rowCount } = await pool.query('DELETE FROM tags WHERE id = $1 AND owner_id = $2', [id, ownerId])
	if (!rowCount) throw new FileError(404, 'not_found', 'Étiquette introuvable.')
}

export async function filesWithTag(ownerId: string, tagId: string): Promise<{ tag: Tag; items: DecoratedItem[] }> {
	const { rows } = await pool.query<Tag>('SELECT id, name, color FROM tags WHERE id = $1 AND owner_id = $2', [tagId, ownerId])
	if (!rows[0]) throw new FileError(404, 'not_found', 'Étiquette introuvable.')
	const files = await pool.query<{ file_id: string }>('SELECT file_id FROM file_tags WHERE tag_id = $1', [tagId])
	return { tag: rows[0], items: await decorate(ownerId, await liveItems(ownerId, files.rows.map((r) => r.file_id))) }
}

/** Remplace les étiquettes d'un élément par `tagIds` (étiquettes du même compte uniquement). */
export async function setItemTags(ownerId: string, id: string, tagIds: string[]): Promise<Tag[]> {
	const item = await getItem(ownerId, id)
	const client = await pool.connect()
	try {
		await client.query('BEGIN')
		await client.query('DELETE FROM file_tags ft USING tags t WHERE ft.tag_id = t.id AND t.owner_id = $1 AND ft.file_id = $2', [ownerId, item.id])
		if (tagIds.length) {
			await client.query(
				`INSERT INTO file_tags (tag_id, file_id) SELECT id, $3 FROM tags WHERE owner_id = $1 AND id = ANY($2::uuid[])`,
				[ownerId, tagIds, item.id],
			)
		}
		await client.query('COMMIT')
	} catch (e) {
		await client.query('ROLLBACK')
		throw e
	} finally {
		client.release()
	}
	return (await decorate(ownerId, [item]))[0].tags
}
