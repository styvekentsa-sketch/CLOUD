import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db.js'
import { requireUser } from '../security/guards.js'

// Activité de la personne connectée : ses fichiers (file_activity) et la sécurité de son compte (events).

const SECURITY = [
	'login.success', 'login.failure', 'logout', 'password.change', 'sessions.revoke', 'session.revoke', 'share.create', 'share.revoke',
	'app_password.create', 'app_password.revoke', 'user.update', 'integration.create', 'integration.update', 'integration.rotate', 'integration.revoke',
]
const GROUPS: Record<string, string[] | null> = {
	all: null,
	added: ['file.created', 'file.restored'],
	changed: ['file.updated', 'file.moved'],
	removed: ['file.trashed', 'file.deleted'],
	security: [],
}

const query = z.object({
	filter: z.enum(['all', 'added', 'changed', 'removed', 'security']).default('all'),
	q: z.string().trim().max(100).default(''),
	before: z.string().max(80).regex(/^[0-9T:.+\- ]+\|[fs]\|\d{1,18}$/).optional(),
	limit: z.coerce.number().int().min(1).max(200).default(60),
})

export async function activityRoutes(app: FastifyInstance): Promise<void> {
	app.addHook('preHandler', requireUser)

	app.get('/api/activity', async (req, reply) => {
		const p = query.safeParse(req.query)
		if (!p.success) return reply.code(400).send({ error: 'validation', message: 'Paramètres invalides.' })
		const { filter, q, limit } = p.data
		const [at, src, id] = p.data.before?.split('|') ?? []
		if (at !== undefined && Number.isNaN(Date.parse(at))) return reply.code(400).send({ error: 'validation', message: 'Curseur invalide.' })
		const { rows } = await pool.query(
			`SELECT x.*, x.created_at::text AS at_exact, l.id IS NOT NULL AS known, l.parent_id, l.trashed_at, i.name AS source_name
			   FROM (
			     SELECT 'f' AS src, a.id, a.created_at, a.type, a.item_id, a.item_kind, a.item_name, a.path, a.previous_path, a.size, a.count,
			            a.source, a.source_id, NULL::text AS ip, NULL::text AS ua, NULL::jsonb AS meta, NULL::text AS actor
			       FROM file_activity a
			      WHERE a.owner_id = $1 AND $2 <> 'security' AND ($3::text[] IS NULL OR a.type = ANY($3))
			        AND ($4 = '' OR lower(a.item_name) LIKE '%' || lower($4) || '%' ESCAPE '\\')
			        AND ($5::timestamptz IS NULL OR (a.created_at, 'f', a.id) < ($5::timestamptz, $6::text, $7::bigint))
			      UNION ALL
			     SELECT 's', e.id, e.created_at, e.type, NULL, NULL, NULL, NULL, NULL, NULL, 1, NULL, NULL, e.ip, e.user_agent, e.meta,
			            CASE WHEN e.actor_id IS DISTINCT FROM $1 THEN u.display_name END
			       FROM events e LEFT JOIN users u ON u.id = e.actor_id
			      WHERE e.user_id = $1 AND $2 IN ('all', 'security') AND $4 = '' AND e.type = ANY($8)
			        AND ($5::timestamptz IS NULL OR (e.created_at, 's', e.id) < ($5::timestamptz, $6::text, $7::bigint))
			      ORDER BY created_at DESC, src DESC, id DESC LIMIT $9
			   ) x
			   LEFT JOIN files l ON l.id = x.item_id AND l.owner_id = $1
			   LEFT JOIN integrations i ON i.id = x.source_id
			  ORDER BY x.created_at DESC, x.src DESC, x.id DESC`,
			[req.sdUser!.id, filter, GROUPS[filter], q.replace(/[\\%_]/g, (c) => `\\${c}`), at ?? null, src ?? null, id ?? null, SECURITY, limit],
		)
		const last = rows[rows.length - 1]
		return {
			items: rows.map((r) => ({
				id: `${r.src}${r.id}`, at: r.created_at, type: r.type, count: r.count,
				...(r.src === 'f' ? {
					item: {
						id: r.item_id, kind: r.item_kind, name: r.item_name, path: r.path, previousPath: r.previous_path, size: r.size === null ? null : Number(r.size),
						state: !r.known ? 'gone' : r.trashed_at ? 'trashed' : 'live', parentId: r.parent_id,
					},
					source: r.source, sourceName: r.source_name,
				} : { ip: r.ip, userAgent: r.ua, meta: r.meta ?? {}, actor: r.actor }),
			})),
			next: rows.length === limit && last ? `${last.at_exact}|${last.src}|${last.id}` : null,
		}
	})
}
