import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { currentUser } from '../security/sessions.js'
import { closeAllStreams, openStream } from '../security/live.js'
import { TOKEN_RE, resetIdFor } from '../security/passwordResets.js'

// =============================================================================
//  Flux temps réel (Server-Sent Events) :
//   /api/me/stream                    personne connectée (+ canal des administrateurs)
//   /api/auth/password-reset/stream   navigateur qui attend la validation d'un mot de passe oublié
// =============================================================================

// Flux publics limités par adresse IP (chacun garde une connexion ouverte)
const MAX_PUBLIC_PER_IP = 5
const publicByIp = new Map<string, number>()

export async function liveRoutes(app: FastifyInstance): Promise<void> {
	app.addHook('preClose', async () => closeAllStreams())

	app.get('/api/me/stream', async (req, reply) => {
		const me = await currentUser(req)
		if (!me) return reply.code(401).send({ error: 'unauthenticated' })
		const keys = [`user:${me.id}`, 'all', ...(me.role === 'admin' ? ['admins'] : [])]
		// Signe de vie : la session doit rester ouverte (déconnexion, compte désactivé → flux coupé)
		openStream(reply, keys, async () => (await currentUser(req))?.id === me.id)
	})

	app.get('/api/auth/password-reset/stream', async (req, reply) => {
		const q = z.object({ token: z.string().max(100) }).safeParse(req.query)
		if (!q.success || !TOKEN_RE.test(q.data.token)) return reply.code(400).send({ error: 'validation' })
		const n = publicByIp.get(req.ip) ?? 0
		if (n >= MAX_PUBLIC_PER_IP) return reply.code(429).send({ error: 'throttled' })
		// Secret inconnu (compte inexistant) : flux ouvert quand même, il ne recevra rien
		const id = await resetIdFor(q.data.token)
		publicByIp.set(req.ip, n + 1)
		reply.raw.on('close', () => {
			const left = (publicByIp.get(req.ip) ?? 1) - 1
			if (left > 0) publicByIp.set(req.ip, left); else publicByIp.delete(req.ip)
		})
		openStream(reply, id ? [`reset:${id}`] : [], async () => true)
	})
}
