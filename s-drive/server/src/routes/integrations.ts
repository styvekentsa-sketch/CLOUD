import type { ServerResponse } from 'node:http'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { pool } from '../db.js'
import { announce, onSignal } from '../integrations/bus.js'
import { hashApiKey, keyHint, newApiKey, newWebhookSecret, seal } from '../integrations/crypto.js'
import { SCOPES, findById, forgetCache } from '../integrations/store.js'
import { enqueue, kick } from '../integrations/webhooks.js'
import { logEvent } from '../security/events.js'
import { requireAdmin } from '../security/guards.js'
import { currentUser } from '../security/sessions.js'
import { FileError, checkName } from '../storage/files.js'

// Console > Intégrations : applications reliées par API et webhooks (administrateurs).

const idParam = z.object({ id: z.string().uuid() })
const scopes = z.array(z.enum(SCOPES)).min(1, { error: 'Choisissez au moins une permission.' })

const LIST_SQL = `
	SELECT i.id, i.name, i.key_hint, i.root_folder, i.scopes, i.status, i.site, i.webhook_url, i.webhook_ok_at, i.webhook_error,
	       i.created_at, i.connected_at, i.last_seen_at, i.last_ip,
	       u.id AS owner_id, u.username, u.display_name, u.storage_used, u.storage_quota,
	       (SELECT count(*)::int FROM integration_events e WHERE e.integration_id = i.id AND e.received_at > now() - interval '24 hours') AS events_24h,
	       (SELECT count(*)::int FROM webhook_deliveries d WHERE d.integration_id = i.id AND d.status = 'pending') AS pending,
	       (SELECT count(*)::int FROM webhook_deliveries d WHERE d.integration_id = i.id AND d.status = 'failed') AS failed
	  FROM integrations i JOIN users u ON u.id = i.owner_id`

const view = (r: Record<string, any>) => ({
	id: r.id, name: r.name, keyHint: r.key_hint, rootFolder: r.root_folder, scopes: r.scopes, status: r.status, site: r.site,
	webhookUrl: r.webhook_url, webhookOkAt: r.webhook_ok_at, webhookError: r.webhook_error,
	createdAt: r.created_at, connectedAt: r.connected_at, lastSeenAt: r.last_seen_at, lastIp: r.last_ip,
	owner: { id: r.owner_id, username: r.username, displayName: r.display_name, used: Number(r.storage_used), quota: r.storage_quota === null ? null : Number(r.storage_quota) },
	events24h: r.events_24h, pending: r.pending, failed: r.failed,
})

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not_found', message: 'Connexion introuvable.' })
const invalid = (reply: FastifyReply, e: z.ZodError) => {
	const i = e.issues[0]
	return reply.code(400).send({ error: 'validation', message: i.message, fields: { [String(i.path[0] ?? 'form')]: i.message } })
}

export async function integrationsRoutes(app: FastifyInstance): Promise<void> {
	app.addHook('preHandler', requireAdmin)
	// Arrêt du serveur : les flux ouverts sont fermés (sinon l'arrêt attendrait les navigateurs)
	const streams = new Set<ServerResponse>()
	app.addHook('preClose', async () => { for (const s of streams) s.end() })

	app.get('/api/admin/integrations', async () => {
		const { rows } = await pool.query(`${LIST_SQL} ORDER BY i.created_at DESC`)
		return { integrations: rows.map(view) }
	})

	app.post('/api/admin/integrations', async (req, reply) => {
		const b = z.object({
			name: z.string().trim().min(1, { error: 'Donnez un nom (ex. « Dashboard GTC »).' }).max(80),
			ownerId: z.string().uuid({ error: 'Choisissez le compte S-Drive.' }),
			rootFolder: z.string().max(255),
			scopes,
		}).safeParse(req.body)
		if (!b.success) return invalid(reply, b.error)
		let folder: string
		try { folder = checkName(b.data.rootFolder) } catch (e) {
			if (e instanceof FileError) return reply.code(400).send({ error: 'validation', message: e.message, fields: { rootFolder: e.message } })
			throw e
		}
		const owner = await pool.query(`SELECT username FROM users WHERE id = $1 AND status = 'active'`, [b.data.ownerId])
		if (!owner.rows[0]) return reply.code(400).send({ error: 'validation', message: 'Compte introuvable ou désactivé.', fields: { ownerId: 'Compte introuvable ou désactivé.' } })
		const key = newApiKey()
		const secret = newWebhookSecret()
		const { rows } = await pool.query(
			`INSERT INTO integrations (name, owner_id, root_folder, scopes, key_hash, key_hint, webhook_secret, created_by)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
			[b.data.name, b.data.ownerId, folder, b.data.scopes, hashApiKey(key), keyHint(key), seal(secret), req.sdUser!.id],
		)
		await logEvent(req, 'integration.create', { userId: b.data.ownerId, actorId: req.sdUser!.id, meta: { name: b.data.name, folder, scopes: b.data.scopes } })
		announce({ integrationId: rows[0].id, kind: 'state' })
		// Secrets renvoyés une seule fois
		return reply.code(201).send({ id: rows[0].id, key, webhookSecret: secret })
	})

	app.patch('/api/admin/integrations/:id', async (req, reply) => {
		const p = idParam.safeParse(req.params)
		if (!p.success) return notFound(reply)
		const b = z.object({ name: z.string().trim().min(1).max(80).optional(), status: z.enum(['active', 'paused']).optional(), scopes: scopes.optional() }).safeParse(req.body)
		if (!b.success) return invalid(reply, b.error)
		const before = await findById(p.data.id)
		if (!before) return notFound(reply)
		await pool.query(
			'UPDATE integrations SET name = coalesce($2, name), status = coalesce($3, status), scopes = coalesce($4, scopes) WHERE id = $1',
			[p.data.id, b.data.name ?? null, b.data.status ?? null, b.data.scopes ?? null],
		)
		forgetCache()
		await logEvent(req, 'integration.update', { userId: before.ownerId, actorId: req.sdUser!.id, meta: { name: before.name, changes: b.data } })
		if (b.data.status && b.data.status !== before.status && before.webhookUrl) {
			await enqueue(before.id, b.data.status === 'paused' ? 'integration.paused' : 'integration.resumed', {})
		}
		announce({ integrationId: before.id, kind: 'state' })
		return { ok: true }
	})

	// Nouvelle clé : l'ancienne cesse de fonctionner immédiatement
	app.post('/api/admin/integrations/:id/rotate', async (req, reply) => {
		const p = idParam.safeParse(req.params)
		const it = p.success ? await findById(p.data.id) : null
		if (!it) return notFound(reply)
		const key = newApiKey()
		const secret = newWebhookSecret()
		await pool.query(
			'UPDATE integrations SET key_hash = $2, key_hint = $3, webhook_secret = $4, webhook_ok_at = NULL, webhook_error = NULL WHERE id = $1',
			[it.id, hashApiKey(key), keyHint(key), seal(secret)],
		)
		forgetCache()
		await logEvent(req, 'integration.rotate', { userId: it.ownerId, actorId: req.sdUser!.id, meta: { name: it.name } })
		announce({ integrationId: it.id, kind: 'state' })
		return { id: it.id, key, webhookSecret: secret }
	})

	// Les fichiers déjà reçus restent dans le compte ; seuls l'accès et l'historique sont supprimés
	app.delete('/api/admin/integrations/:id', async (req, reply) => {
		const p = idParam.safeParse(req.params)
		const it = p.success ? await findById(p.data.id) : null
		if (!it) return notFound(reply)
		await pool.query('DELETE FROM integrations WHERE id = $1', [it.id])
		forgetCache()
		await logEvent(req, 'integration.revoke', { userId: it.ownerId, actorId: req.sdUser!.id, meta: { name: it.name } })
		announce({ integrationId: it.id, kind: 'state' })
		return { ok: true }
	})

	app.post('/api/admin/integrations/:id/ping', async (req, reply) => {
		const p = idParam.safeParse(req.params)
		const it = p.success ? await findById(p.data.id) : null
		if (!it) return notFound(reply)
		if (!it.webhookUrl) return reply.code(409).send({ error: 'no_webhook', message: 'L’application ne s’est pas encore connectée : collez le code de connexion dans ses réglages.' })
		return { deliveryId: await enqueue(it.id, 'ping', { message: 'Test depuis la console S-Drive' }) }
	})

	app.get('/api/admin/integrations/:id/activity', async (req, reply) => {
		const p = idParam.safeParse(req.params)
		if (!p.success || !(await findById(p.data.id))) return notFound(reply)
		const [events, deliveries] = await Promise.all([
			pool.query('SELECT id, type, data, occurred_at, received_at FROM integration_events WHERE integration_id = $1 ORDER BY id DESC LIMIT 60', [p.data.id]),
			pool.query(
				`SELECT id, type, payload->'data' AS data, status, attempts, last_status, last_error, duration_ms, created_at, delivered_at, next_attempt_at
				   FROM webhook_deliveries WHERE integration_id = $1 ORDER BY created_at DESC LIMIT 60`, [p.data.id]),
		])
		return {
			events: events.rows.map((e) => ({ id: Number(e.id), type: e.type, data: e.data, occurredAt: e.occurred_at, receivedAt: e.received_at })),
			deliveries: deliveries.rows.map((d) => ({
				id: d.id, type: d.type, data: d.data, status: d.status, attempts: d.attempts, lastStatus: d.last_status, lastError: d.last_error,
				durationMs: d.duration_ms, createdAt: d.created_at, deliveredAt: d.delivered_at, nextAttemptAt: d.status === 'pending' ? d.next_attempt_at : null,
			})),
		}
	})

	// Relance immédiate des messages en échec ou en attente
	app.post('/api/admin/integrations/:id/retry', async (req, reply) => {
		const p = idParam.safeParse(req.params)
		if (!p.success || !(await findById(p.data.id))) return notFound(reply)
		const { rowCount } = await pool.query(
			`UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now()
			  WHERE integration_id = $1 AND (status = 'failed' OR (status = 'pending' AND last_error IS NOT NULL))`, [p.data.id])
		announce({ integrationId: p.data.id, kind: 'delivery' })
		kick()
		return { retried: rowCount ?? 0 }
	})

	// Temps réel : signale à la console qu'il y a du nouveau (Server-Sent Events)
	app.get('/api/admin/integrations/stream', async (req, reply) => {
		reply.hijack()
		const out = reply.raw
		out.writeHead(200, {
			'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive',
			'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff',
		})
		out.write('retry: 3000\n\n')
		streams.add(out)
		const off = onSignal((s) => out.write(`data: ${JSON.stringify(s)}\n\n`))
		// Signe de vie, et contrôle que la session est toujours ouverte et administratrice
		const beat = setInterval(() => {
			currentUser(req).then((u) => { if (u?.role === 'admin') out.write(': ok\n\n'); else out.end() }).catch(() => out.end())
		}, 25_000)
		out.on('close', () => { clearInterval(beat); off(); streams.delete(out) })
	})
}
