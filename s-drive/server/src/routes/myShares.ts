import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db.js'
import { requireUser } from '../security/guards.js'
import { logEvent } from '../security/events.js'
import { hashPassword } from '../security/password.js'
import { breadcrumb, getItem, liveItems } from '../storage/files.js'
import { createShare, revokeShare, shareStatus, tokenOf } from '../sharing/shares.js'
import { sendError } from './files.js'

// =============================================================================
//  Fichiers > Partages : liens publics créés par la personne connectée.
//  L'administration garde la vue d'ensemble (routes/shares.ts).
// =============================================================================

const id = z.string().uuid()
const bad = { error: 'validation', message: 'Requête invalide.' }
const password = z.string().min(4, 'Mot de passe trop court (4 caractères minimum).').max(200)
const expires = z.string().datetime({ offset: true }).nullable()

type Row = {
	id: string; item_id: string | null; item_type: 'file' | 'folder'; item_name: string; item_path: string; token_sealed: string | null
	protected: boolean; expires_at: Date | null; revoked_at: Date | null; created_at: Date; views: number; downloads: number; last_access_at: Date | null
	size: string | null; mime: string | null; parent_id: string | null
}

async function list(ownerId: string, itemId?: string) {
	const { rows } = await pool.query<Row>(
		`SELECT s.id, s.item_id, s.item_type, coalesce(f.name, s.item_name) AS item_name, s.item_path, s.token_sealed,
		        s.password_hash IS NOT NULL AS protected, s.expires_at, s.revoked_at, s.created_at, s.views, s.downloads, s.last_access_at,
		        f.size, f.mime, f.parent_id
		   FROM shares s LEFT JOIN files f ON f.id = s.item_id
		  WHERE s.owner_id = $1 AND s.revoked_at IS NULL ${itemId ? 'AND s.item_id = $2' : ''}
		  ORDER BY s.created_at DESC LIMIT 500`,
		itemId ? [ownerId, itemId] : [ownerId],
	)
	const live = new Set((await liveItems(ownerId, rows.flatMap((r) => (r.item_id ? [r.item_id] : [])))).map((i) => i.id))
	return rows.map((r) => ({
		id: r.id,
		itemId: r.item_id,
		parentId: r.parent_id,
		itemType: r.item_type,
		itemName: r.item_name,
		itemPath: r.item_path,
		size: r.size === null ? null : Number(r.size),
		mime: r.mime,
		token: tokenOf(r.token_sealed),
		protected: r.protected,
		expiresAt: r.expires_at,
		createdAt: r.created_at,
		views: r.views,
		downloads: r.downloads,
		lastAccessAt: r.last_access_at,
		status: shareStatus({ revokedAt: r.revoked_at, expiresAt: r.expires_at }),
		// L'élément partagé a été supprimé ou mis à la corbeille : le lien ne mène plus à rien
		available: !!r.item_id && live.has(r.item_id),
	}))
}

export async function myShareRoutes(app: FastifyInstance): Promise<void> {
	app.addHook('preHandler', requireUser)

	app.get('/api/shares', async (req, reply) => {
		const q = z.object({ item: id.optional() }).safeParse(req.query)
		if (!q.success) return reply.code(400).send(bad)
		return { shares: await list(req.sdUser!.id, q.data.item) }
	})

	app.post('/api/shares', async (req, reply) => {
		const b = z.object({ itemId: id, password: password.nullable().optional(), expiresAt: expires.optional() }).safeParse(req.body)
		if (!b.success) {
			const pw = b.error.issues.find((i) => i.path[0] === 'password')
			return reply.code(400).send({ ...bad, ...(pw ? { message: pw.message, fields: { password: pw.message } } : {}) })
		}
		const me = req.sdUser!
		const expiresAt = b.data.expiresAt ? new Date(b.data.expiresAt) : null
		if (expiresAt && expiresAt.getTime() <= Date.now()) {
			return reply.code(400).send({ error: 'validation', message: 'La date d’expiration doit être dans le futur.', fields: { expiresAt: 'Date passée.' } })
		}
		try {
			const item = await getItem(me.id, b.data.itemId)
			const path = (await breadcrumb(me.id, item.id)).slice(0, -1).map((p) => p.name).join('/')
			const s = await createShare({
				ownerId: me.id, itemId: item.id, itemType: item.kind, itemName: item.name, itemPath: path,
				password: b.data.password ?? null, expiresAt,
			})
			await logEvent(req, 'share.create', {
				userId: me.id, actorId: me.id,
				meta: { shareId: s.id, username: me.username, itemName: item.name, itemType: item.kind, itemPath: path, protected: !!b.data.password, expiresAt },
			})
			return reply.code(201).send((await list(me.id, item.id)).find((x) => x.id === s.id))
		} catch (e) {
			return sendError(reply, e)
		}
	})

	// Changer le mot de passe (null = le retirer) ou l'expiration (null = jamais)
	app.patch('/api/shares/:id', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		const b = z.object({ password: password.nullable().optional(), expiresAt: expires.optional() }).safeParse(req.body)
		if (!p.success || !b.success) {
			const pw = b.success ? undefined : b.error.issues.find((i) => i.path[0] === 'password')
			return reply.code(400).send({ ...bad, ...(pw ? { message: pw.message, fields: { password: pw.message } } : {}) })
		}
		const me = req.sdUser!
		const sets: string[] = []
		const params: unknown[] = [p.data.id, me.id]
		if (b.data.password !== undefined) {
			params.push(b.data.password === null ? null : await hashPassword(b.data.password))
			sets.push(`password_hash = $${params.length}`)
		}
		if (b.data.expiresAt !== undefined) {
			const at = b.data.expiresAt === null ? null : new Date(b.data.expiresAt)
			if (at && at.getTime() <= Date.now()) {
				return reply.code(400).send({ error: 'validation', message: 'La date d’expiration doit être dans le futur.', fields: { expiresAt: 'Date passée.' } })
			}
			params.push(at)
			sets.push(`expires_at = $${params.length}`)
		}
		if (!sets.length) return reply.code(400).send(bad)
		const { rows } = await pool.query<{ item_id: string | null }>(
			`UPDATE shares SET ${sets.join(', ')} WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL RETURNING item_id`, params)
		if (!rows[0]) return reply.code(404).send({ error: 'not_found', message: 'Partage introuvable.' })
		return (await list(me.id)).find((x) => x.id === p.data.id)
	})

	app.delete('/api/shares/:id', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		if (!p.success) return reply.code(404).send({ error: 'not_found', message: 'Partage introuvable.' })
		const me = req.sdUser!
		const s = await revokeShare(me.id, p.data.id)
		if (!s) return reply.code(404).send({ error: 'not_found', message: 'Partage introuvable.' })
		await logEvent(req, 'share.revoke', {
			userId: me.id, actorId: me.id, meta: { shareId: p.data.id, username: me.username, itemName: s.item_name, itemType: s.item_type, byOwner: true },
		})
		return { ok: true }
	})
}
