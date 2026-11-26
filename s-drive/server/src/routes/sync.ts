import { hostname } from 'node:os'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { pool } from '../db.js'
import { authenticateBasic, hashAppPassword, newAppPassword, type ClientUser } from '../security/basic.js'
import { logEvent } from '../security/events.js'
import { getUsage } from '../storage/quota.js'

// =============================================================================
//  API des applications S-Drive (Windows…), authentifiée en « Basic » comme WebDAV.
//   GET  /api/sync/me        compte + espace
//   GET  /api/sync/tree      arborescence complète (chemins, tailles, dates) en une requête
//   POST /api/sync/register  première connexion d'un appareil : avec le mot de passe du COMPTE,
//                            crée et renvoie un mot de passe d'application propre à cet appareil
//  Les contenus passent par WebDAV (/dav) : GET, PUT, MKCOL, MOVE, DELETE.
// =============================================================================

declare module 'fastify' {
	interface FastifyRequest { syncUser: ClientUser | null }
}

async function requireClient(req: FastifyRequest, reply: FastifyReply) {
	const r = await authenticateBasic(req)
	if (!r.ok) {
		if (r.retryAfter) reply.header('Retry-After', String(r.retryAfter))
		return reply.code(r.status).send({ error: r.status === 401 ? 'unauthenticated' : r.status === 429 ? 'throttled' : 'refused', message: r.message })
	}
	req.syncUser = r.user
}

export async function syncRoutes(app: FastifyInstance): Promise<void> {
	app.decorateRequest('syncUser', null)
	app.addHook('preHandler', requireClient)

	app.get('/api/sync/me', async (req) => {
		const u = req.syncUser!
		const { rows } = await pool.query('SELECT username, display_name, email FROM users WHERE id = $1', [u.id])
		return { username: rows[0].username, displayName: rows[0].display_name, email: rows[0].email, usage: await getUsage(u.id) }
	})

	app.get('/api/sync/tree', async (req) => {
		const u = req.syncUser!
		// Éléments visibles (ni eux ni un parent à la corbeille), avec leur chemin complet
		const { rows } = await pool.query(
			`WITH RECURSIVE t AS (
			   SELECT id, kind, name, size, updated_at, name::text AS path
			     FROM files WHERE owner_id = $1 AND parent_id IS NULL AND trashed_at IS NULL
			   UNION ALL
			   SELECT f.id, f.kind, f.name, f.size, f.updated_at, t.path || '/' || f.name
			     FROM files f JOIN t ON f.parent_id = t.id
			    WHERE f.owner_id = $1 AND f.trashed_at IS NULL
			 )
			 SELECT id, kind, path, size, updated_at FROM t ORDER BY path`,
			[u.id],
		)
		return {
			generatedAt: new Date().toISOString(),
			usage: await getUsage(u.id),
			items: rows.map((r) => ({ id: r.id, kind: r.kind, path: r.path, size: Number(r.size), updatedAt: r.updated_at.toISOString() })),
		}
	})

	app.post('/api/sync/register', async (req, reply) => {
		const u = req.syncUser!
		if (u.appPasswordId) {
			// Déjà un mot de passe d'application : rien à créer
			return reply.code(400).send({ error: 'already_app_password', message: 'Connectez-vous avec le mot de passe de votre compte pour enregistrer un nouvel appareil.' })
		}
		const b = z.object({ device: z.string().trim().min(1).max(60).default(hostname()) }).safeParse(req.body ?? {})
		const device = b.success ? b.data.device : 'Appareil'
		const name = `Application S-Drive — ${device}`.slice(0, 80)
		const token = newAppPassword()
		await pool.query('INSERT INTO app_passwords (user_id, name, token_hash) VALUES ($1, $2, $3)', [u.id, name, hashAppPassword(token)])
		await logEvent(req, 'app_password.create', { userId: u.id, meta: { name, via: 'application' } })
		const { rows } = await pool.query('SELECT username, display_name FROM users WHERE id = $1', [u.id])
		return reply.code(201).send({ username: rows[0].username, displayName: rows[0].display_name, appPassword: token, name })
	})
}
