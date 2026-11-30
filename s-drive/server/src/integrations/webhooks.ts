import { randomUUID } from 'node:crypto'
import { pool } from '../db.js'
import { addChangeListener, type FileChange } from '../storage/changes.js'
import { announce } from './bus.js'
import { sign, unseal } from './crypto.js'
import { postJson } from './net.js'
import { listeningTo, type Integration } from './store.js'

// =============================================================================
//  Webhooks sortants (S-Drive -> application reliée).
//  Chaque message est d'abord enregistré (table webhook_deliveries), puis envoyé aussitôt.
//  Si le destinataire est indisponible, il est réessayé de plus en plus espacé pendant
//  environ 3 jours ; rien n'est perdu au redémarrage du serveur. Livraison « au moins une
//  fois » : le destinataire écarte les doublons grâce à l'identifiant X-SDrive-Delivery.
// =============================================================================

/** Attente avant chaque nouvel essai (secondes). */
export const RETRY_DELAYS = [10, 30, 120, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600, 24 * 3600]
const LEASE_SECONDS = 60
const CONCURRENCY = 4

export async function enqueue(integrationId: string, type: string, data: Record<string, unknown>): Promise<string> {
	const id = randomUUID()
	const payload = { id, type, createdAt: new Date().toISOString(), integrationId, data }
	await pool.query(
		'INSERT INTO webhook_deliveries (id, integration_id, type, payload) VALUES ($1, $2, $3, $4)',
		[id, integrationId, type, JSON.stringify(payload)],
	)
	announce({ integrationId, kind: 'delivery' })
	kick()
	return id
}

type Job = {
	id: string; integration_id: string; type: string; payload: unknown; attempts: number
	webhook_url: string; webhook_secret: string
}

/** Réserve un message à envoyer (plusieurs boucles ou serveurs possibles sans doublon). */
async function claim(): Promise<Job | null> {
	const { rows } = await pool.query<Job>(
		`UPDATE webhook_deliveries d
		    SET attempts = d.attempts + 1, next_attempt_at = now() + make_interval(secs => $1)
		   FROM integrations i
		  WHERE i.id = d.integration_id AND i.webhook_url IS NOT NULL AND d.id = (
		        SELECT d2.id FROM webhook_deliveries d2 JOIN integrations i2 ON i2.id = d2.integration_id
		         WHERE d2.status = 'pending' AND d2.next_attempt_at <= now() AND i2.webhook_url IS NOT NULL
		           AND (i2.status = 'active' OR d2.type = 'ping' OR d2.type LIKE 'integration.%')
		         ORDER BY d2.next_attempt_at, d2.created_at LIMIT 1 FOR UPDATE OF d2 SKIP LOCKED)
		 RETURNING d.id, d.integration_id, d.type, d.payload, d.attempts, i.webhook_url, i.webhook_secret`,
		[LEASE_SECONDS],
	)
	return rows[0] ?? null
}

async function deliver(job: Job): Promise<void> {
	let status = 0
	let error = ''
	const started = Date.now()
	try {
		const body = JSON.stringify(job.payload)
		const r = await postJson(job.webhook_url, body, {
			'User-Agent': 'S-Drive-Webhooks/1.0',
			'X-SDrive-Event': job.type,
			'X-SDrive-Delivery': job.id,
			'X-SDrive-Signature': sign(unseal(job.webhook_secret), body),
		})
		status = r.status
		if (status < 200 || status >= 300) error = `réponse HTTP ${status}`
	} catch (e) {
		error = ((e as Error).message || (e as NodeJS.ErrnoException).code || 'erreur réseau').slice(0, 300)
	}
	const ms = Date.now() - started
	if (!error) {
		await pool.query(
			`UPDATE webhook_deliveries SET status = 'delivered', delivered_at = now(), last_status = $2, last_error = NULL, duration_ms = $3
			  WHERE id = $1`,
			[job.id, status, ms],
		)
		await pool.query('UPDATE integrations SET webhook_ok_at = now(), webhook_error = NULL WHERE id = $1', [job.integration_id])
	} else {
		const delay = RETRY_DELAYS[job.attempts - 1]
		await pool.query(
			`UPDATE webhook_deliveries SET status = $2, last_status = $3, last_error = $4, duration_ms = $5,
			        next_attempt_at = now() + make_interval(secs => $6)
			  WHERE id = $1`,
			[job.id, delay === undefined ? 'failed' : 'pending', status || null, error, ms, delay ?? 0],
		)
		await pool.query('UPDATE integrations SET webhook_error = $2 WHERE id = $1', [job.integration_id, error])
	}
	announce({ integrationId: job.integration_id, kind: 'delivery' })
}

let running = 0
let stopped = false

async function loop(): Promise<void> {
	try {
		for (let job = await claim(); job && !stopped; job = await claim()) await deliver(job)
	} catch (e) {
		console.error('[webhooks]', (e as Error).message)
	} finally {
		running--
	}
}

/** Envoi immédiat de ce qui attend (au plus CONCURRENCY envois simultanés). */
export function kick(): void {
	if (stopped || running >= CONCURRENCY) return
	running++
	void loop()
}

export function startWebhooks(): void {
	addChangeListener({
		wants: async (ownerId) => (await listeningTo(ownerId)).length > 0,
		handle: async (c) => {
			for (const it of await listeningTo(c.ownerId)) await notify(it, c)
		},
	})
	setInterval(kick, 5_000).unref()
	kick()
}
export const stopWebhooks = (): void => { stopped = true }

/** Chemin relatif au dossier de l'intégration, ou null s'il est ailleurs. */
export function relativePath(rootId: string | null, path: { id: string; name: string }[] | undefined): string | null {
	if (!rootId || !path) return null
	const i = path.findIndex((p) => p.id === rootId)
	return i < 0 ? null : path.slice(i + 1).map((p) => p.name).join('/')
}

async function notify(it: Integration, c: FileChange): Promise<void> {
	if (c.origin === it.id) return // l'application connaît déjà ses propres actions
	const path = relativePath(it.rootId, c.path)
	const previousPath = relativePath(it.rootId, c.previousPath)
	if (path === null && previousPath === null) return // hors de son dossier : ne la regarde pas
	await enqueue(it.id, c.type, {
		item: { ...c.item, path },
		...(c.previousPath ? { previousPath } : {}),
	})
}

/** Ménage : 30 jours d'envois, 90 jours d'événements (les messages en attente sont gardés). */
export async function purgeIntegrationHistory(): Promise<void> {
	await pool.query(`DELETE FROM webhook_deliveries WHERE status <> 'pending' AND created_at < now() - interval '30 days'`)
	await pool.query(`DELETE FROM integration_events WHERE received_at < now() - interval '90 days'`)
}
