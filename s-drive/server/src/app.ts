import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import cookie from '@fastify/cookie'
import { authRoutes } from './routes/auth.js'
import { adminRoutes } from './routes/admin.js'
import { insightsRoutes } from './routes/insights.js'
import { meRoutes } from './routes/me.js'
import { sharesRoutes } from './routes/shares.js'
import { maintenanceRoutes } from './routes/maintenance.js'
import { settingsRoutes } from './routes/settings.js'
import { filesRoutes } from './routes/files.js'
import { davRoutes } from './routes/dav.js'
import { peopleRoutes } from './routes/people.js'
import { appPasswordRoutes } from './routes/appPasswords.js'
import { syncRoutes } from './routes/sync.js'
import { avatarRoutes } from './routes/avatars.js'
import { apiV1Routes } from './routes/apiV1.js'
import { integrationsRoutes } from './routes/integrations.js'
import { mediaRoutes } from './routes/media.js'
import { activityRoutes } from './routes/activity.js'
import { organizeRoutes } from './routes/organize.js'
import { myShareRoutes } from './routes/myShares.js'
import { publicShareRoutes } from './routes/publicShares.js'
import { passwordResetRoutes } from './routes/passwordResets.js'
import { liveRoutes } from './routes/live.js'
import { withSource, type Source } from './storage/changes.js'
import { toAdmins, toAll, toUser } from './security/live.js'

export async function buildApp(): Promise<FastifyInstance> {
	const app = Fastify({
		// Derrière le proxy (Nginx du conteneur web, puis Cloudflare) : IP et HTTPS réels
		trustProxy: true,
		bodyLimit: 64 * 1024,
		logger: { level: process.env.LOG_LEVEL ?? 'info' },
	})

	// Méthodes WebDAV (Fastify 5 ne les accepte que déclarées)
	for (const m of ['PROPFIND', 'PROPPATCH', 'MKCOL', 'COPY', 'MOVE', 'LOCK']) app.addHttpMethod(m, { hasBody: true })
	app.addHttpMethod('UNLOCK')

	await app.register(cookie)
	app.decorateRequest('sdUser', null)

	// JSON : un corps vide vaut {} (ex. déconnexion envoyée avec Content-Type: application/json)
	app.removeContentTypeParser('application/json')
	app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
		const text = String(body ?? '').trim()
		if (text === '') return done(null, {})
		try {
			done(null, JSON.parse(text))
		} catch {
			done(Object.assign(new Error('JSON invalide.'), { statusCode: 400 }), undefined)
		}
	})

	// Protection CSRF : les requêtes qui modifient quelque chose doivent venir de S-Drive
	// lui-même (en-tête Origin identique à l'hôte) et être en JSON. Les cookies sont en
	// SameSite=Lax : un autre site ne peut pas les envoyer avec un POST.
	app.addHook('onRequest', async (req, reply) => {
		if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return
		// WebDAV : authentifié par identifiants à chaque requête (pas de cookie), donc pas exposé
		// au CSRF ; ses méthodes (PUT, MOVE…) ne peuvent pas être envoyées par un autre site sans CORS.
		if (req.url === '/dav' || req.url.startsWith('/dav/')) return
		// API des applications reliées : clé « Bearer » à chaque requête, jamais de cookie (même raison)
		if (req.url.startsWith('/api/v1/')) return
		const origin = req.headers.origin
		if (origin) {
			let host = ''
			try {
				host = new URL(origin).host
			} catch {
				/* origine invalide */
			}
			if (host !== req.headers.host && host !== req.headers['x-forwarded-host']) {
				return reply.code(403).send({ error: 'bad_origin' })
			}
		}
		// JSON obligatoire dès qu'un corps est envoyé. Une requête SANS corps (ex. DELETE,
		// souvent envoyé sans Content-Length) n'a rien à analyser : elle passe.
		const length = req.headers['content-length']
		const hasBody = (length !== undefined && length !== '0') || req.headers['transfer-encoding'] !== undefined
		const type = req.headers['content-type'] ?? ''
		// Envoi de fichier (flux brut) : l'en-tête personnalisé X-SDrive-Upload ne peut pas être
		// ajouté par un autre site sans autorisation CORS (que S-Drive ne donne jamais).
		const isUpload = req.method === 'PUT' && req.url.startsWith('/api/files/upload?')
			&& type === 'application/octet-stream' && req.headers['x-sdrive-upload'] === '1'
		// Photo de profil (image brute) : même protection par en-tête personnalisé
		const isAvatar = req.method === 'PUT' && req.url === '/api/me/avatar' && /^image\/(jpeg|png|webp)$/.test(type) && req.headers['x-sdrive-upload'] === '1'
		if (hasBody && !type.startsWith('application/json') && !isUpload && !isAvatar) {
			return reply.code(415).send({ error: 'json_required' })
		}
	})

	// Origine de l'action, pour l'historique (Activité). Posée deux fois : la lecture du corps de la
	// requête, entre les deux, fait perdre le contexte asynchrone.
	const sourceOf = (req: FastifyRequest): Source => (req.url.startsWith('/api/v1/') ? 'api'
		: /^\/(dav(\/|$)|api\/sync\/)/.test(req.url) ? (/^S-Drive-Windows/.test(req.headers['user-agent'] ?? '') ? 'desktop' : 'webdav') : 'web')
	app.addHook('onRequest', (req, _reply, done) => withSource(sourceOf(req), done))
	app.addHook('preValidation', (req, _reply, done) => withSource(sourceOf(req), done))

	// En-têtes de sécurité sur toutes les réponses de l'API
	app.addHook('onSend', async (_req, reply) => {
		reply.header('X-Content-Type-Options', 'nosniff')
		if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store')
	})

	// Temps réel : toute modification réussie met à jour les pages ouvertes concernées
	// (les autres onglets et appareils de la personne, l'administration, voire tout le monde).
	app.addHook('onResponse', async (req, reply) => {
		if (['GET', 'HEAD', 'OPTIONS', 'PROPFIND'].includes(req.method) || reply.statusCode >= 400) return
		const url = req.url.split('?')[0]
		const me = req.sdUser
		if (url.startsWith('/api/admin/settings')) { toAll('settings'); toAdmins('admin'); return }
		if (url.startsWith('/api/admin/maintenance')) { toAll('files'); toAdmins('admin'); return }
		if (url.startsWith('/api/admin/')) { toAdmins('admin'); return }
		if (!me) return
		if (/^\/api\/(files|shares|tags|sync)(\/|$)/.test(url)) toUser(me.id, 'files')
		else if (url.startsWith('/api/me') || url.startsWith('/api/app-passwords') || url.startsWith('/api/avatars')) toUser(me.id, 'account')
		else if (url.startsWith('/api/media')) toUser(me.id, 'media')
		toAdmins('admin')
	})

	app.setErrorHandler((err, req, reply) => {
		const error = err as { statusCode?: number; message?: string }
		const status = error.statusCode ?? 500
		if (status >= 500) req.log.error(error)
		reply.code(status).send({
			error: status >= 500 ? 'server_error' : 'bad_request',
			message: status >= 500 ? 'Erreur interne du serveur.' : error.message,
		})
	})

	app.get('/api/health', async () => ({ ok: true }))
	await app.register(authRoutes)
	await app.register(adminRoutes)
	await app.register(insightsRoutes)
	await app.register(meRoutes)
	await app.register(sharesRoutes)
	await app.register(maintenanceRoutes)
	await app.register(settingsRoutes)
	await app.register(filesRoutes)
	await app.register(davRoutes)
	await app.register(peopleRoutes)
	await app.register(appPasswordRoutes)
	await app.register(syncRoutes)
	await app.register(avatarRoutes)
	await app.register(integrationsRoutes)
	await app.register(mediaRoutes)
	await app.register(activityRoutes)
	await app.register(organizeRoutes)
	await app.register(myShareRoutes)
	await app.register(publicShareRoutes)
	await app.register(passwordResetRoutes)
	await app.register(liveRoutes)
	await app.register(apiV1Routes)
	return app
}
