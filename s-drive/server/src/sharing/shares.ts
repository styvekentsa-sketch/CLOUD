import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { pool } from '../db.js'
import { hashPassword, verifyPassword } from '../security/password.js'
import { mac, seal, unseal } from '../integrations/crypto.js'

// =============================================================================
//  Partages publics (liens). Utilisé par « Fichiers > Partages » (routes/myShares.ts) :
//    createShare()  -> crée le lien (renvoie l'URL secrète UNE seule fois)
//    openShare()    -> vérifie le lien (actif, non expiré, mot de passe) et compte
//                      la consultation ou le téléchargement
//  L'administration (routes/shares.ts) liste et révoque ces partages.
// =============================================================================

export type ShareStatus = 'active' | 'expired' | 'revoked'

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

/** État d'un partage à un instant donné (fonction pure, testée). */
export function shareStatus(s: { revokedAt: Date | null; expiresAt: Date | null }, now = new Date()): ShareStatus {
	if (s.revokedAt) return 'revoked'
	if (s.expiresAt && s.expiresAt.getTime() <= now.getTime()) return 'expired'
	return 'active'
}

/** Condition SQL « partage actif » (même règle que shareStatus). */
export const ACTIVE_SQL = '(revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()))'

export async function createShare(opts: {
	ownerId: string
	itemId?: string | null
	itemType: 'file' | 'folder'
	itemName: string
	itemPath?: string
	password?: string | null
	expiresAt?: Date | null
}): Promise<{ id: string; token: string }> {
	const token = randomBytes(24).toString('base64url')
	const { rows } = await pool.query<{ id: string }>(
		`INSERT INTO shares (token_hash, owner_id, item_type, item_name, item_path, password_hash, expires_at, item_id, token_sealed)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
		[
			hashToken(token), opts.ownerId, opts.itemType, opts.itemName, opts.itemPath ?? '',
			opts.password ? await hashPassword(opts.password) : null, opts.expiresAt ?? null,
			opts.itemId ?? null, opts.itemId ? seal(token) : null,
		],
	)
	return { id: rows[0].id, token }
}

export type OpenResult =
	| { ok: true; shareId: string; itemType: 'file' | 'folder'; itemName: string; itemPath: string; ownerId: string }
	| { ok: false; reason: 'not_found' | 'expired' | 'revoked' | 'password_required' | 'wrong_password' }

/** Ouvre un lien : contrôle l'état et le mot de passe, puis compte l'accès. */
export async function openShare(token: string, kind: 'view' | 'download', password?: string): Promise<OpenResult> {
	const { rows } = await pool.query(
		`SELECT id, owner_id, item_type, item_name, item_path, password_hash, expires_at, revoked_at
		   FROM shares WHERE token_hash = $1`,
		[hashToken(token)],
	)
	const s = rows[0]
	if (!s) return { ok: false, reason: 'not_found' }
	const status = shareStatus({ revokedAt: s.revoked_at, expiresAt: s.expires_at })
	if (status !== 'active') return { ok: false, reason: status }
	if (s.password_hash) {
		if (!password) return { ok: false, reason: 'password_required' }
		if (!(await verifyPassword(password, s.password_hash))) return { ok: false, reason: 'wrong_password' }
	}
	await pool.query(
		`UPDATE shares SET ${kind === 'download' ? 'downloads = downloads + 1' : 'views = views + 1'}, last_access_at = now()
		  WHERE id = $1`,
		[s.id],
	)
	return { ok: true, shareId: s.id, itemType: s.item_type, itemName: s.item_name, itemPath: s.item_path, ownerId: s.owner_id }
}

// --- Liens ouverts par les visiteurs (page publique /s/<jeton>) ----------------------------------

export type ShareRow = {
	id: string; owner_id: string; item_id: string | null; item_type: 'file' | 'folder'; item_name: string
	password_hash: string | null; expires_at: Date | null; revoked_at: Date | null; owner_name: string
}

/** Partage désigné par un jeton, sans rien compter (null si inconnu). */
export async function findShare(token: string): Promise<ShareRow | null> {
	if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null
	const { rows } = await pool.query<ShareRow>(
		`SELECT s.id, s.owner_id, s.item_id, s.item_type, s.item_name, s.password_hash, s.expires_at, s.revoked_at,
		        u.display_name AS owner_name
		   FROM shares s JOIN users u ON u.id = s.owner_id WHERE s.token_hash = $1`,
		[hashToken(token)],
	)
	return rows[0] ?? null
}

export async function countAccess(shareId: string, kind: 'view' | 'download'): Promise<void> {
	await pool.query(
		`UPDATE shares SET ${kind === 'download' ? 'downloads = downloads + 1' : 'views = views + 1'}, last_access_at = now() WHERE id = $1`,
		[shareId],
	)
}

const ACCESS_HOURS = 12
const accessSig = (s: ShareRow, exp: number) => mac(`share-access:${s.id}:${exp}:${s.password_hash ?? ''}`)

/** Mot de passe vérifié : jeton d'accès temporaire (invalide si le mot de passe du lien change). */
export async function unlockShare(s: ShareRow, password: string): Promise<string | null> {
	if (!s.password_hash || !(await verifyPassword(password, s.password_hash))) return null
	const exp = Math.floor(Date.now() / 1000) + ACCESS_HOURS * 3600
	return `${exp}.${accessSig(s, exp)}`
}

export function hasAccess(s: ShareRow, access: string | undefined): boolean {
	if (!s.password_hash) return true
	const m = /^(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(access ?? '')
	if (!m || Number(m[1]) < Date.now() / 1000) return false
	const a = Buffer.from(m[2])
	const b = Buffer.from(accessSig(s, Number(m[1])))
	return a.length === b.length && timingSafeEqual(a, b)
}

// --- Partages du propriétaire (Fichiers > Partages) ----------------------------------------------

/** Jeton du lien, pour que le propriétaire le recopie (null pour un partage sans copie chiffrée). */
export function tokenOf(sealed: string | null): string | null {
	if (!sealed) return null
	try { return unseal(sealed) } catch { return null }
}

export async function revokeShare(ownerId: string, id: string): Promise<{ item_name: string; item_type: string } | null> {
	const { rows } = await pool.query(
		`UPDATE shares SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL
		 RETURNING item_name, item_type`,
		[id, ownerId],
	)
	return rows[0] ?? null
}
