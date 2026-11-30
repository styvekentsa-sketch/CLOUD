import { pool } from '../db.js'
import { createFolder, getItem, type Item } from '../storage/files.js'

// Intégrations : applications extérieures reliées à S-Drive (ex. Dashboard GTC).
// Chacune agit au nom d'un compte S-Drive et ne voit QUE son dossier.

export const SCOPES = ['events:write', 'files:read', 'files:write', 'files:delete'] as const
export type Scope = (typeof SCOPES)[number]

export type Integration = {
	id: string
	name: string
	ownerId: string
	rootFolder: string
	rootId: string | null
	scopes: Scope[]
	status: 'active' | 'paused'
	webhookUrl: string | null
	webhookSecret: string // chiffré
}

type Row = {
	id: string; name: string; owner_id: string; root_folder: string; root_id: string | null
	scopes: Scope[]; status: 'active' | 'paused'; webhook_url: string | null; webhook_secret: string
}
const COLS = 'i.id, i.name, i.owner_id, i.root_folder, i.root_id, i.scopes, i.status, i.webhook_url, i.webhook_secret'
const toIntegration = (r: Row): Integration => ({
	id: r.id, name: r.name, ownerId: r.owner_id, rootFolder: r.root_folder, rootId: r.root_id,
	scopes: r.scopes, status: r.status, webhookUrl: r.webhook_url, webhookSecret: r.webhook_secret,
})

export type KeyHolder = Integration & { ownerActive: boolean; ownerAdmin: boolean }

export async function findByKeyHash(hash: string): Promise<KeyHolder | null> {
	const { rows } = await pool.query<Row & { owner_status: string; owner_role: string }>(
		`SELECT ${COLS}, u.status AS owner_status, u.role AS owner_role
		   FROM integrations i JOIN users u ON u.id = i.owner_id WHERE i.key_hash = $1`,
		[hash],
	)
	const r = rows[0]
	return r ? { ...toIntegration(r), ownerActive: r.owner_status === 'active', ownerAdmin: r.owner_role === 'admin' } : null
}

export async function findById(id: string): Promise<Integration | null> {
	const { rows } = await pool.query<Row>(`SELECT ${COLS} FROM integrations i WHERE i.id = $1`, [id])
	return rows[0] ? toIntegration(rows[0]) : null
}

/** Intégrations à prévenir des changements d'un compte (petit cache : appelé à chaque écriture). */
const cache = new Map<string, { until: number; list: Integration[] }>()
export const forgetCache = (): void => cache.clear()
export async function listeningTo(ownerId: string): Promise<Integration[]> {
	const hit = cache.get(ownerId)
	if (hit && hit.until > Date.now()) return hit.list
	const { rows } = await pool.query<Row>(
		`SELECT ${COLS} FROM integrations i WHERE i.owner_id = $1 AND i.status = 'active' AND i.webhook_url IS NOT NULL`,
		[ownerId],
	)
	const list = rows.map(toIntegration)
	cache.set(ownerId, { until: Date.now() + 10_000, list })
	return list
}

/**
 * Dossier de l'intégration (créé au besoin). Suivi par son identifiant : le renommer ou le
 * déplacer dans S-Drive ne casse pas la connexion ; s'il a été supprimé, il est recréé.
 */
export async function rootFolderId(it: Integration): Promise<string> {
	if (it.rootId) {
		try {
			const item = await getItem(it.ownerId, it.rootId)
			if (item.kind === 'folder') return item.id
		} catch { /* supprimé : recréé ci-dessous */ }
	}
	const id = await ensureFolder(it.ownerId, null, it.rootFolder)
	await pool.query('UPDATE integrations SET root_id = $2 WHERE id = $1', [it.id, id])
	it.rootId = id
	forgetCache()
	return id
}

async function child(ownerId: string, parentId: string | null, name: string): Promise<{ id: string; kind: string } | undefined> {
	const { rows } = await pool.query<{ id: string; kind: string }>(
		`SELECT id, kind FROM files WHERE owner_id = $1 AND parent_id IS NOT DISTINCT FROM $2
		   AND lower(name) = lower($3) AND trashed_at IS NULL`,
		[ownerId, parentId, name],
	)
	return rows[0]
}

/** Sous-dossier existant ou créé ; supporte deux créations simultanées. */
export async function ensureFolder(ownerId: string, parentId: string | null, name: string): Promise<string> {
	const found = await child(ownerId, parentId, name)
	if (found?.kind === 'folder') return found.id
	try {
		return (await createFolder(ownerId, parentId, name)).id
	} catch (e) {
		const again = await child(ownerId, parentId, name)
		if (again?.kind === 'folder') return again.id
		throw e
	}
}

/** Élément à l'intérieur du dossier de l'intégration (chemin vide = le dossier lui-même). */
export async function resolveInside(it: Integration, rootId: string, segments: string[]): Promise<Item | null> {
	let id = rootId
	for (const name of segments) {
		const c = await child(it.ownerId, id, name)
		if (!c) return null
		id = c.id
	}
	return getItem(it.ownerId, id)
}
