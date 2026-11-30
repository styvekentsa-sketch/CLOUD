import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db.js'
import { MEDIA_SQL, kindOf, largeView } from '../media/engine.js'
import { requireUser } from '../security/guards.js'
import { FileError, openFile } from '../storage/files.js'
import { thumbPath } from '../storage/layout.js'

// Médiathèque de la personne connectée : Photos, Vidéos, Audio (jamais la corbeille).
//   GET /api/media?kind=photo|video|audio&before=<curseur>&limit=   du plus récent au plus ancien
//   GET /api/media/:id/thumb?size=grid|large                        vignette ou vue plein écran (WebP)

/** Version du contenu : change quand le fichier est remplacé (adresse de vignette différente). */
const version = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12)

const query = z.object({
	kind: z.enum(['photo', 'video', 'audio']),
	before: z.string().max(100).regex(/^[0-9T:.+\- ]+\|[0-9a-f-]{36}$/).optional(),
	limit: z.coerce.number().int().min(1).max(500).default(200),
})

const DEAD = `WITH RECURSIVE dead AS (
	SELECT id FROM files WHERE owner_id = $1 AND trashed_at IS NOT NULL
	UNION SELECT f.id FROM files f JOIN dead d ON f.parent_id = d.id
)`

export async function mediaRoutes(app: FastifyInstance): Promise<void> {
	app.addHook('preHandler', requireUser)

	app.get('/api/media', async (req, reply) => {
		const q = query.safeParse(req.query)
		if (!q.success) return reply.code(400).send({ error: 'validation', message: 'Paramètres invalides.' })
		const me = req.sdUser!.id
		const base = `FROM files f LEFT JOIN media m ON m.file_id = f.id AND m.storage_key = f.storage_key
			WHERE f.owner_id = $1 AND f.kind = 'file' AND ${MEDIA_SQL[q.data.kind]} AND f.id NOT IN (SELECT id FROM dead)`
		const params: unknown[] = [me]
		let where = ''
		if (q.data.before) {
			const [at, id] = q.data.before.split('|')
			if (Number.isNaN(Date.parse(at))) return reply.code(400).send({ error: 'validation', message: 'Curseur invalide.' })
			params.push(at, id)
			where = 'AND (coalesce(m.taken_at, f.created_at), f.id) < ($2::timestamptz, $3::uuid)'
		}
		params.push(q.data.limit)
		const [list, total] = await Promise.all([
			pool.query(
				`${DEAD} SELECT f.id, f.parent_id, f.name, f.size, f.mime, f.created_at, f.updated_at, f.storage_key,
				   coalesce(m.taken_at, f.created_at) AS at, coalesce(m.taken_at, f.created_at)::text AS at_exact,
				   coalesce(m.status, 'pending') AS status, m.has_thumb, m.width, m.height, m.duration, m.title, m.artist, m.album
				 ${base} ${where} ORDER BY coalesce(m.taken_at, f.created_at) DESC, f.id DESC LIMIT $${params.length}`, params),
			q.data.before ? null : pool.query(`${DEAD} SELECT count(*)::int AS n, coalesce(sum(f.size), 0)::bigint AS bytes ${base}`, [me]),
		])
		const rows = list.rows
		const last = rows[rows.length - 1]
		return {
			items: rows.map((r) => ({
				id: r.id, parentId: r.parent_id, kind: 'file', name: r.name, size: Number(r.size), mime: r.mime,
				createdAt: r.created_at, updatedAt: r.updated_at, trashedAt: null,
				at: r.at, v: version(r.storage_key), ready: r.status === 'ready' || r.status === 'failed', thumb: r.has_thumb === true,
				width: r.width, height: r.height, duration: r.duration === null ? null : Number(r.duration),
				title: r.title, artist: r.artist, album: r.album,
			})),
			next: rows.length === q.data.limit && last ? `${last.at_exact}|${last.id}` : null,
			...(total ? { total: total.rows[0].n, bytes: Number(total.rows[0].bytes) } : {}),
		}
	})

	app.get('/api/media/:id/thumb', async (req, reply) => {
		const p = z.object({ id: z.string().uuid() }).safeParse(req.params)
		const size = (req.query as { size?: string }).size === 'large' ? 'large' : 'grid'
		const missing = () => reply.code(404).send({ error: 'not_found', message: 'Pas de vignette.' })
		if (!p.success) return missing()
		try {
			const f = await openFile(req.sdUser!.id, p.data.id) // vérifie le propriétaire et la corbeille
			const key = f.storageKey
			const path = size === 'grid' ? thumbPath(req.sdUser!.id, key, 'grid') : kindOf(f.item.mime) === 'photo' ? await largeView(req.sdUser!.id, key) : null
			const st = path ? await stat(path).catch(() => null) : null
			if (!path || !st) return missing()
			const etag = `"${version(key)}-${size}"`
			reply.header('Cache-Control', 'private, max-age=86400').header('ETag', etag).header('X-Content-Type-Options', 'nosniff')
			if (req.headers['if-none-match'] === etag) return reply.code(304).send()
			return reply.header('Content-Type', 'image/webp').header('Content-Length', st.size).send(createReadStream(path))
		} catch (e) {
			if (e instanceof FileError) return missing()
			throw e
		}
	})
}
