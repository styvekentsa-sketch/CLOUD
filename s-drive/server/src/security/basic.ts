import { createHash, randomBytes } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { pool } from '../db.js'
import { verifyPassword, burnPasswordCheck } from './password.js'
import { recordFailure, recordSuccess, retryAfter } from './throttle.js'
import { logEvent } from './events.js'
import { getSettings } from '../settings.js'

// =============================================================================
//  Authentification « Basic » des clients (WebDAV, applications, sauvegardes).
//  Accepte un mot de passe d'application (recommandé, révocable) ou le mot de
//  passe du compte. Les clients WebDAV envoient le mot de passe à CHAQUE requête :
//  un succès est gardé en cache 5 min (empreinte, jamais le mot de passe lui-même)
//  pour ne pas recalculer scrypt des centaines de fois.
// =============================================================================

export type ClientUser = { id: string; username: string; role: 'user' | 'admin'; appPasswordId: string | null }

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const CACHE_MS = 5 * 60 * 1000
const cache = new Map<string, { user: ClientUser; until: number }>()

/** Format des mots de passe d'application : 5 groupes de 5 caractères (lisible, ~120 bits). */
const APP_RE = /^[a-z2-9]{5}(-[a-z2-9]{5}){4}$/
export function newAppPassword(): string {
	const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'
	const bytes = randomBytes(25)
	const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join('')
	return chars.match(/.{5}/g)!.join('-')
}
export const hashAppPassword = (token: string) => sha256(`sdrive-app:${token}`)

/** Vide le cache d'un compte (mot de passe changé, compte désactivé, mot de passe d'application révoqué). */
export function forgetClientAuth(userId: string): void {
	for (const [k, v] of cache) if (v.user.id === userId) cache.delete(k)
}

function parseBasic(req: FastifyRequest): { login: string; password: string } | null {
	const h = req.headers.authorization
	if (!h?.startsWith('Basic ')) return null
	const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8')
	const i = decoded.indexOf(':')
	if (i < 1) return null
	return { login: decoded.slice(0, i), password: decoded.slice(i + 1) }
}

export type AuthResult =
	| { ok: true; user: ClientUser }
	| { ok: false; status: 401 | 403 | 429 | 503; message: string; retryAfter?: number }

export async function authenticateBasic(req: FastifyRequest): Promise<AuthResult> {
	const creds = parseBasic(req)
	if (!creds) return { ok: false, status: 401, message: 'Authentification requise.' }
	const { login, password } = creds
	const cacheKey = sha256(`${login.toLowerCase()}\n${password}`)
	const hit = cache.get(cacheKey)
	if (hit && hit.until > Date.now()) return checkState(hit.user)

	const wait = retryAfter(req.ip, login)
	if (wait > 0) return { ok: false, status: 429, message: 'Trop de tentatives.', retryAfter: wait }

	const { rows } = await pool.query(
		`SELECT id, username, role, status, password_hash FROM users
		  WHERE lower(username) = lower($1) OR lower(email) = lower($1) LIMIT 1`,
		[login],
	)
	const u = rows[0]
	let appPasswordId: string | null = null
	let ok = false
	if (u && APP_RE.test(password)) {
		const r = await pool.query(
			`UPDATE app_passwords SET last_used_at = now(), last_ip = $3
			  WHERE user_id = $1 AND token_hash = $2 AND revoked_at IS NULL RETURNING id`,
			[u.id, hashAppPassword(password), req.ip],
		)
		if (r.rows[0]) { ok = true; appPasswordId = r.rows[0].id }
	}
	if (!ok) ok = u ? await verifyPassword(password, u.password_hash) : (await burnPasswordCheck(password), false)

	if (!ok) {
		recordFailure(req.ip, login)
		await logEvent(req, 'login.failure', { userId: u?.id ?? null, meta: { login: login.slice(0, 100), reason: u ? 'wrong_password' : 'unknown_user', via: 'webdav' } })
		return { ok: false, status: 401, message: 'Identifiant ou mot de passe incorrect.' }
	}
	recordSuccess(req.ip, login)
	if (u.status !== 'active') return { ok: false, status: 403, message: 'Compte désactivé.' }
	const user: ClientUser = { id: u.id, username: u.username, role: u.role, appPasswordId }
	cache.set(cacheKey, { user, until: Date.now() + CACHE_MS })
	return checkState(user)
}

async function checkState(user: ClientUser): Promise<AuthResult> {
	if (user.role !== 'admin') {
		const s = await getSettings()
		if (s.maintenance.enabled) return { ok: false, status: 503, message: s.maintenance.message || 'S-Drive est en maintenance.' }
	}
	return { ok: true, user }
}

// Ménage du cache
setInterval(() => {
	const now = Date.now()
	for (const [k, v] of cache) if (v.until <= now) cache.delete(k)
}, 60_000).unref()
