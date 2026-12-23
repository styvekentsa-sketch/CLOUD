import { createReadStream } from 'node:fs'
import type { Readable } from 'node:stream'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireUser } from '../security/guards.js'
import {
	FileError, createFolder, deleteForever, emptyTrash, listFolder, listTrash, openFile, recentFiles,
	restoreItem, search, trashItem, updateItem, writeFile,
} from '../storage/files.js'
import { FileTooLargeError, QuotaExceededError, getUsage } from '../storage/quota.js'
import { decorate } from '../storage/organize.js'

const id = z.string().uuid()
const folderParam = z.union([z.literal('root'), id]).default('root').transform((v) => (v === 'root' ? null : v))

/** En-tête Content-Disposition sûr pour tous les navigateurs (RFC 6266 / 5987). */
export function disposition(kind: 'attachment' | 'inline', name: string): string {
	const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
	return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

// Types affichables dans le navigateur sans risque (jamais de HTML ni de SVG en ligne :
// ils pourraient exécuter du code sous l'adresse de S-Drive).
const INLINE_SAFE = /^(image\/(jpeg|png|gif|webp|avif|bmp)|video\/[a-z0-9.-]+|audio\/[a-z0-9.-]+|application\/pdf|text\/plain)$/
// Types que les navigateurs refusent d'office alors qu'ils savent souvent lire le contenu
const PLAY_AS: Record<string, string> = { 'video/quicktime': 'video/mp4', 'video/x-matroska': 'video/webm' }

export function sendError(reply: FastifyReply, e: unknown) {
	if (e instanceof FileError) return reply.code(e.statusCode).send({ error: e.code, message: e.message, fields: e.fields })
	if (e instanceof QuotaExceededError || e instanceof FileTooLargeError) {
		return reply.code(413).send({ error: e instanceof QuotaExceededError ? 'quota_exceeded' : 'too_large', message: e.message })
	}
	throw e
}

/** Envoie le contenu d'un fichier (aperçu ou téléchargement), avec reprise / lecture vidéo (Range). */
export function sendContent(req: FastifyRequest, reply: FastifyReply, f: { item: { name: string; mime: string | null; size: number; updatedAt: string }; path: string }, inlineWanted: boolean) {
	const mime = f.item.mime ?? 'application/octet-stream'
	const inline = inlineWanted && INLINE_SAFE.test(mime)
	const total = f.item.size
	reply.header('Content-Type', inline ? PLAY_AS[mime] ?? mime : 'application/octet-stream')
	reply.header('Content-Disposition', disposition(inline ? 'inline' : 'attachment', f.item.name))
	reply.header('Accept-Ranges', 'bytes')
	reply.header('Last-Modified', new Date(f.item.updatedAt).toUTCString())

	const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''))
	if (range && total > 0) {
		let start = range[1] === '' ? total - Number(range[2]) : Number(range[1])
		let end = range[1] === '' || range[2] === '' ? total - 1 : Number(range[2])
		start = Math.max(0, start)
		end = Math.min(end, total - 1)
		if (start > end) {
			reply.header('Content-Range', `bytes */${total}`)
			return reply.code(416).send()
		}
		reply.code(206)
		reply.header('Content-Range', `bytes ${start}-${end}/${total}`)
		reply.header('Content-Length', end - start + 1)
		return reply.send(createReadStream(f.path, { start, end }))
	}
	reply.header('Content-Length', total)
	return reply.send(createReadStream(f.path))
}

export async function filesRoutes(app: FastifyInstance): Promise<void> {
	app.addHook('preHandler', requireUser)

	// Le contenu d'un envoi arrive en flux brut : il est écrit sur le disque au fil de l'eau,
	// sans jamais être chargé en mémoire (fichiers de plusieurs Go possibles).
	app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload))

	app.get('/api/files', async (req, reply) => {
		const q = z.object({ folder: folderParam }).safeParse(req.query)
		if (!q.success) return reply.code(400).send({ error: 'validation', message: 'Dossier invalide.' })
		try {
			const l = await listFolder(req.sdUser!.id, q.data.folder)
			return { ...l, items: await decorate(req.sdUser!.id, l.items) }
		} catch (e) { return sendError(reply, e) }
	})

	app.get('/api/files/recent', async (req) => ({ items: await decorate(req.sdUser!.id, await recentFiles(req.sdUser!.id)) }))

	app.get('/api/files/search', async (req, reply) => {
		const q = z.object({ q: z.string().trim().min(1).max(100) }).safeParse(req.query)
		if (!q.success) return reply.code(400).send({ error: 'validation', message: 'Recherche invalide.' })
		return { items: await decorate(req.sdUser!.id, await search(req.sdUser!.id, q.data.q)) }
	})

	app.get('/api/files/trash', async (req) => ({ items: await listTrash(req.sdUser!.id) }))

	app.post('/api/files/folder', async (req, reply) => {
		const b = z.object({ parentId: id.nullable().default(null), name: z.string().max(400) }).safeParse(req.body)
		if (!b.success) return reply.code(400).send({ error: 'validation', message: 'Requête invalide.' })
		try { return reply.code(201).send(await createFolder(req.sdUser!.id, b.data.parentId, b.data.name)) } catch (e) { return sendError(reply, e) }
	})

	// PUT /api/files/upload?folder=<id|root>&name=<nom>   corps : contenu brut du fichier
	app.put('/api/files/upload', { bodyLimit: Number.MAX_SAFE_INTEGER }, async (req, reply) => {
		const q = z.object({ folder: folderParam, name: z.string().min(1).max(400), conflict: z.enum(['rename', 'replace']).default('rename') })
			.safeParse(req.query)
		if (!q.success) return reply.code(400).send({ error: 'validation', message: 'Paramètres d’envoi invalides.' })
		const size = Number(req.headers['content-length'])
		if (!Number.isSafeInteger(size) || size < 0) {
			return reply.code(411).send({ error: 'length_required', message: 'Taille du fichier manquante.' })
		}
		try {
			const r = await writeFile(req.sdUser!.id, q.data.folder, q.data.name, req.body as Readable, size, q.data.conflict)
			return reply.code(r.replaced ? 200 : 201).send({ ...r.item, usage: await getUsage(req.sdUser!.id) })
		} catch (e) {
			return sendError(reply, e)
		}
	})

	// Téléchargement (?inline=1 pour l'aperçu dans le navigateur) avec reprise / lecture vidéo (Range)
	app.get('/api/files/:id/content', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		if (!p.success) return reply.code(404).send({ error: 'not_found', message: 'Élément introuvable.' })
		const inlineWanted = (req.query as { inline?: string }).inline === '1'
		let f: Awaited<ReturnType<typeof openFile>>
		try { f = await openFile(req.sdUser!.id, p.data.id) } catch (e) { return sendError(reply, e) }
		return sendContent(req, reply, f, inlineWanted)
	})

	app.patch('/api/files/:id', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		const b = z.object({ name: z.string().max(400).optional(), parentId: id.nullable().optional() }).safeParse(req.body)
		if (!p.success || !b.success) return reply.code(400).send({ error: 'validation', message: 'Requête invalide.' })
		try { return await updateItem(req.sdUser!.id, p.data.id, b.data) } catch (e) { return sendError(reply, e) }
	})

	// Mettre à la corbeille
	app.delete('/api/files/:id', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		if (!p.success) return reply.code(404).send({ error: 'not_found', message: 'Élément introuvable.' })
		try { await trashItem(req.sdUser!.id, p.data.id); return { ok: true } } catch (e) { return sendError(reply, e) }
	})

	app.post('/api/files/:id/restore', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		if (!p.success) return reply.code(404).send({ error: 'not_found', message: 'Élément introuvable.' })
		try { return await restoreItem(req.sdUser!.id, p.data.id) } catch (e) { return sendError(reply, e) }
	})

	app.delete('/api/files/:id/forever', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		if (!p.success) return reply.code(404).send({ error: 'not_found', message: 'Élément introuvable.' })
		try { return await deleteForever(req.sdUser!.id, p.data.id) } catch (e) { return sendError(reply, e) }
	})

	app.delete('/api/files/trash', async (req) => emptyTrash(req.sdUser!.id))
}
