import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db.js'
import { requireUser } from '../security/guards.js'
import { forgetClientAuth, hashAppPassword, newAppPassword } from '../security/basic.js'
import { logEvent } from '../security/events.js'

// Mots de passe d'application : un par appareil ou logiciel (lecteur réseau, sauvegarde
// automatique d'un site, rclone…). Affiché UNE seule fois à la création, révocable seul.
export async function appPasswordRoutes(app: FastifyInstance): Promise<void> {
	app.addHook('preHandler', requireUser)

	app.get('/api/me/app-passwords', async (req) => {
		const { rows } = await pool.query(
			`SELECT id, name, created_at, last_used_at, last_ip FROM app_passwords
			  WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`,
			[req.sdUser!.id],
		)
		return {
			appPasswords: rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at, lastIp: r.last_ip })),
		}
	})

	app.post('/api/me/app-passwords', async (req, reply) => {
		const b = z.object({ name: z.string().trim().min(1, { error: 'Donnez un nom (ex. « PC du bureau »).' }).max(80) }).safeParse(req.body)
		if (!b.success) return reply.code(400).send({ error: 'validation', message: b.error.issues[0].message, fields: { name: b.error.issues[0].message } })
		const { rows: count } = await pool.query('SELECT count(*)::int AS n FROM app_passwords WHERE user_id = $1 AND revoked_at IS NULL', [req.sdUser!.id])
		if (count[0].n >= 50) return reply.code(409).send({ error: 'limit', message: 'Maximum 50 mots de passe d’application : révoquez ceux qui ne servent plus.' })
		const token = newAppPassword()
		const { rows } = await pool.query(
			'INSERT INTO app_passwords (user_id, name, token_hash) VALUES ($1, $2, $3) RETURNING id, created_at',
			[req.sdUser!.id, b.data.name, hashAppPassword(token)],
		)
		await logEvent(req, 'app_password.create', { userId: req.sdUser!.id, meta: { name: b.data.name } })
		// Le mot de passe n'est renvoyé qu'ici : seul son empreinte est conservée
		return reply.code(201).send({ id: rows[0].id, name: b.data.name, createdAt: rows[0].created_at, password: token, username: req.sdUser!.username })
	})

	app.delete('/api/me/app-passwords/:id', async (req, reply) => {
		const p = z.object({ id: z.string().uuid() }).safeParse(req.params)
		if (!p.success) return reply.code(404).send({ error: 'not_found', message: 'Introuvable.' })
		const { rows } = await pool.query(
			'UPDATE app_passwords SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING name',
			[p.data.id, req.sdUser!.id],
		)
		if (!rows[0]) return reply.code(404).send({ error: 'not_found', message: 'Déjà révoqué ou introuvable.' })
		forgetClientAuth(req.sdUser!.id) // effet immédiat sur les clients connectés
		await logEvent(req, 'app_password.revoke', { userId: req.sdUser!.id, meta: { name: rows[0].name } })
		return { ok: true }
	})
}
