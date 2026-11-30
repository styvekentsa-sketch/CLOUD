import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { Readable } from 'node:stream'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { pool } from '../db.js'
import { API_KEY_RE, hashApiKey } from '../integrations/crypto.js'
import { announce } from '../integrations/bus.js'
import { checkWebhookUrl } from '../integrations/net.js'
import { ensureFolder, findByKeyHash, forgetCache, resolveInside, rootFolderId, type KeyHolder, type Scope } from '../integrations/store.js'
import { enqueue } from '../integrations/webhooks.js'
import { logEvent } from '../security/events.js'
import { recordFailure, retryAfter } from '../security/throttle.js'
import { getSettings } from '../settings.js'
import { asIntegration } from '../storage/changes.js'
import { FileError, checkName, listFolder, openFile, trashItem, writeFile, type Item } from '../storage/files.js'
import { FileTooLargeError, QuotaExceededError, formatBytes, getUsage } from '../storage/quota.js'
import { disposition } from './files.js'

// =============================================================================
//  API publique v1 pour les applications reliées (Authorization: Bearer sdk_…).
//    GET    /api/v1/status                    état de la connexion, espace utilisé
//    POST   /api/v1/connect                   déclare l'adresse de webhook de l'application
//    DELETE /api/v1/connect                   la retire
//    POST   /api/v1/events                    événements métier (lot de 1 à 100, sans doublon)
//    GET    /api/v1/files?path=               contenu d'un dossier
//    PUT    /api/v1/files?path=a/b/c.pdf      enregistre un fichier (dossiers créés au besoin)
//    GET    /api/v1/files/content?path=       télécharge un fichier
//    DELETE /api/v1/files?path=               met à la corbeille
//  Tous les chemins sont relatifs au dossier de l'intégration : impossible d'en sortir.
//  Pas de cookie : non concernée par le CSRF (voir app.ts).
// =============================================================================

declare module 'fastify' {
	interface FastifyRequest { integration: KeyHolder | null }
}

// --- Débit : 600 appels par minute et par intégration --------------------------------------
const RATE_PER_MINUTE = 600
const hits = new Map<string, { start: number; n: number }>()
function overRate(id: string, now = Date.now()): number {
	const h = hits.get(id)
	if (!h || now - h.start >= 60_000) { hits.set(id, { start: now, n: 1 }); return 0 }
	return ++h.n > RATE_PER_MINUTE ? Math.ceil((h.start + 60_000 - now) / 1000) : 0
}

// --- Dernière activité : écrite en base au plus une fois toutes les 15 s -------------------
const seen = new Map<string, number>()
function touch(req: FastifyRequest, id: string): void {
	if (Date.now() - (seen.get(id) ?? 0) < 15_000) return
	seen.set(id, Date.now())
	pool.query('UPDATE integrations SET last_seen_at = now(), last_ip = $2 WHERE id = $1', [id, req.ip])
		.then(() => announce({ integrationId: id, kind: 'state' }))
		.catch((e) => req.log.error(e))
}

async function authenticate(req: FastifyRequest, reply: FastifyReply) {
	const key = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
	const it = API_KEY_RE.test(key) ? await findByKeyHash(hashApiKey(key)) : null
	if (!it) {
		// Seules les clés inconnues sont ralenties : une clé valide n'est jamais bloquée par les erreurs
		// d'un autre site partageant la même adresse IP (hébergement mutualisé)
		const wait = retryAfter(req.ip, 'api-v1')
		if (wait > 0) return reply.code(429).header('Retry-After', String(wait)).send({ error: 'throttled', message: 'Trop de tentatives.' })
		recordFailure(req.ip, 'api-v1')
		await logEvent(req, 'login.failure', { meta: { login: 'clé d’API', reason: 'unknown_user', via: 'api' } })
		return reply.code(401).header('WWW-Authenticate', 'Bearer').send({ error: 'invalid_key', message: 'Clé d’API inconnue ou révoquée.' })
	}
	if (!it.ownerActive) return reply.code(403).send({ error: 'account_disabled', message: 'Le compte S-Drive de cette connexion est désactivé.' })
	if (it.status !== 'active') return reply.code(403).send({ error: 'paused', message: 'Connexion mise en pause dans S-Drive.' })
	const s = await getSettings()
	if (s.maintenance.enabled && !it.ownerAdmin) {
		return reply.code(503).header('Retry-After', '120').send({ error: 'maintenance', message: 'S-Drive est en maintenance.' })
	}
	const limited = overRate(it.id)
	if (limited) return reply.code(429).header('Retry-After', String(limited)).send({ error: 'rate_limited', message: 'Trop d’appels : réessayez dans un instant.' })
	req.integration = it
	touch(req, it.id)
}

const need = (scope: Scope) => async (req: FastifyRequest, reply: FastifyReply) => {
	if (!req.integration!.scopes.includes(scope)) {
		return reply.code(403).send({ error: 'scope', message: `Cette connexion n’a pas la permission « ${scope} ».` })
	}
}

/** « Reçus/2026/11/x.pdf » -> segments vérifiés (ni « .. », ni caractère interdit). */
function segments(raw: unknown): string[] {
	const path = typeof raw === 'string' ? raw : ''
	if (path.length > 1000) throw new FileError(400, 'validation', 'Chemin trop long.')
	const parts = path.split('/').filter((s) => s !== '')
	if (parts.length > 20) throw new FileError(400, 'validation', 'Trop de sous-dossiers.')
	return parts.map(checkName)
}

function fail(reply: FastifyReply, e: unknown) {
	if (e instanceof FileError) return reply.code(e.statusCode).send({ error: e.code, message: e.message })
	if (e instanceof QuotaExceededError) return reply.code(507).send({ error: 'quota_exceeded', message: e.message })
	if (e instanceof FileTooLargeError) return reply.code(413).send({ error: 'too_large', message: e.message })
	throw e
}

const view = (i: Item) => ({ id: i.id, kind: i.kind, name: i.name, size: i.size, mime: i.mime, updatedAt: i.updatedAt })
const queryPath = (req: FastifyRequest) => segments((req.query as { path?: unknown }).path)
const missing = () => new FileError(404, 'not_found', 'Élément introuvable.')

const eventsBody = z.object({
	events: z.array(z.object({
		id: z.string().min(8).max(64).regex(/^[A-Za-z0-9_.-]+$/),
		type: z.string().min(1).max(80).regex(/^[a-z0-9_.-]+$/),
		occurredAt: z.iso.datetime({ offset: true }),
		data: z.record(z.string(), z.unknown()).default({}),
	})).min(1).max(100),
})

export async function apiV1Routes(app: FastifyInstance): Promise<void> {
	app.decorateRequest('integration', null)
	app.addHook('onRequest', authenticate)
	// Contenu d'un fichier : flux écrit au fil de l'eau, jamais chargé en mémoire
	app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload))

	app.get('/api/v1/status', async (req) => {
		const it = req.integration!
		return {
			name: it.name, scopes: it.scopes, folder: it.rootFolder, webhook: it.webhookUrl !== null,
			usage: await getUsage(it.ownerId), serverTime: new Date().toISOString(), apiVersion: 1,
		}
	})

	app.post('/api/v1/connect', async (req, reply) => {
		const b = z.object({ webhookUrl: z.string().max(500).nullable().default(null), site: z.string().max(200).default('') }).safeParse(req.body)
		if (!b.success) return reply.code(400).send({ error: 'validation', message: 'Requête invalide.' })
		const it = req.integration!
		let url: string | null = null
		if (b.data.webhookUrl) {
			const c = checkWebhookUrl(b.data.webhookUrl)
			if ('error' in c) return reply.code(400).send({ error: 'webhook_url', message: c.error })
			url = c.url
		}
		try { await rootFolderId(it) } catch (e) { return fail(reply, e) }
		await pool.query(
			'UPDATE integrations SET webhook_url = $2, webhook_error = NULL, webhook_ok_at = NULL, site = $3, connected_at = now() WHERE id = $1',
			[it.id, url, b.data.site],
		)
		forgetCache()
		await logEvent(req, 'integration.connect', { meta: { name: it.name, webhookUrl: url, site: b.data.site } })
		announce({ integrationId: it.id, kind: 'state' })
		if (url) await enqueue(it.id, 'ping', { message: 'Connexion établie' })
		return { ok: true, name: it.name, scopes: it.scopes, folder: it.rootFolder, usage: await getUsage(it.ownerId) }
	})

	app.delete('/api/v1/connect', async (req) => {
		const it = req.integration!
		await pool.query('UPDATE integrations SET webhook_url = NULL, webhook_error = NULL, connected_at = NULL WHERE id = $1', [it.id])
		forgetCache()
		await logEvent(req, 'integration.disconnect', { meta: { name: it.name } })
		announce({ integrationId: it.id, kind: 'state' })
		return { ok: true }
	})

	app.post('/api/v1/events', { preHandler: need('events:write'), bodyLimit: 512 * 1024 }, async (req, reply) => {
		const b = eventsBody.safeParse(req.body)
		if (!b.success) return reply.code(400).send({ error: 'validation', message: `Événement invalide : ${b.error.issues[0]?.path.join('.')}` })
		const it = req.integration!
		const { rowCount } = await pool.query(
			`INSERT INTO integration_events (integration_id, event_id, type, data, occurred_at)
			 SELECT $1, x.id, x.type, x.data, x."occurredAt"
			   FROM jsonb_to_recordset($2::jsonb) AS x(id text, type text, data jsonb, "occurredAt" timestamptz)
			 ON CONFLICT (integration_id, event_id) DO NOTHING`,
			[it.id, JSON.stringify(b.data.events)],
		)
		const accepted = rowCount ?? 0
		if (accepted) announce({ integrationId: it.id, kind: 'event' })
		return reply.code(202).send({ accepted, duplicates: b.data.events.length - accepted })
	})

	app.get('/api/v1/files', { preHandler: need('files:read') }, async (req, reply) => {
		const it = req.integration!
		try {
			const item = await resolveInside(it, await rootFolderId(it), queryPath(req))
			if (!item) throw missing()
			const r = await listFolder(it.ownerId, item.id)
			return { items: r.items.map(view) }
		} catch (e) { return fail(reply, e) }
	})

	app.put('/api/v1/files', { preHandler: need('files:write'), bodyLimit: Number.MAX_SAFE_INTEGER }, async (req, reply) => {
		const it = req.integration!
		const size = Number(req.headers['content-length'])
		if (req.headers['content-type'] !== 'application/octet-stream') return reply.code(415).send({ error: 'octet_stream_required', message: 'Content-Type: application/octet-stream attendu.' })
		if (req.headers['content-length'] === undefined || !Number.isSafeInteger(size) || size < 0) return reply.code(411).send({ error: 'length_required', message: 'Taille du fichier manquante.' })
		const sha = String(req.headers['x-content-sha256'] ?? '').toLowerCase()
		if (!/^[0-9a-f]{64}$/.test(sha)) return reply.code(400).send({ error: 'sha256_required', message: 'En-tête X-Content-SHA256 manquant ou invalide.' })
		try {
			const path = queryPath(req)
			const name = path.pop()
			if (!name) throw new FileError(400, 'validation', 'Chemin du fichier manquant.')
			const r = await asIntegration(it.id, async () => {
				let parent = await rootFolderId(it)
				for (const s of path) parent = await ensureFolder(it.ownerId, parent, s)
				return writeFile(it.ownerId, parent, name, req.body as Readable, size, 'replace', sha)
			})
			// Trace dans le fil de la console (une trace manquante n'invalide pas l'envoi)
			await pool.query(
				'INSERT INTO integration_events (integration_id, event_id, type, data, occurred_at) VALUES ($1, $2, $3, $4, now())',
				[it.id, randomUUID(), r.replaced ? 'document.updated' : 'document.received', JSON.stringify({
					title: `${r.replaced ? 'Fichier mis à jour' : 'Fichier déposé'} · ${name}`,
					details: { dossier: path.join('/') || '/', taille: formatBytes(size) },
				})],
			).catch((e) => req.log.error(e))
			announce({ integrationId: it.id, kind: 'event' })
			return reply.code(r.replaced ? 200 : 201).send({ ...view(r.item), sha256: sha })
		} catch (e) { return fail(reply, e) }
	})

	app.get('/api/v1/files/content', { preHandler: need('files:read') }, async (req, reply) => {
		const it = req.integration!
		try {
			const item = await resolveInside(it, await rootFolderId(it), queryPath(req))
			if (!item) throw missing()
			const f = await openFile(it.ownerId, item.id)
			return reply
				.header('Content-Type', 'application/octet-stream')
				.header('Content-Disposition', disposition('attachment', f.item.name))
				.header('Content-Length', f.item.size)
				.send(createReadStream(f.path))
		} catch (e) { return fail(reply, e) }
	})

	app.delete('/api/v1/files', { preHandler: need('files:delete') }, async (req, reply) => {
		const it = req.integration!
		try {
			const path = queryPath(req)
			if (!path.length) throw new FileError(400, 'validation', 'Le dossier de la connexion ne peut pas être supprimé par l’API.')
			const item = await resolveInside(it, await rootFolderId(it), path)
			if (!item) throw missing()
			await asIntegration(it.id, () => trashItem(it.ownerId, item.id))
			return { ok: true }
		} catch (e) { return fail(reply, e) }
	})
}
