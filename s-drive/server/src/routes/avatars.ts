import { createReadStream } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db.js'
import { requireUser } from '../security/guards.js'
import { ROOT, UUID_RE } from '../storage/layout.js'

// =============================================================================
//  Photos de profil (comme WhatsApp). L'image est recadrée et réduite dans le
//  navigateur (carré 512 px) ; le serveur vérifie le format réel (octets de tête)
//  et la taille, puis la range dans <STORAGE_DIR>/avatars/<id>. Hors quota.
//   PUT    /api/me/avatar               corps : image/jpeg | image/webp | image/png (≤ 1 Mo)
//   DELETE /api/me/avatar
//   GET    /api/avatars                 { identifiant: version } des membres qui ont une photo
//   GET    /api/avatars/u/:username     l'image (cache long : l'adresse change avec la version)
// =============================================================================

const AVATAR_DIR = join(ROOT, 'avatars')
const MAX_BYTES = 1024 * 1024

/** Format réel d'après les premiers octets (le Content-Type annoncé ne suffit pas). */
function sniff(b: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
	if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
	if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
	if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
	return null
}

export async function avatarRoutes(app: FastifyInstance): Promise<void> {
	app.addHook('preHandler', requireUser)
	app.addContentTypeParser(['image/jpeg', 'image/png', 'image/webp'], { parseAs: 'buffer', bodyLimit: MAX_BYTES }, (_req, body, done) => done(null, body))

	app.put('/api/me/avatar', { bodyLimit: MAX_BYTES }, async (req, reply) => {
		const body = req.body as Buffer
		if (!Buffer.isBuffer(body) || body.length < 100) return reply.code(400).send({ error: 'invalid', message: 'Image vide ou illisible.' })
		const mime = sniff(body)
		if (!mime) return reply.code(415).send({ error: 'format', message: 'Format non pris en charge (JPEG, PNG ou WebP).' })
		const me = req.sdUser!
		await mkdir(AVATAR_DIR, { recursive: true })
		const target = join(AVATAR_DIR, me.id)
		const tmp = `${target}.${Date.now()}.part`
		await writeFile(tmp, body)
		await rename(tmp, target)
		const version = Date.now()
		await pool.query('UPDATE users SET avatar_version = $2, avatar_mime = $3 WHERE id = $1', [me.id, version, mime])
		return { version }
	})

	app.delete('/api/me/avatar', async (req) => {
		const me = req.sdUser!
		await pool.query('UPDATE users SET avatar_version = NULL, avatar_mime = NULL WHERE id = $1', [me.id])
		await rm(join(AVATAR_DIR, me.id), { force: true })
		return { ok: true }
	})

	app.get('/api/avatars', async () => {
		const { rows } = await pool.query(
			"SELECT username, avatar_version FROM users WHERE avatar_version IS NOT NULL AND status = 'active'")
		return { avatars: Object.fromEntries(rows.map((r) => [r.username, Number(r.avatar_version)])) }
	})

	app.get('/api/avatars/u/:username', async (req, reply) => {
		const p = z.object({ username: z.string().min(1).max(100) }).safeParse(req.params)
		if (!p.success) return reply.code(404).send()
		const { rows } = await pool.query('SELECT id, avatar_mime FROM users WHERE lower(username) = lower($1) AND avatar_version IS NOT NULL', [p.data.username])
		const u = rows[0]
		if (!u || !UUID_RE.test(u.id)) return reply.code(404).send()
		reply.header('Content-Type', u.avatar_mime ?? 'image/jpeg')
		// L'adresse contient ?v=<version> : l'image peut être gardée en cache longtemps (navigateur uniquement)
		reply.header('Cache-Control', 'private, max-age=31536000, immutable')
		return reply.send(createReadStream(join(AVATAR_DIR, u.id)).on('error', () => reply.code(404).send()))
	})
}
