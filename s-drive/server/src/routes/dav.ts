import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { pool } from '../db.js'
import { authenticateBasic, type ClientUser } from '../security/basic.js'
import {
	FileError, copyItem, createFolder, listFolder, openFile, resolvePath, trashItem, updateItem, writeFile, type Item,
} from '../storage/files.js'
import { FileTooLargeError, QuotaExceededError, diskUsage, getUsage } from '../storage/quota.js'
import { disposition } from './files.js'

// =============================================================================
//  WebDAV (RFC 4918, classes 1 et 2) sur /dav/ : S-Drive comme lecteur réseau dans
//  l'Explorateur Windows, le Finder, Linux (GNOME/KDE, davfs2), Office, les applis
//  mobiles, rclone, Cyberduck, WinSCP et les logiciels de sauvegarde.
//  Tout passe par le service « fichiers » : mêmes quotas, mêmes règles de noms,
//  et une suppression depuis un client va dans la corbeille S-Drive.
// =============================================================================

const BASE = '/dav'
const REALM = 'S-Drive'

declare module 'fastify' {
	interface FastifyRequest { davUser: ClientUser | null }
}

// --- Chemins ---------------------------------------------------------------------------
/** « /dav/Mes%20docs/a.txt » -> ['Mes docs', 'a.txt'] ; null si hors de /dav. */
function segmentsOf(urlPath: string): string[] | null {
	const p = urlPath.split('?')[0]
	if (p !== BASE && !p.startsWith(`${BASE}/`)) return null
	try {
		return p.slice(BASE.length).split('/').filter(Boolean).map((s) => decodeURIComponent(s).normalize('NFC'))
	} catch {
		return null
	}
}
const hrefOf = (segments: string[], folder: boolean) =>
	`${BASE}/${segments.map((s) => encodeURIComponent(s)).join('/')}${folder && segments.length ? '/' : ''}`

/** Destination des MOVE/COPY : URL complète ou chemin. */
function destinationOf(req: FastifyRequest): string[] | null {
	const d = req.headers.destination
	if (typeof d !== 'string') return null
	try {
		return segmentsOf(d.startsWith('/') ? d : new URL(d).pathname)
	} catch {
		return null
	}
}

type Target = { kind: 'root' } | { kind: 'item'; item: Item } | { kind: 'missing'; parent: Item | 'root' | null; name: string }

async function locate(ownerId: string, segments: string[]): Promise<Target> {
	if (!segments.length) return { kind: 'root' }
	const item = await resolvePath(ownerId, segments)
	if (item) return { kind: 'item', item }
	const parentSegs = segments.slice(0, -1)
	const parent = parentSegs.length ? await resolvePath(ownerId, parentSegs) : 'root'
	return { kind: 'missing', parent: parent === 'root' || parent?.kind === 'folder' ? parent : null, name: segments[segments.length - 1] }
}
const parentIdOf = (p: Item | 'root') => (p === 'root' ? null : p.id)

// --- XML --------------------------------------------------------------------------------
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const etag = (i: Item) => `"${i.id.slice(0, 8)}-${new Date(i.updatedAt).getTime().toString(36)}-${i.size.toString(36)}"`

function propXml(href: string, p: { name: string; folder: boolean; size: number; mime: string | null; created: string; modified: string; etag?: string; quota?: { used: number; available: number | null } }): string {
	const props = [
		`<d:displayname>${esc(p.name)}</d:displayname>`,
		p.folder ? '<d:resourcetype><d:collection/></d:resourcetype>' : '<d:resourcetype/>',
		`<d:creationdate>${new Date(p.created).toISOString()}</d:creationdate>`,
		`<d:getlastmodified>${new Date(p.modified).toUTCString()}</d:getlastmodified>`,
		'<d:supportedlock><d:lockentry><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockentry></d:supportedlock>',
		'<d:lockdiscovery/>',
	]
	if (!p.folder) {
		props.push(`<d:getcontentlength>${p.size}</d:getcontentlength>`, `<d:getcontenttype>${esc(p.mime ?? 'application/octet-stream')}</d:getcontenttype>`)
	}
	if (p.etag) props.push(`<d:getetag>${p.etag}</d:getetag>`)
	if (p.quota) {
		props.push(`<d:quota-used-bytes>${p.quota.used}</d:quota-used-bytes>`)
		// Sans quota : on annonce l'espace libre du disque (l'Explorateur affiche la capacité)
		if (p.quota.available !== null) props.push(`<d:quota-available-bytes>${p.quota.available}</d:quota-available-bytes>`)
	}
	return `<d:response><d:href>${esc(href)}</d:href><d:propstat><d:prop>${props.join('')}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
}

const multistatus = (body: string) => `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`

// --- Verrous (Office, Finder) -------------------------------------------------------
// Verrous « consultatifs » en mémoire : les clients exigent de pouvoir verrouiller pour
// écrire ; S-Drive accepte et renvoie un jeton (chaque utilisateur n'écrit que chez lui).
const locks = new Map<string, { token: string; until: number }>()

async function readBody(req: FastifyRequest, max = 256 * 1024): Promise<string> {
	const stream = req.body as Readable | undefined
	if (!stream || typeof stream.on !== 'function') return ''
	const chunks: Buffer[] = []
	let size = 0
	for await (const c of stream) {
		size += (c as Buffer).length
		if (size > max) throw new FileError(413, 'too_large', 'Requête trop volumineuse.')
		chunks.push(c as Buffer)
	}
	return Buffer.concat(chunks).toString('utf8')
}

function davError(reply: FastifyReply, e: unknown) {
	if (e instanceof FileError) {
		const status = e.code === 'name_taken' ? 409 : e.code === 'validation' ? 400 : e.statusCode
		return reply.code(status).type('text/plain; charset=utf-8').send(e.message)
	}
	if (e instanceof QuotaExceededError || e instanceof FileTooLargeError) {
		// 507 Insufficient Storage : les clients affichent « espace insuffisant »
		return reply.code(e instanceof QuotaExceededError ? 507 : 413).type('text/plain; charset=utf-8').send(e.message)
	}
	throw e
}

export async function davRoutes(app: FastifyInstance): Promise<void> {
	app.decorateRequest('davUser', null)
	// Corps bruts (fichiers, XML) : jamais analysés par Fastify
	app.removeAllContentTypeParsers()
	app.addContentTypeParser('*', (_req, payload, done) => done(null, payload))

	app.addHook('onRequest', async (req, reply) => {
		reply.header('DAV', '1, 2')
		reply.header('MS-Author-Via', 'DAV')
		// OPTIONS sans identifiants : certains clients (Windows) sondent avant de s'authentifier
		if (req.method === 'OPTIONS') return
		// Adresse ouverte dans un navigateur (pas un client WebDAV) : page d'aide « Clients & appareils »
		if (req.method === 'GET' && !req.headers.authorization && String(req.headers.accept ?? '').includes('text/html')) {
			return reply.redirect('/appareils', 302)
		}
		const r = await authenticateBasic(req)
		if (!r.ok) {
			if (r.status === 401) reply.header('WWW-Authenticate', `Basic realm="${REALM}", charset="UTF-8"`)
			if (r.retryAfter) reply.header('Retry-After', String(r.retryAfter))
			return reply.code(r.status).type('text/plain; charset=utf-8').send(r.message)
		}
		req.davUser = r.user
	})

	const handler = async (req: FastifyRequest, reply: FastifyReply) => {
		const segments = segmentsOf(req.url)
		if (segments === null) return reply.code(404).send()
		const owner = req.davUser?.id ?? ''
		try {
			switch (req.method) {
				case 'OPTIONS':
					reply.header('Allow', 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK')
					return reply.code(200).send()
				case 'PROPFIND': return await propfind(req, reply, owner, segments)
				case 'GET':
				case 'HEAD': return await get(req, reply, owner, segments)
				case 'PUT': return await put(req, reply, owner, segments)
				case 'MKCOL': return await mkcol(req, reply, owner, segments)
				case 'DELETE': return await del(req, reply, owner, segments)
				case 'MOVE':
				case 'COPY': return await moveOrCopy(req, reply, owner, segments, req.method === 'COPY')
				case 'PROPPATCH': return await proppatch(req, reply, segments)
				case 'LOCK': return await lock(req, reply, segments)
				case 'UNLOCK':
					locks.delete(segments.join('/').toLowerCase())
					return reply.code(204).send()
				default: return reply.code(405).send()
			}
		} catch (e) {
			return davError(reply, e)
		}
	}

	const methods = ['OPTIONS', 'GET', 'HEAD', 'PUT', 'DELETE', 'PROPFIND', 'PROPPATCH', 'MKCOL', 'COPY', 'MOVE', 'LOCK', 'UNLOCK'] as const
	app.route({ method: [...methods], url: BASE, bodyLimit: Number.MAX_SAFE_INTEGER, exposeHeadRoute: false, handler })
	app.route({ method: [...methods], url: `${BASE}/*`, bodyLimit: Number.MAX_SAFE_INTEGER, exposeHeadRoute: false, handler })
}

// --- Méthodes ---------------------------------------------------------------------------
async function propfind(req: FastifyRequest, reply: FastifyReply, owner: string, segments: string[]) {
	await readBody(req) // le corps (liste de propriétés voulues) est ignoré : on renvoie l'ensemble standard
	const depth = String(req.headers.depth ?? '1')
	const t = await locate(owner, segments)
	if (t.kind === 'missing') return reply.code(404).send()

	const usage = await getUsage(owner)
	const free = diskFree()
	const quota = usage ? { used: usage.used, available: usage.quota === null ? free : Math.max(0, usage.quota - usage.used) } : undefined
	const parts: string[] = []
	let folderId: string | null
	if (t.kind === 'root') {
		const { rows } = await pool.query('SELECT created_at FROM users WHERE id = $1', [owner])
		const created = rows[0]?.created_at?.toISOString() ?? new Date().toISOString()
		parts.push(propXml(hrefOf([], true), { name: 'S-Drive', folder: true, size: 0, mime: null, created, modified: new Date().toISOString(), quota }))
		folderId = null
	} else {
		const i = t.item
		const folder = i.kind === 'folder'
		parts.push(propXml(hrefOf(segments, folder), { name: i.name, folder, size: i.size, mime: i.mime, created: i.createdAt, modified: i.updatedAt, etag: folder ? undefined : etag(i), quota: folder ? quota : undefined }))
		folderId = folder ? i.id : null
		if (!folder) return sendMulti(reply, parts)
	}
	if (depth !== '0') {
		const { items } = await listFolder(owner, folderId)
		for (const c of items) {
			const folder = c.kind === 'folder'
			parts.push(propXml(hrefOf([...segments, c.name], folder), {
				name: c.name, folder, size: c.size, mime: c.mime, created: c.createdAt, modified: c.updatedAt, etag: folder ? undefined : etag(c),
			}))
		}
	}
	return sendMulti(reply, parts)
}

function sendMulti(reply: FastifyReply, parts: string[]) {
	return reply.code(207).type('application/xml; charset=utf-8').send(multistatus(parts.join('')))
}

const diskFree = () => diskUsage()?.free ?? null

async function get(req: FastifyRequest, reply: FastifyReply, owner: string, segments: string[]) {
	const t = await locate(owner, segments)
	if (t.kind === 'missing') return reply.code(404).send()
	if (t.kind === 'root' || t.item.kind === 'folder') {
		// Un navigateur qui ouvre /dav/ : petite page explicative plutôt qu'une erreur
		return reply.code(200).type('text/plain; charset=utf-8')
			.send('S-Drive WebDAV : connectez ce dossier comme lecteur réseau (voir « Clients & appareils » dans S-Drive).')
	}
	const f = await openFile(owner, t.item.id)
	const total = f.item.size
	reply.header('Content-Type', f.item.mime ?? 'application/octet-stream')
	reply.header('Content-Disposition', disposition('attachment', f.item.name))
	reply.header('ETag', etag(f.item))
	reply.header('Last-Modified', new Date(f.item.updatedAt).toUTCString())
	reply.header('Accept-Ranges', 'bytes')
	const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''))
	if (range && total > 0) {
		let start = range[1] === '' ? total - Number(range[2]) : Number(range[1])
		const end = Math.min(range[1] === '' || range[2] === '' ? total - 1 : Number(range[2]), total - 1)
		start = Math.max(0, start)
		if (start > end) return reply.code(416).header('Content-Range', `bytes */${total}`).send()
		reply.code(206).header('Content-Range', `bytes ${start}-${end}/${total}`).header('Content-Length', end - start + 1)
		return req.method === 'HEAD' ? reply.send() : reply.send(createReadStream(f.path, { start, end }))
	}
	reply.header('Content-Length', total)
	return req.method === 'HEAD' ? reply.send() : reply.send(createReadStream(f.path))
}

async function put(req: FastifyRequest, reply: FastifyReply, owner: string, segments: string[]) {
	if (!segments.length) return reply.code(405).send()
	const t = await locate(owner, segments)
	if (t.kind === 'item' && t.item.kind === 'folder') return reply.code(405).send('Un dossier porte ce nom.')
	const parentId = t.kind === 'item' ? t.item.parentId : t.kind === 'missing' && t.parent ? parentIdOf(t.parent) : undefined
	if (parentId === undefined) return reply.code(409).send('Le dossier parent n’existe pas.')
	// Taille : Content-Length, ou X-Expected-Entity-Length (Finder), sinon inconnue (envoi par morceaux)
	const len = req.headers['content-length'] ?? req.headers['x-expected-entity-length']
	const size = len !== undefined && /^\d+$/.test(String(len)) ? Number(len) : null
	const body = (req.body as Readable | undefined) ?? Readable.from([])
	const r = await writeFile(owner, parentId, segments[segments.length - 1], body, size, 'replace')
	reply.header('ETag', etag(r.item))
	return reply.code(r.replaced ? 204 : 201).send()
}

async function mkcol(req: FastifyRequest, reply: FastifyReply, owner: string, segments: string[]) {
	const body = await readBody(req)
	if (body.length) return reply.code(415).send()
	const t = await locate(owner, segments)
	if (t.kind !== 'missing') return reply.code(405).send('Existe déjà.')
	if (!t.parent) return reply.code(409).send('Le dossier parent n’existe pas.')
	await createFolder(owner, parentIdOf(t.parent), t.name)
	return reply.code(201).send()
}

async function del(_req: FastifyRequest, reply: FastifyReply, owner: string, segments: string[]) {
	const t = await locate(owner, segments)
	if (t.kind === 'root') return reply.code(403).send()
	if (t.kind === 'missing') return reply.code(404).send()
	await trashItem(owner, t.item.id) // récupérable dans « Fichiers supprimés »
	return reply.code(204).send()
}

async function moveOrCopy(req: FastifyRequest, reply: FastifyReply, owner: string, segments: string[], copy: boolean) {
	const dest = destinationOf(req)
	if (!dest || !dest.length) return reply.code(400).send('Destination invalide.')
	const src = await locate(owner, segments)
	if (src.kind === 'root') return reply.code(403).send()
	if (src.kind === 'missing') return reply.code(404).send()
	const target = await locate(owner, dest)
	if (target.kind === 'root') return reply.code(403).send()
	const overwrite = String(req.headers.overwrite ?? 'T').toUpperCase() !== 'F'
	let existed = false
	const name = dest[dest.length - 1]
	if (target.kind === 'item' && target.item.id === src.item.id) {
		// Simple changement de majuscules (« a.txt » -> « A.txt ») : même élément, on renomme
		if (copy || target.item.name === name) return reply.code(403).send('Source et destination identiques.')
		await updateItem(owner, src.item.id, { name })
		return reply.code(204).send()
	}
	if (target.kind === 'item') {
		if (!overwrite) return reply.code(412).send('La destination existe déjà.')
		await trashItem(owner, target.item.id)
		existed = true
	}
	const parent = target.kind === 'item' ? target.item.parentId : target.parent ? parentIdOf(target.parent) : undefined
	if (parent === undefined) return reply.code(409).send('Le dossier de destination n’existe pas.')
	if (copy) await copyItem(owner, src.item.id, parent, name)
	else await updateItem(owner, src.item.id, { name, parentId: parent })
	return reply.code(existed ? 204 : 201).send()
}

/** PROPPATCH : Windows envoie les dates Win32 après chaque envoi ; on les accepte (sans les stocker). */
async function proppatch(req: FastifyRequest, reply: FastifyReply, segments: string[]) {
	const body = await readBody(req)
	const names = [...new Set([...body.matchAll(/<(?:[\w-]+:)?(Win32[A-Za-z]+)\b/g)].map((m) => m[1]))]
	const props = names.map((n) => `<z:${n}/>`).join('')
	const xml = `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:" xmlns:z="urn:schemas-microsoft-com:"><d:response><d:href>${esc(hrefOf(segments, false))}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
	return reply.code(207).type('application/xml; charset=utf-8').send(xml)
}

async function lock(req: FastifyRequest, reply: FastifyReply, segments: string[]) {
	await readBody(req)
	const key = segments.join('/').toLowerCase()
	const timeout = 3600
	const existing = locks.get(key)
	const token = existing && existing.until > Date.now() ? existing.token : `opaquelocktoken:${randomUUID()}`
	locks.set(key, { token, until: Date.now() + timeout * 1000 })
	const xml = `<?xml version="1.0" encoding="utf-8"?>\n<d:prop xmlns:d="DAV:"><d:lockdiscovery><d:activelock><d:locktype><d:write/></d:locktype><d:lockscope><d:exclusive/></d:lockscope><d:depth>${esc(String(req.headers.depth ?? 'infinity'))}</d:depth><d:timeout>Second-${timeout}</d:timeout><d:locktoken><d:href>${token}</d:href></d:locktoken><d:lockroot><d:href>${esc(hrefOf(segments, false))}</d:href></d:lockroot></d:activelock></d:lockdiscovery></d:prop>`
	reply.header('Lock-Token', `<${token}>`)
	return reply.code(200).type('application/xml; charset=utf-8').send(xml)
}

setInterval(() => {
	const now = Date.now()
	for (const [k, v] of locks) if (v.until <= now) locks.delete(k)
}, 60_000).unref()
