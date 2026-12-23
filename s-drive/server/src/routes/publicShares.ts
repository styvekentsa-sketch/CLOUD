import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getSettings } from '../settings.js'
import { burnPasswordCheck } from '../security/password.js'
import { recordFailure, recordSuccess, retryAfter } from '../security/throttle.js'
import { FileError, breadcrumb, getItem, isWithin, listFolder, openFile, type Item } from '../storage/files.js'
import { countAccess, findShare, hasAccess, shareStatus, unlockShare, type ShareRow } from '../sharing/shares.js'
import { sendContent } from './files.js'

// =============================================================================
//  Liens publics ouverts par un visiteur (sans compte) : page /s/<jeton>.
//  Un dossier partagé se parcourt, mais jamais au-dessus de lui-même.
//  Lien protégé : le mot de passe donne un jeton d'accès temporaire (« k »).
// =============================================================================

const MESSAGES = {
	not_found: 'Ce lien de partage n’existe pas ou a été supprimé.',
	revoked: 'Ce lien de partage a été désactivé par son propriétaire.',
	expired: 'Ce lien de partage a expiré.',
	gone: 'L’élément partagé n’est plus disponible.',
} as const

const publicItem = (i: Item) => ({ id: i.id, kind: i.kind, name: i.name, size: i.size, mime: i.mime, updatedAt: i.updatedAt })

/** Lien utilisable, ou réponse d'erreur déjà envoyée (null). */
async function usable(req: FastifyRequest, reply: FastifyReply): Promise<{ s: ShareRow; root: Item } | null> {
	const settings = await getSettings()
	if (settings.maintenance.enabled) {
		reply.code(503).send({ error: 'maintenance', message: settings.maintenance.message || 'S-Drive est en cours de maintenance.' })
		return null
	}
	const token = (req.params as { token: string }).token
	const s = await findShare(token)
	if (!s) { reply.code(404).send({ error: 'not_found', message: MESSAGES.not_found }); return null }
	const status = shareStatus({ revokedAt: s.revoked_at, expiresAt: s.expires_at })
	if (status !== 'active') { reply.code(410).send({ error: status, message: MESSAGES[status] }); return null }
	if (!s.item_id) { reply.code(410).send({ error: 'gone', message: MESSAGES.gone }); return null }
	let root: Item
	try { root = await getItem(s.owner_id, s.item_id) } catch {
		reply.code(410).send({ error: 'gone', message: MESSAGES.gone })
		return null
	}
	reply.header('X-Robots-Tag', 'noindex, nofollow')
	reply.header('Referrer-Policy', 'no-referrer')
	return { s, root }
}

export async function publicShareRoutes(app: FastifyInstance): Promise<void> {
	// Informations du lien (et contenu du dossier ouvert pour un dossier partagé)
	app.get('/api/public/shares/:token', async (req, reply) => {
		const u = await usable(req, reply)
		if (!u) return
		const { s, root } = u
		const q = z.object({ dir: z.string().uuid().optional(), k: z.string().max(100).optional() }).safeParse(req.query)
		if (!q.success) return reply.code(400).send({ error: 'validation', message: 'Requête invalide.' })
		const info = { name: root.name, type: root.kind, owner: s.owner_name, expiresAt: s.expires_at, protected: !!s.password_hash }
		if (!hasAccess(s, q.data.k)) return reply.code(401).send({ error: 'password_required', message: 'Ce lien est protégé par un mot de passe.', share: info })
		if (!q.data.dir) await countAccess(s.id, 'view')
		if (root.kind === 'file') return { share: info, item: publicItem(root) }
		const dir = q.data.dir ?? root.id
		if (!(await isWithin(s.owner_id, root.id, dir))) return reply.code(404).send({ error: 'not_found', message: 'Dossier introuvable.' })
		try {
			const l = await listFolder(s.owner_id, dir)
			const full = await breadcrumb(s.owner_id, dir)
			const path = full.slice(full.findIndex((p) => p.id === root.id))
			return { share: info, item: publicItem(root), path, items: l.items.map(publicItem) }
		} catch (e) {
			if (e instanceof FileError) return reply.code(e.statusCode).send({ error: e.code, message: e.message })
			throw e
		}
	})

	app.post('/api/public/shares/:token/unlock', async (req, reply) => {
		const u = await usable(req, reply)
		if (!u) return
		const b = z.object({ password: z.string().max(200) }).safeParse(req.body)
		if (!b.success) return reply.code(400).send({ error: 'validation', message: 'Requête invalide.' })
		const key = `share:${u.s.id}`
		const wait = retryAfter(req.ip, key)
		if (wait > 0) {
			reply.header('Retry-After', String(wait))
			return reply.code(429).send({ error: 'throttled', message: `Trop d’essais. Réessayez dans ${wait} s.`, retryAfter: wait })
		}
		if (!u.s.password_hash) { await burnPasswordCheck(b.data.password); return { access: '' } }
		const access = await unlockShare(u.s, b.data.password)
		if (!access) {
			recordFailure(req.ip, key)
			return reply.code(403).send({ error: 'wrong_password', message: 'Mot de passe incorrect.', fields: { password: 'Mot de passe incorrect.' } })
		}
		recordSuccess(req.ip, key)
		return { access }
	})

	// Contenu d'un fichier partagé (ou d'un fichier d'un dossier partagé)
	app.get('/api/public/shares/:token/content', async (req, reply) => {
		const u = await usable(req, reply)
		if (!u) return
		const q = z.object({ item: z.string().uuid().optional(), k: z.string().max(100).optional(), inline: z.literal('1').optional() }).safeParse(req.query)
		if (!q.success) return reply.code(400).send({ error: 'validation', message: 'Requête invalide.' })
		if (!hasAccess(u.s, q.data.k)) return reply.code(401).send({ error: 'password_required', message: 'Ce lien est protégé par un mot de passe.' })
		const target = q.data.item ?? u.root.id
		if (!(await isWithin(u.s.owner_id, u.root.id, target))) return reply.code(404).send({ error: 'not_found', message: 'Fichier introuvable.' })
		let f: Awaited<ReturnType<typeof openFile>>
		try { f = await openFile(u.s.owner_id, target) } catch (e) {
			if (e instanceof FileError) return reply.code(e.statusCode).send({ error: e.code, message: e.message })
			throw e
		}
		// Un téléchargement compte une fois (pas chaque morceau d'une vidéo lue en continu)
		const range = String(req.headers.range ?? '')
		if (!q.data.inline && (!range || /^bytes=0-/.test(range))) await countAccess(u.s.id, 'download')
		return sendContent(req, reply, f, !!q.data.inline)
	})
}
