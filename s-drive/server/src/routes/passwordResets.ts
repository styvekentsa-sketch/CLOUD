import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { config } from '../config.js'
import { requireAdmin } from '../security/guards.js'
import { logEvent } from '../security/events.js'
import { recordFailure, recordSuccess, retryAfter } from '../security/throttle.js'
import { publish } from '../security/live.js'
import {
	ResetError, TOKEN_RE, approveReset, completeReset, listResets, rejectReset, requestReset, resetState,
} from '../security/passwordResets.js'

// =============================================================================
//  « Mot de passe oublié ? » (page de connexion) et validation par un administrateur
//  (Tableau de bord > Mots de passe oubliés).
// =============================================================================

// Limite d'envoi des demandes (en mémoire) : par adresse IP et par compte visé, sur 1 h
const WINDOW_MS = 3600_000
const recent = new Map<string, number[]>()
function tooMany(key: string, max: number, now = Date.now()): boolean {
	const list = (recent.get(key) ?? []).filter((t) => now - t < WINDOW_MS)
	if (list.length >= max) { recent.set(key, list); return true }
	list.push(now)
	recent.set(key, list)
	if (recent.size > 5000) for (const [k, v] of recent) if (!v.some((t) => now - t < WINDOW_MS)) recent.delete(k)
	return false
}

const token = z.string().max(100)
const password = z.string()
	.min(config.passwordMinLength, { error: `Au moins ${config.passwordMinLength} caractères.` })
	.max(256, { error: 'Mot de passe trop long.' })

export async function passwordResetRoutes(app: FastifyInstance): Promise<void> {
	// --- Visiteur (non connecté) ---
	app.post('/api/auth/password-reset', async (req, reply) => {
		const b = z.object({ login: z.string().trim().min(1).max(254) }).safeParse(req.body)
		if (!b.success) return reply.code(400).send({ error: 'validation', message: 'Indiquez votre nom d’utilisateur ou votre adresse e-mail.', fields: { login: 'Champ obligatoire.' } })
		if (tooMany(`ip:${req.ip}`, 5) || tooMany(`login:${b.data.login.toLowerCase()}`, 3)) {
			return reply.code(429).send({ error: 'throttled', message: 'Trop de demandes. Réessayez dans une heure, ou contactez directement l’administrateur.' })
		}
		const r = await requestReset(b.data.login, { ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '') })
		if (r.user) {
			await logEvent(req, 'password_reset.request', { userId: r.user.id, meta: { username: r.user.username } })
		}
		return { request: r.token }
	})

	// État de la demande (le navigateur l'interroge en attendant la validation) ou du lien reçu
	app.post('/api/auth/password-reset/status', async (req, reply) => {
		const b = z.object({ token }).safeParse(req.body)
		if (!b.success) return reply.code(400).send({ error: 'validation' })
		return resetState(b.data.token)
	})

	app.post('/api/auth/password-reset/complete', async (req, reply) => {
		const b = z.object({ token, password }).safeParse(req.body)
		if (!b.success) {
			const pw = b.error.issues.find((i) => i.path[0] === 'password')
			return reply.code(400).send({ error: 'validation', message: pw?.message ?? 'Requête invalide.', fields: pw ? { password: pw.message } : {} })
		}
		const key = 'password-reset'
		const wait = retryAfter(req.ip, key)
		if (wait > 0) return reply.code(429).send({ error: 'throttled', message: `Trop d’essais. Réessayez dans ${wait} s.`, retryAfter: wait })
		const done = TOKEN_RE.test(b.data.token) ? await completeReset(b.data.token, b.data.password) : null
		if (!done) {
			recordFailure(req.ip, key)
			return reply.code(410).send({ error: 'invalid', message: 'Cette demande n’est plus valable (expirée, déjà utilisée ou non validée). Faites une nouvelle demande.' })
		}
		recordSuccess(req.ip, key)
		publish(`reset:${done.id}`, { type: 'reset-status' })
		await logEvent(req, 'password.reset', { userId: done.userId, meta: { username: done.username, via: done.via, sessionsClosed: done.sessionsClosed } })
		return { ok: true, username: done.username }
	})

	// --- Administration ---
	app.register(async (admin) => {
		admin.addHook('preHandler', requireAdmin)

		admin.get('/api/admin/password-resets', async (req, reply) => {
			const q = z.object({ status: z.enum(['pending', 'all']).default('pending') }).safeParse(req.query)
			if (!q.success) return reply.code(400).send({ error: 'validation' })
			return { requests: await listResets(q.data.status) }
		})

		admin.post('/api/admin/password-resets/:id/approve', async (req, reply) => {
			const p = z.object({ id: z.string().uuid() }).safeParse(req.params)
			if (!p.success) return reply.code(404).send({ error: 'not_found', message: 'Demande introuvable.' })
			try {
				const r = await approveReset(p.data.id, req.sdUser!.id)
				publish(`reset:${p.data.id}`, { type: 'reset-status' })
				await logEvent(req, 'password_reset.approve', { userId: r.userId, actorId: req.sdUser!.id, meta: { username: r.username, requestId: p.data.id } })
				return { token: r.token }
			} catch (e) {
				if (e instanceof ResetError) return reply.code(e.statusCode).send({ error: e.code, message: e.message })
				throw e
			}
		})

		admin.post('/api/admin/password-resets/:id/reject', async (req, reply) => {
			const p = z.object({ id: z.string().uuid() }).safeParse(req.params)
			if (!p.success) return reply.code(404).send({ error: 'not_found', message: 'Demande introuvable.' })
			try {
				const r = await rejectReset(p.data.id, req.sdUser!.id)
				publish(`reset:${p.data.id}`, { type: 'reset-status' })
				await logEvent(req, 'password_reset.reject', { userId: r.userId, actorId: req.sdUser!.id, meta: { username: r.username, requestId: p.data.id } })
				return { ok: true }
			} catch (e) {
				if (e instanceof ResetError) return reply.code(e.statusCode).send({ error: e.code, message: e.message })
				throw e
			}
		})
	})
}
