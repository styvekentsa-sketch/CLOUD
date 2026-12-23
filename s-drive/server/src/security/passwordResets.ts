import { createHash, randomBytes } from 'node:crypto'
import { pool } from '../db.js'
import { seal, unseal } from '../integrations/crypto.js'
import { hashPassword } from './password.js'

// =============================================================================
//  Mot de passe oublié, validé par un administrateur :
//   1. la personne demande (identifiant ou e-mail) ; son navigateur garde un secret ;
//   2. un administrateur valide (ou refuse) ; il obtient aussi un lien à usage unique ;
//   3. la personne choisit un nouveau mot de passe, depuis le même navigateur ou par le lien.
//  Une demande non traitée expire après 24 h ; une demande validée, 24 h après la validation.
//  Aucune réponse ne révèle si un compte existe.
// =============================================================================

export const RESET_HOURS = 24
const hash = (t: string) => createHash('sha256').update(`sdrive-reset:${t}`).digest('hex')
const newToken = () => randomBytes(32).toString('base64url')
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

export type ResetStatus = 'pending' | 'approved' | 'rejected' | 'used' | 'cancelled' | 'expired'

/** État visible (une demande en attente ou validée dont le délai est passé est « expirée »). */
export function effectiveStatus(status: string, expiresAt: Date, now = new Date()): ResetStatus {
	if ((status === 'pending' || status === 'approved') && expiresAt.getTime() <= now.getTime()) return 'expired'
	return status as ResetStatus
}

/**
 * Nouvelle demande. Renvoie toujours un secret, même si le compte n'existe pas (rien n'est alors
 * enregistré) : la réponse est identique dans les deux cas.
 */
export async function requestReset(login: string, meta: { ip: string; userAgent: string }): Promise<{ token: string; user: { id: string; username: string } | null }> {
	const token = newToken()
	const { rows } = await pool.query<{ id: string; username: string; status: string }>(
		'SELECT id, username, status FROM users WHERE lower(username) = lower($1) OR lower(email) = lower($1) LIMIT 1', [login])
	const u = rows[0]
	if (!u || u.status !== 'active') return { token, user: null }
	// Une seule demande ouverte par compte : la nouvelle remplace les précédentes
	await pool.query(`UPDATE password_resets SET status = 'cancelled' WHERE user_id = $1 AND status IN ('pending', 'approved')`, [u.id])
	await pool.query(
		`INSERT INTO password_resets (user_id, request_hash, ip, user_agent, expires_at)
		 VALUES ($1, $2, $3, $4, now() + make_interval(hours => $5))`,
		[u.id, hash(token), meta.ip, meta.userAgent.slice(0, 300), RESET_HOURS],
	)
	return { token, user: { id: u.id, username: u.username } }
}

type Found = { id: string; user_id: string; status: string; expires_at: Date; display_name: string; username: string; via: 'request' | 'link' }

async function find(token: string): Promise<Found | null> {
	if (!TOKEN_RE.test(token)) return null
	const h = hash(token)
	const { rows } = await pool.query<Omit<Found, 'via'> & { request_hash: string }>(
		`SELECT r.id, r.user_id, r.status, r.expires_at, r.request_hash, u.display_name, u.username
		   FROM password_resets r JOIN users u ON u.id = r.user_id
		  WHERE r.request_hash = $1 OR r.link_hash = $1 LIMIT 1`,
		[h],
	)
	const r = rows[0]
	return r ? { ...r, via: r.request_hash === h ? 'request' : 'link' } : null
}

/** Identifiant de la demande désignée par un secret (flux temps réel), null si inconnu. */
export async function resetIdFor(token: string): Promise<string | null> {
	return (await find(token))?.id ?? null
}

/** État d'une demande pour le navigateur qui l'a faite (ou pour le lien de l'administrateur). */
export async function resetState(token: string): Promise<{ status: ResetStatus; displayName?: string; username?: string; via?: 'request' | 'link' }> {
	const r = await find(token)
	// Secret inconnu (compte inexistant, ou faux) : « en attente », comme une vraie demande
	if (!r) return { status: TOKEN_RE.test(token) ? 'pending' : 'expired' }
	const status = effectiveStatus(r.status, r.expires_at)
	return status === 'approved' ? { status, displayName: r.display_name, username: r.username, via: r.via } : { status, via: r.via }
}

/** Nouveau mot de passe ; ferme toutes les sessions du compte. null si le secret ne le permet pas. */
export async function completeReset(token: string, password: string): Promise<{ id: string; userId: string; username: string; via: 'request' | 'link'; sessionsClosed: number } | null> {
	const r = await find(token)
	if (!r || effectiveStatus(r.status, r.expires_at) !== 'approved') return null
	const passwordHash = await hashPassword(password)
	const client = await pool.connect()
	try {
		await client.query('BEGIN')
		const done = await client.query(
			`UPDATE password_resets SET status = 'used', used_at = now() WHERE id = $1 AND status = 'approved' AND expires_at > now()`, [r.id])
		if (!done.rowCount) { await client.query('ROLLBACK'); return null }
		await client.query('UPDATE users SET password_hash = $2 WHERE id = $1', [r.user_id, passwordHash])
		const s = await client.query('DELETE FROM sessions WHERE user_id = $1', [r.user_id])
		await client.query(`UPDATE password_resets SET status = 'cancelled' WHERE user_id = $1 AND id <> $2 AND status IN ('pending', 'approved')`, [r.user_id, r.id])
		await client.query('COMMIT')
		return { id: r.id, userId: r.user_id, username: r.username, via: r.via, sessionsClosed: s.rowCount ?? 0 }
	} catch (e) {
		await client.query('ROLLBACK')
		throw e
	} finally {
		client.release()
	}
}

// --- Administration ---------------------------------------------------------------------------

export class ResetError extends Error {
	constructor(public statusCode: number, public code: string, message: string) { super(message) }
}

export async function listResets(filter: 'pending' | 'all') {
	const { rows } = await pool.query(
		`SELECT r.id, r.status, r.ip, r.user_agent, r.created_at, r.decided_at, r.expires_at, r.used_at, r.link_sealed,
		        u.id AS user_id, u.username, u.display_name, u.email, u.status AS user_status,
		        d.display_name AS decided_by_name
		   FROM password_resets r
		   JOIN users u ON u.id = r.user_id
		   LEFT JOIN users d ON d.id = r.decided_by
		  ${filter === 'pending' ? "WHERE r.status IN ('pending', 'approved') AND r.expires_at > now()" : "WHERE r.created_at > now() - interval '90 days'"}
		  ORDER BY r.created_at DESC LIMIT 300`,
	)
	return rows.map((r) => {
		const status = effectiveStatus(r.status, r.expires_at)
		let link: string | null = null
		if (status === 'approved' && r.link_sealed) { try { link = unseal(r.link_sealed) } catch { link = null } }
		return {
			id: r.id,
			status,
			ip: r.ip,
			userAgent: r.user_agent,
			createdAt: r.created_at,
			decidedAt: r.decided_at,
			decidedBy: r.decided_by_name,
			expiresAt: r.expires_at,
			usedAt: r.used_at,
			token: link,
			user: { id: r.user_id, username: r.username, displayName: r.display_name, email: r.email, status: r.user_status },
		}
	})
}

export async function pendingResetCount(): Promise<number> {
	const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM password_resets WHERE status = 'pending' AND expires_at > now()`)
	return rows[0].n
}

async function openRequest(id: string, adminId: string) {
	const { rows } = await pool.query<{ user_id: string; status: string; expires_at: Date; username: string }>(
		`SELECT r.user_id, r.status, r.expires_at, u.username FROM password_resets r JOIN users u ON u.id = r.user_id WHERE r.id = $1`, [id])
	const r = rows[0]
	if (!r) throw new ResetError(404, 'not_found', 'Demande introuvable.')
	if (r.user_id === adminId) throw new ResetError(403, 'self', 'Un autre administrateur doit valider votre propre demande.')
	if (effectiveStatus(r.status, r.expires_at) !== 'pending') throw new ResetError(409, 'not_pending', 'Cette demande n’est plus en attente.')
	return r
}

/** Validation : la demande reste utilisable 24 h ; renvoie le lien à usage unique. */
export async function approveReset(id: string, adminId: string): Promise<{ token: string; userId: string; username: string }> {
	const r = await openRequest(id, adminId)
	const token = newToken()
	const { rowCount } = await pool.query(
		`UPDATE password_resets SET status = 'approved', decided_at = now(), decided_by = $2, link_hash = $3, link_sealed = $4,
		        expires_at = now() + make_interval(hours => $5)
		  WHERE id = $1 AND status = 'pending'`,
		[id, adminId, hash(token), seal(token), RESET_HOURS],
	)
	if (!rowCount) throw new ResetError(409, 'not_pending', 'Cette demande n’est plus en attente.')
	return { token, userId: r.user_id, username: r.username }
}

export async function rejectReset(id: string, adminId: string): Promise<{ userId: string; username: string }> {
	const r = await openRequest(id, adminId)
	await pool.query(`UPDATE password_resets SET status = 'rejected', decided_at = now(), decided_by = $2 WHERE id = $1 AND status = 'pending'`, [id, adminId])
	return { userId: r.user_id, username: r.username }
}
