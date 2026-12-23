import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireUser } from '../security/guards.js'
import { listFolders } from '../storage/files.js'
import {
	createTag, deleteTag, filesWithTag, listFavorites, listTags, setFavorite, setItemTags, updateTag,
} from '../storage/organize.js'
import { sendError } from './files.js'

// Fichiers > Favoris, Étiquettes, Arborescence des dossiers
const id = z.string().uuid()
const bad = { error: 'validation', message: 'Requête invalide.' }

export async function organizeRoutes(app: FastifyInstance): Promise<void> {
	app.addHook('preHandler', requireUser)

	// --- Favoris ---
	app.get('/api/files/favorites', async (req) => ({ items: await listFavorites(req.sdUser!.id) }))

	app.put('/api/files/:id/favorite', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		const b = z.object({ favorite: z.boolean() }).safeParse(req.body)
		if (!p.success || !b.success) return reply.code(400).send(bad)
		try { await setFavorite(req.sdUser!.id, p.data.id, b.data.favorite); return { ok: true } } catch (e) { return sendError(reply, e) }
	})

	// --- Arborescence : sous-dossiers d'un dossier (chargés à l'ouverture d'une branche) ---
	app.get('/api/files/folders', async (req, reply) => {
		const q = z.object({ parent: z.union([z.literal('root'), id]).default('root') }).safeParse(req.query)
		if (!q.success) return reply.code(400).send(bad)
		try { return { items: await listFolders(req.sdUser!.id, q.data.parent === 'root' ? null : q.data.parent) } } catch (e) { return sendError(reply, e) }
	})

	// --- Étiquettes ---
	app.get('/api/tags', async (req) => ({ tags: await listTags(req.sdUser!.id) }))

	app.post('/api/tags', async (req, reply) => {
		const b = z.object({ name: z.string().max(200), color: z.string().max(20).optional() }).safeParse(req.body)
		if (!b.success) return reply.code(400).send(bad)
		try { return reply.code(201).send(await createTag(req.sdUser!.id, b.data.name, b.data.color)) } catch (e) { return sendError(reply, e) }
	})

	app.patch('/api/tags/:id', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		const b = z.object({ name: z.string().max(200), color: z.string().max(20).optional() }).safeParse(req.body)
		if (!p.success || !b.success) return reply.code(400).send(bad)
		try { return await updateTag(req.sdUser!.id, p.data.id, b.data.name, b.data.color) } catch (e) { return sendError(reply, e) }
	})

	app.delete('/api/tags/:id', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		if (!p.success) return reply.code(404).send({ error: 'not_found', message: 'Étiquette introuvable.' })
		try { await deleteTag(req.sdUser!.id, p.data.id); return { ok: true } } catch (e) { return sendError(reply, e) }
	})

	app.get('/api/tags/:id/files', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		if (!p.success) return reply.code(404).send({ error: 'not_found', message: 'Étiquette introuvable.' })
		try { return await filesWithTag(req.sdUser!.id, p.data.id) } catch (e) { return sendError(reply, e) }
	})

	app.put('/api/files/:id/tags', async (req, reply) => {
		const p = z.object({ id }).safeParse(req.params)
		const b = z.object({ tagIds: z.array(id).max(50) }).safeParse(req.body)
		if (!p.success || !b.success) return reply.code(400).send(bad)
		try { return { tags: await setItemTags(req.sdUser!.id, p.data.id, b.data.tagIds) } } catch (e) { return sendError(reply, e) }
	})
}
