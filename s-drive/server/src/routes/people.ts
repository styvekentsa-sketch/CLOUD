import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db.js'
import { requireUser } from '../security/guards.js'

// =============================================================================
//  Barre du haut : contacts (membres de S-Drive) et notifications personnelles.
// =============================================================================

const ONLINE_MS = 5 * 60 * 1000

type Notification = {
	id: string
	kind: 'new_device' | 'login_failures' | 'password_changed' | 'sessions_revoked' | 'account_changed' | 'storage' | 'password_reset' | 'reset_request'
	tone: 'info' | 'warning' | 'critical'
	title: string
	text: string
	at: string
	link?: string
}

/** Navigateur + système lisibles à partir du User-Agent (« Chrome sur Windows »). */
function device(ua: string | null): string {
	if (!ua) return 'un appareil inconnu'
	if (/rclone|WebDAV|Microsoft-WebDAV|davfs|gvfs|Cyberduck|WinSCP/i.test(ua)) return 'un client de fichiers (WebDAV)'
	const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
		: /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'un navigateur'
	const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Windows/.test(ua) ? 'Windows'
		: /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''
	return os ? `${browser} sur ${os}` : browser
}

const plural = (n: number, s: string) => `${n} ${s}${n > 1 ? 's' : ''}`

export async function peopleRoutes(app: FastifyInstance): Promise<void> {
	app.addHook('preHandler', requireUser)

	// --- Contacts : les autres membres actifs ---------------------------------------
	app.get('/api/contacts', async (req) => {
		const q = z.object({ q: z.string().trim().max(100).default('') }).parse(req.query ?? {})
		const me = req.sdUser!
		const { rows } = await pool.query(
			`SELECT id, username, display_name, email, role, last_seen_at
			   FROM users
			  WHERE status = 'active' AND id <> $1
			    AND ($2 = '' OR lower(display_name) LIKE '%' || lower($2) || '%' OR lower(username) LIKE '%' || lower($2) || '%'
			         OR ($3 AND lower(email) LIKE '%' || lower($2) || '%'))
			  ORDER BY last_seen_at DESC NULLS LAST, lower(display_name)
			  LIMIT 50`,
			[me.id, q.q.replace(/[%_\\]/g, ''), me.role === 'admin'],
		)
		return {
			contacts: rows.map((u) => ({
				id: u.id,
				username: u.username,
				displayName: u.display_name,
				role: u.role,
				online: u.last_seen_at !== null && Date.now() - new Date(u.last_seen_at).getTime() < ONLINE_MS,
				lastSeenAt: u.last_seen_at,
				// L'e-mail des membres n'est visible que des administrateurs
				...(me.role === 'admin' ? { email: u.email } : {}),
			})),
		}
	})

	// --- Notifications ------------------------------------------------------------------
	app.get('/api/me/notifications', async (req) => {
		const me = req.sdUser!
		const [prefsRes, eventsRes, logins, usage] = await Promise.all([
			pool.query('SELECT preferences FROM users WHERE id = $1', [me.id]),
			pool.query(
				`SELECT e.id, e.type, e.ip, e.user_agent, e.meta, e.created_at, e.actor_id, a.display_name AS actor_name
				   FROM events e LEFT JOIN users a ON a.id = e.actor_id
				  WHERE e.user_id = $1 AND e.created_at > now() - interval '30 days'
				    AND e.type IN ('login.success', 'login.failure', 'password.change', 'sessions.revoke', 'session.revoke', 'user.update', 'password.reset')
				  ORDER BY e.id DESC LIMIT 200`,
				[me.id],
			),
			pool.query(
				`SELECT id, ip FROM events WHERE user_id = $1 AND type = 'login.success' ORDER BY id ASC LIMIT 2000`, [me.id]),
			pool.query('SELECT storage_used, storage_quota FROM users WHERE id = $1', [me.id]),
		])
		const prefs = prefsRes.rows[0]?.preferences ?? {}
		const wanted = { newLogin: true, storageWarning: true, ...(prefs.notifications ?? {}) }
		const readAt = prefs.notificationsReadAt ? new Date(prefs.notificationsReadAt).getTime() : 0

		// Connexion « nouvel appareil » : première connexion réussie depuis cette adresse IP
		// (la toute première connexion du compte n'est pas signalée)
		const firstFromIp = new Set<string>()
		const seen = new Set<string>()
		logins.rows.forEach((l, i) => {
			if (l.ip && !seen.has(l.ip)) { seen.add(l.ip); if (i > 0) firstFromIp.add(String(l.id)) }
		})

		const list: Notification[] = []
		const failuresByDay = new Map<string, { count: number; last: Date; ips: Set<string> }>()
		for (const e of eventsRes.rows) {
			const at = new Date(e.created_at)
			switch (e.type) {
				case 'login.success':
					if (wanted.newLogin && firstFromIp.has(String(e.id))) {
						list.push({ id: `e${e.id}`, kind: 'new_device', tone: 'info', title: 'Connexion depuis un nouvel appareil',
							text: `${device(e.user_agent)} — adresse ${e.ip}. Si ce n’était pas vous, changez votre mot de passe.`, at: at.toISOString() })
					}
					break
				case 'login.failure': {
					if (e.meta?.reason === 'maintenance') break
					const day = at.toISOString().slice(0, 10)
					const g = failuresByDay.get(day) ?? { count: 0, last: at, ips: new Set<string>() }
					g.count++
					if (e.ip) g.ips.add(e.ip)
					if (at > g.last) g.last = at
					failuresByDay.set(day, g)
					break
				}
				case 'password.change':
					list.push({ id: `e${e.id}`, kind: 'password_changed', tone: 'info', title: 'Mot de passe modifié',
						text: `Depuis ${device(e.user_agent)}. Vos autres appareils ont été déconnectés.`, at: at.toISOString() })
					break
				case 'password.reset':
					list.push({ id: `e${e.id}`, kind: 'password_reset', tone: 'info', title: 'Mot de passe réinitialisé',
						text: `Nouveau mot de passe choisi après validation par un administrateur, depuis ${device(e.user_agent)}. Tous vos appareils ont été déconnectés.`, at: at.toISOString() })
					break
				case 'sessions.revoke':
				case 'session.revoke':
					if (e.actor_id && e.actor_id !== me.id) {
						list.push({ id: `e${e.id}`, kind: 'sessions_revoked', tone: 'warning', title: 'Sessions fermées par un administrateur',
							text: `${e.actor_name ?? 'Un administrateur'} a déconnecté ${e.type === 'session.revoke' ? 'une de vos sessions' : 'vos appareils'}.`, at: at.toISOString() })
					}
					break
				case 'user.update': {
					if (!e.actor_id || e.actor_id === me.id) break
					const c = e.meta?.changes ?? {}
					const parts: string[] = []
					if (c.role) parts.push(c.role === 'admin' ? 'vous êtes maintenant administrateur' : 'vous n’êtes plus administrateur')
					if (c.storageQuota !== undefined) parts.push('votre espace de stockage a été modifié')
					if (c.displayName) parts.push(`votre nom affiché est maintenant « ${c.displayName} »`)
					if (c.status === 'active') parts.push('votre compte a été réactivé')
					if (!parts.length) parts.push('votre compte a été modifié')
					list.push({ id: `e${e.id}`, kind: 'account_changed', tone: 'info', title: 'Compte modifié par un administrateur',
						text: `${e.actor_name ?? 'Un administrateur'} : ${parts.join(', ')}.`, at: at.toISOString() })
					break
				}
			}
		}
		for (const [day, g] of failuresByDay) {
			list.push({ id: `f${day}`, kind: 'login_failures', tone: g.count >= 5 ? 'critical' : 'warning',
				title: `${plural(g.count, 'tentative')} de connexion échouée${g.count > 1 ? 's' : ''}`,
				text: `Mot de passe incorrect pour votre compte, depuis ${plural(g.ips.size, 'adresse')} (${[...g.ips].slice(0, 3).join(', ')}). Si ce n’était pas vous, choisissez un mot de passe plus solide.`,
				at: g.last.toISOString() })
		}

		// Administrateurs : demandes « mot de passe oublié » à traiter (état actuel)
		if (me.role === 'admin') {
			const { rows: pending } = await pool.query(
				`SELECT r.id, r.created_at, r.ip, u.display_name, u.username FROM password_resets r JOIN users u ON u.id = r.user_id
				  WHERE r.status = 'pending' AND r.expires_at > now() AND r.user_id <> $1 ORDER BY r.created_at DESC LIMIT 20`, [me.id])
			for (const r of pending) {
				list.push({ id: `pr${r.id}`, kind: 'reset_request', tone: 'warning', title: 'Mot de passe oublié : validation demandée',
					text: `${r.display_name} (@${r.username}) demande à réinitialiser son mot de passe, depuis l’adresse ${r.ip ?? 'inconnue'}. Vérifiez que c’est bien cette personne avant de valider.`,
					at: new Date(r.created_at).toISOString(), link: '/tableau-de-bord/mots-de-passe' })
			}
		}

		// Stockage presque plein (≥ 80 %) : état actuel, pas un événement
		const u = usage.rows[0]
		if (wanted.storageWarning && u?.storage_quota !== null && Number(u.storage_quota) > 0) {
			const ratio = Number(u.storage_used) / Number(u.storage_quota)
			if (ratio >= 0.8) {
				list.push({ id: `storage-${ratio >= 1 ? 'full' : 'near'}`, kind: 'storage', tone: ratio >= 1 ? 'critical' : 'warning',
					title: ratio >= 1 ? 'Espace de stockage plein' : 'Espace de stockage presque plein',
					text: `${Math.round(ratio * 100)} % de votre espace est utilisé. Videz la corbeille ou supprimez des fichiers.`,
					at: new Date().toISOString(), link: '/fichiers/corbeille' })
			}
		}

		list.sort((a, b) => b.at.localeCompare(a.at))
		// L'alerte de stockage (état permanent) redevient « non lue » une fois par jour tant qu'elle dure
		const items = list.slice(0, 50).map((n) => ({
			...n,
			unread: n.kind === 'storage' ? Date.now() - readAt > 24 * 3600_000 : new Date(n.at).getTime() > readAt,
		}))
		return { items, unread: items.filter((n) => n.unread).length }
	})

	// Tout marquer comme lu
	app.post('/api/me/notifications/read', async (req) => {
		await pool.query(
			`UPDATE users SET preferences = preferences || jsonb_build_object('notificationsReadAt', now()) WHERE id = $1`,
			[req.sdUser!.id],
		)
		return { ok: true }
	})
}
