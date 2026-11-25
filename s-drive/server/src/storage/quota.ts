import { mkdirSync, statfsSync } from 'node:fs'
import { pool } from '../db.js'
import { config } from '../config.js'
import { getSettings } from '../settings.js'

// =============================================================================
//  Quotas de stockage. Toute écriture de fichier (envoi, copie, restauration)
//  DOIT passer par reserveSpace() avant d'écrire sur le disque, puis appeler
//  releaseSpace() si l'écriture échoue ou quand un fichier est supprimé.
//  La réservation est une seule requête SQL conditionnelle : deux envois
//  simultanés ne peuvent pas dépasser le quota à eux deux.
// =============================================================================

export class QuotaExceededError extends Error {
	readonly statusCode = 413
	constructor(public used: number, public quota: number, public requested: number) {
		super(`Espace insuffisant : ce fichier dépasse votre quota de stockage (${formatBytes(quota - used)} restant${quota - used > 1 ? 's' : ''}).`)
	}
}

export class FileTooLargeError extends Error {
	readonly statusCode = 413
	constructor(public maxBytes: number, public requested: number) {
		super(`Fichier trop volumineux : la taille maximale autorisée est de ${formatBytes(maxBytes)} par fichier.`)
	}
}

/** Décision pure : la taille respecte-t-elle la limite par fichier ? null = pas de limite. */
export function withinUploadLimit(size: number, maxBytes: number | null): boolean {
	return maxBytes === null || size <= maxBytes
}

/**
 * À appeler par l'envoi de fichiers AVANT d'écrire : limite par fichier (paramètres),
 * puis réservation atomique dans le quota. Lève FileTooLargeError ou QuotaExceededError.
 */
export async function assertUploadAllowed(userId: string, size: number): Promise<Usage> {
	const { maxUploadBytes } = await getSettings()
	if (!withinUploadLimit(size, maxUploadBytes)) throw new FileTooLargeError(maxUploadBytes!, size)
	return reserveSpace(userId, size)
}

/** Décision pure (testée unitairement) : le fichier tient-il dans le quota ? null = illimité. */
export function fits(used: number, quota: number | null, size: number): boolean {
	if (!Number.isFinite(size) || size < 0) return false
	return quota === null || used + size <= quota
}

export type Usage = { used: number; quota: number | null }

export async function getUsage(userId: string): Promise<Usage | null> {
	const { rows } = await pool.query('SELECT storage_used, storage_quota FROM users WHERE id = $1', [userId])
	if (!rows[0]) return null
	return { used: Number(rows[0].storage_used), quota: rows[0].storage_quota === null ? null : Number(rows[0].storage_quota) }
}

/** Réserve `bytes` octets pour l'utilisateur, ou lève QuotaExceededError. */
export async function reserveSpace(userId: string, bytes: number): Promise<Usage> {
	if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError('Taille de fichier invalide.')
	const { rows } = await pool.query(
		`UPDATE users SET storage_used = storage_used + $2
		  WHERE id = $1 AND (storage_quota IS NULL OR storage_used + $2 <= storage_quota)
		  RETURNING storage_used, storage_quota`,
		[userId, bytes],
	)
	if (rows[0]) {
		return { used: Number(rows[0].storage_used), quota: rows[0].storage_quota === null ? null : Number(rows[0].storage_quota) }
	}
	const usage = await getUsage(userId)
	if (!usage) throw new Error('Compte introuvable.')
	throw new QuotaExceededError(usage.used, usage.quota ?? 0, bytes)
}

/** Libère de l'espace (fichier supprimé, envoi annulé). Ne descend jamais sous zéro. */
export async function releaseSpace(userId: string, bytes: number): Promise<void> {
	if (!Number.isSafeInteger(bytes) || bytes <= 0) return
	await pool.query('UPDATE users SET storage_used = GREATEST(0, storage_used - $2) WHERE id = $1', [userId, bytes])
}

/** Capacité du disque qui héberge les fichiers (le dossier monté depuis l'hôte). */
export function diskUsage(): { total: number; free: number; used: number; path: string } | null {
	try {
		mkdirSync(config.storageDir, { recursive: true })
		const s = statfsSync(config.storageDir)
		const total = Number(s.blocks) * Number(s.bsize)
		const free = Number(s.bavail) * Number(s.bsize)
		return { total, free, used: Math.max(0, total - free), path: config.storageDir }
	} catch {
		return null
	}
}

export function formatBytes(n: number): string {
	const units = ['o', 'Ko', 'Mo', 'Go', 'To']
	let i = 0
	let v = Math.max(0, n)
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024
		i++
	}
	return `${i === 0 ? v : v.toLocaleString('fr-FR', { maximumFractionDigits: v < 10 ? 1 : 0 })} ${units[i]}`
}
