import { lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pool } from '../db.js'
import { BLOBS_DIR, insideStorage, KEY_RE, TMP_DIR, UUID_RE } from './layout.js'
import { dropThumbs } from '../media/engine.js'

// =============================================================================
//  Maintenance du stockage (administration > Système) :
//    - répartition : fichiers actifs / corbeilles / temporaires abandonnés
//    - vidage des corbeilles anciennes (libère aussi le quota des propriétaires)
//    - analyse et nettoyage des orphelins (disque <-> base de données)
//  Garde-fous : rien de récent n'est touché (envoi en cours), jamais de lien
//  symbolique suivi, jamais de suppression hors du dossier de stockage, et refus
//  de supprimer des entrées si le stockage semble absent (disque non monté).
// =============================================================================

const HOUR = 3_600_000
/** Un blob plus récent que ça peut être un envoi en cours : jamais considéré orphelin. */
export const GRACE_MS = HOUR
/** Un fichier temporaire est « abandonné » au-delà de ce délai. */
export const TEMP_STALE_MS = 24 * HOUR

export type DiskBlob = { owner: string; key: string; size: number; mtimeMs: number }
export type DbBlob = { id: string; owner: string; key: string; size: number; createdMs: number }
export type TempFile = { name: string; size: number; mtimeMs: number }

export type ScanReport = {
	orphans: DiskBlob[]        // sur le disque, inconnus de la base
	missing: DbBlob[]          // dans la base, absents du disque
	staleTemp: TempFile[]      // envois abandonnés
	diskFiles: number
	dbFiles: number
	/** true si la plupart des fichiers de la base sont introuvables : stockage probablement non monté */
	storageLooksMissing: boolean
}

/** Comparaison disque / base (fonction pure, testée). */
export function diffStorage(disk: DiskBlob[], db: DbBlob[], temp: TempFile[], now = Date.now()): ScanReport {
	const onDisk = new Set(disk.map((b) => `${b.owner}/${b.key}`))
	const inDb = new Set(db.map((b) => `${b.owner}/${b.key}`))
	const orphans = disk.filter((b) => !inDb.has(`${b.owner}/${b.key}`) && now - b.mtimeMs > GRACE_MS)
	const missing = db.filter((b) => !onDisk.has(`${b.owner}/${b.key}`) && now - b.createdMs > GRACE_MS)
	const staleTemp = temp.filter((t) => now - t.mtimeMs > TEMP_STALE_MS)
	const storageLooksMissing = db.length >= 10 && missing.length / db.length > 0.5
	return { orphans, missing, staleTemp, diskFiles: disk.length, dbFiles: db.length, storageLooksMissing }
}

// --- Lecture du disque (sans jamais suivre de lien symbolique) ----------------------
async function listDir(dir: string): Promise<string[]> {
	try {
		return await readdir(dir)
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
		throw e
	}
}

export async function readDiskBlobs(): Promise<DiskBlob[]> {
	await mkdir(BLOBS_DIR, { recursive: true })
	const out: DiskBlob[] = []
	for (const owner of await listDir(BLOBS_DIR)) {
		const dir = join(BLOBS_DIR, owner)
		const st = await lstat(dir)
		if (!st.isDirectory() || !UUID_RE.test(owner)) continue
		for (const key of await listDir(dir)) {
			const f = await lstat(join(dir, key))
			if (f.isFile() && KEY_RE.test(key)) out.push({ owner, key, size: f.size, mtimeMs: f.mtimeMs })
		}
	}
	return out
}

export async function readTempFiles(): Promise<TempFile[]> {
	await mkdir(TMP_DIR, { recursive: true })
	const out: TempFile[] = []
	for (const name of await listDir(TMP_DIR)) {
		const f = await lstat(join(TMP_DIR, name))
		if (f.isFile()) out.push({ name, size: f.size, mtimeMs: f.mtimeMs })
	}
	return out
}

async function readDbBlobs(): Promise<DbBlob[]> {
	const { rows } = await pool.query(
		"SELECT id, owner_id, storage_key, size, created_at FROM files WHERE kind = 'file'")
	return rows.map((r) => ({ id: r.id, owner: r.owner_id, key: r.storage_key, size: Number(r.size), createdMs: new Date(r.created_at).getTime() }))
}

async function removeFile(path: string): Promise<boolean> {
	if (!insideStorage(path)) return false
	try {
		await rm(path, { force: true })
		return true
	} catch {
		return false
	}
}

// --- Répartition ---------------------------------------------------------------------
export async function storageBreakdown(trashDays: number) {
	const [{ rows }, temp] = await Promise.all([
		// « À la corbeille » = élément jeté OU contenu d'un dossier jeté (à toute profondeur)
		pool.query(
			`WITH RECURSIVE trash AS (
			   SELECT id FROM files WHERE trashed_at IS NOT NULL
			   UNION
			   SELECT f.id FROM files f JOIN trash t ON f.parent_id = t.id
			 ),
			 f AS (SELECT files.*, (trash.id IS NOT NULL) AS in_trash FROM files LEFT JOIN trash USING (id))
			 SELECT
			   coalesce(sum(size) FILTER (WHERE kind = 'file' AND NOT in_trash), 0)::bigint AS active_bytes,
			   count(*) FILTER (WHERE kind = 'file' AND NOT in_trash)::int AS active_files,
			   coalesce(sum(size) FILTER (WHERE kind = 'file' AND in_trash), 0)::bigint AS trash_bytes,
			   count(*) FILTER (WHERE kind = 'file' AND in_trash)::int AS trash_files,
			   count(DISTINCT owner_id) FILTER (WHERE in_trash)::int AS trash_owners,
			   count(*) FILTER (WHERE kind = 'folder' AND NOT in_trash)::int AS folders
			 FROM f`,
		),
		readTempFiles(),
	])
	const r = rows[0]
	const now = Date.now()
	const stale = temp.filter((t) => now - t.mtimeMs > TEMP_STALE_MS)
	return {
		active: { bytes: Number(r.active_bytes), files: r.active_files, folders: r.folders },
		trash: { bytes: Number(r.trash_bytes), files: r.trash_files, owners: r.trash_owners },
		temp: {
			bytes: temp.reduce((s, t) => s + t.size, 0),
			files: temp.length,
			staleBytes: stale.reduce((s, t) => s + t.size, 0),
			staleFiles: stale.length,
		},
		purge: await previewTrashPurge(trashDays),
	}
}

// --- Corbeilles ----------------------------------------------------------------------
// Éléments à supprimer : tout ce qui est à la corbeille depuis plus de N jours, avec le
// contenu des dossiers concernés (descendants).
const PURGE_CTE = `
	WITH RECURSIVE target AS (
		SELECT id FROM files WHERE trashed_at IS NOT NULL AND trashed_at < now() - make_interval(days => $1)
		UNION
		SELECT f.id FROM files f JOIN target t ON f.parent_id = t.id
	)`

export async function previewTrashPurge(days: number) {
	const { rows } = await pool.query(
		`${PURGE_CTE}
		 SELECT count(*)::int AS items,
		        count(*) FILTER (WHERE f.kind = 'file')::int AS files,
		        coalesce(sum(f.size) FILTER (WHERE f.kind = 'file'), 0)::bigint AS bytes,
		        count(DISTINCT f.owner_id)::int AS owners
		   FROM files f JOIN target USING (id)`,
		[days],
	)
	return { olderThanDays: days, items: rows[0].items, files: rows[0].files, bytes: Number(rows[0].bytes), owners: rows[0].owners }
}

export async function purgeTrash(days: number) {
	const client = await pool.connect()
	let deleted: { owner_id: string; storage_key: string | null; size: string; kind: string }[] = []
	try {
		await client.query('BEGIN')
		const { rows } = await client.query(
			`${PURGE_CTE}
			 DELETE FROM files f USING target WHERE f.id = target.id
			 RETURNING f.owner_id, f.storage_key, f.size, f.kind`,
			[days],
		)
		deleted = rows
		// Le quota de chaque propriétaire est libéré d'autant
		const perOwner = new Map<string, number>()
		for (const r of rows) if (r.kind === 'file') perOwner.set(r.owner_id, (perOwner.get(r.owner_id) ?? 0) + Number(r.size))
		for (const [owner, bytes] of perOwner) {
			await client.query('UPDATE users SET storage_used = GREATEST(0, storage_used - $2) WHERE id = $1', [owner, bytes])
		}
		await client.query('COMMIT')
	} catch (e) {
		await client.query('ROLLBACK')
		throw e
	} finally {
		client.release()
	}
	// Suppression des contenus APRÈS validation : un échec laisse au pire un orphelin,
	// que l'outil « Analyser et nettoyer » retrouvera.
	let unlinkFailed = 0
	for (const r of deleted) {
		if (r.kind === 'file' && r.storage_key && UUID_RE.test(r.owner_id) && KEY_RE.test(r.storage_key)) {
			await dropThumbs(r.owner_id, r.storage_key)
			if (!(await removeFile(join(BLOBS_DIR, r.owner_id, r.storage_key)))) unlinkFailed++
		}
	}
	const files = deleted.filter((r) => r.kind === 'file')
	return {
		olderThanDays: days,
		items: deleted.length,
		files: files.length,
		bytes: files.reduce((s, r) => s + Number(r.size), 0),
		owners: new Set(deleted.map((r) => r.owner_id)).size,
		unlinkFailed,
	}
}

// --- Orphelins -----------------------------------------------------------------------
export async function scanOrphans(): Promise<ScanReport> {
	const [disk, db, temp] = await Promise.all([readDiskBlobs(), readDbBlobs(), readTempFiles()])
	return diffStorage(disk, db, temp)
}

export async function cleanOrphans(removeMissing: boolean) {
	const report = await scanOrphans()
	let orphanFiles = 0
	let orphanBytes = 0
	for (const b of report.orphans) {
		if (await removeFile(join(BLOBS_DIR, b.owner, b.key))) { orphanFiles++; orphanBytes += b.size }
	}
	let tempFiles = 0
	let tempBytes = 0
	for (const t of report.staleTemp) {
		if (await removeFile(join(TMP_DIR, t.name))) { tempFiles++; tempBytes += t.size }
	}
	let missingRemoved = 0
	let missingBytes = 0
	const skippedMissing = removeMissing && report.storageLooksMissing
	if (removeMissing && !report.storageLooksMissing && report.missing.length) {
		const ids = report.missing.map((m) => m.id)
		const { rows } = await pool.query(
			"DELETE FROM files WHERE id = ANY($1::uuid[]) AND kind = 'file' RETURNING owner_id, size", [ids])
		const perOwner = new Map<string, number>()
		for (const r of rows) perOwner.set(r.owner_id, (perOwner.get(r.owner_id) ?? 0) + Number(r.size))
		for (const [owner, bytes] of perOwner) {
			await pool.query('UPDATE users SET storage_used = GREATEST(0, storage_used - $2) WHERE id = $1', [owner, bytes])
		}
		missingRemoved = rows.length
		missingBytes = rows.reduce((s, r) => s + Number(r.size), 0)
	}
	return {
		orphanFiles, orphanBytes, tempFiles, tempBytes, missingRemoved, missingBytes,
		missingFound: report.missing.length, skippedMissing,
	}
}
