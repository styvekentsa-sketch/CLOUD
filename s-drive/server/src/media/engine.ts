import { fork, type ChildProcess } from 'node:child_process'
import { access, readdir, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from '../config.js'
import { pool } from '../db.js'
import { addChangeListener } from '../storage/changes.js'
import { KEY_RE, THUMBS_DIR, UUID_RE, blobPath, thumbPath } from '../storage/layout.js'
import { toUser } from '../security/live.js'

// =============================================================================
//  Médiathèque : analyse en arrière-plan des photos, vidéos et musiques (table media),
//  une à la fois, dans un processus séparé (worker.ts). Un fichier est analysé une seule
//  fois par contenu : remplacé ou renommé avec un autre type, il l'est de nouveau.
// =============================================================================

export type MediaKind = 'photo' | 'video' | 'audio'
export type MediaInfo = {
	width?: number | null; height?: number | null; duration?: number | null; takenAt?: string | null
	title?: string | null; artist?: string | null; album?: string | null; thumb?: boolean
}
export type WorkerJob = { id: number; type: 'index'; kind: MediaKind; path: string; out: string } | { id: number; type: 'large'; path: string; out: string }
type Reply = { id: number; ok: true; info: MediaInfo } | { id: number; ok: false; error: string }

const JOB_TIMEOUT = 90_000
const IDLE_STOP = 60_000

export function kindOf(mime: string | null): MediaKind | null {
	if (!mime) return null
	if (/^image\/(?!svg|x-icon|vnd\.)/.test(mime)) return 'photo'
	if (mime.startsWith('video/')) return 'video'
	return mime.startsWith('audio/') ? 'audio' : null
}
/** Même règle que kindOf(), en SQL (alias f). */
export const MEDIA_SQL: Record<MediaKind, string> = {
	photo: "(f.mime LIKE 'image/%' AND f.mime NOT LIKE 'image/svg%' AND f.mime NOT LIKE 'image/x-icon%' AND f.mime NOT LIKE 'image/vnd.%')",
	video: "f.mime LIKE 'video/%'",
	audio: "f.mime LIKE 'audio/%'",
}

// --- Processus de travail -------------------------------------------------------------
let child: ChildProcess | null = null
let idle: NodeJS.Timeout | null = null
let nextId = 1
let stopped = false

function worker(): ChildProcess {
	if (child) return child
	// Environnement minimal : ni base de données, ni mots de passe
	// TZ : les appareils photo notent l'heure locale, sans fuseau
	const env: NodeJS.ProcessEnv = { TZ: config.timezone }
	for (const k of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'FFMPEG_PATH', 'FFPROBE_PATH']) if (process.env[k]) env[k] = process.env[k]
	const file = fileURLToPath(new URL(`./worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url))
	const c = fork(file, [], { env, execArgv: [...process.execArgv, '--max-old-space-size=384'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
	c.on('exit', () => { if (child === c) child = null })
	c.on('error', (e) => console.error('[media]', e.message))
	return (child = c)
}

function send(job: WorkerJob): Promise<MediaInfo> {
	if (idle) clearTimeout(idle)
	return new Promise<MediaInfo>((resolve, reject) => {
		const c = worker()
		const finish = (fn: () => void) => {
			clearTimeout(timer)
			c.off('message', onMessage)
			c.off('exit', onExit)
			// Mémoire rendue au système quand il n'y a plus rien à faire
			idle = setTimeout(() => child?.kill(), IDLE_STOP)
			idle.unref()
			fn()
		}
		const onMessage = (m: Reply) => {
			if (m.id !== job.id) return
			finish(() => (m.ok ? resolve(m.info) : reject(new Error(m.error))))
		}
		const onExit = () => finish(() => reject(new Error('analyse interrompue')))
		const timer = setTimeout(() => { c.kill('SIGKILL') }, JOB_TIMEOUT)
		c.on('message', onMessage)
		c.on('exit', onExit)
		c.send(job)
	})
}

// Une tâche à la fois ; les grandes vues demandées par quelqu'un passent avant l'analyse de fond
type Task = { run: () => Promise<void>; urgent: boolean }
const queue: Task[] = []
let busy = false
async function drain(): Promise<void> {
	if (busy) return
	busy = true
	try {
		for (let t = queue.shift(); t; t = queue.shift()) await t.run()
	} finally {
		busy = false
	}
}
function schedule<T>(job: () => Promise<T>, urgent: boolean): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const task: Task = { urgent, run: () => job().then(resolve, reject) }
		if (urgent) queue.splice(queue.findIndex((t) => !t.urgent) === -1 ? queue.length : queue.findIndex((t) => !t.urgent), 0, task)
		else queue.push(task)
		void drain()
	})
}

const exists = (p: string) => access(p).then(() => true, () => false)

/** Vue plein écran d'une photo (2048 px), produite à la première demande. null = impossible. */
const pendingLarge = new Map<string, Promise<string | null>>()
export async function largeView(ownerId: string, key: string): Promise<string | null> {
	const out = thumbPath(ownerId, key, 'large')
	if (await exists(out)) return out
	const known = pendingLarge.get(out)
	if (known) return known
	const p = schedule(() => send({ id: nextId++, type: 'large', path: blobPath(ownerId, key), out }), true)
		.then(() => out, () => null)
		.finally(() => pendingLarge.delete(out))
	pendingLarge.set(out, p)
	return p
}

// --- Analyse de fond ------------------------------------------------------------------
type Todo = { id: string; owner_id: string; storage_key: string; mime: string }
async function next(): Promise<Todo | null> {
	const { rows } = await pool.query<Todo>(
		`SELECT f.id, f.owner_id, f.storage_key, f.mime FROM files f LEFT JOIN media m ON m.file_id = f.id
		  WHERE f.kind = 'file' AND (${Object.values(MEDIA_SQL).join(' OR ')})
		    AND (m.file_id IS NULL OR m.storage_key <> f.storage_key OR m.mime <> f.mime)
		  ORDER BY f.created_at DESC LIMIT 1`,
	)
	return rows[0] ?? null
}

async function indexOne(t: Todo): Promise<void> {
	const kind = kindOf(t.mime)!
	// Marqué avant de commencer : un fichier qui ferait tomber le serveur n'est pas repris en boucle
	await pool.query(
		`INSERT INTO media (file_id, storage_key, mime, status) VALUES ($1, $2, $3, 'working')
		 ON CONFLICT (file_id) DO UPDATE SET storage_key = $2, mime = $3, status = 'working', has_thumb = false, error = NULL,
		   taken_at = NULL, width = NULL, height = NULL, duration = NULL, title = NULL, artist = NULL, album = NULL`,
		[t.id, t.storage_key, t.mime],
	)
	try {
		const i = await send({ id: nextId++, type: 'index', kind, path: blobPath(t.owner_id, t.storage_key), out: thumbPath(t.owner_id, t.storage_key, 'grid') })
		await pool.query(
			`UPDATE media SET status = 'ready', taken_at = $3, width = $4, height = $5, duration = $6, title = $7, artist = $8, album = $9, has_thumb = $10, indexed_at = now()
			  WHERE file_id = $1 AND storage_key = $2`,
			[t.id, t.storage_key, i.takenAt ?? null, i.width ?? null, i.height ?? null, i.duration ?? null, i.title ?? null, i.artist ?? null, i.album ?? null, i.thumb === true],
		)
	} catch (e) {
		await pool.query(`UPDATE media SET status = 'failed', error = $3, indexed_at = now() WHERE file_id = $1 AND storage_key = $2`,
			[t.id, t.storage_key, (e as Error).message.slice(0, 200)])
	}
	// Temps réel : la vignette (ou la durée) apparaît dans Photos / Vidéos / Audio
	toUser(t.owner_id, 'media')
}

let indexing = false
let again = false
/** Lance (ou prolonge) l'analyse de ce qui ne l'est pas encore. */
export async function kickIndex(): Promise<void> {
	if (indexing) { again = true; return }
	indexing = true
	try {
		do {
			again = false
			for (let t = await next(); t && !stopped; t = await next()) {
				const todo = t
				await schedule(() => indexOne(todo), false)
			}
		} while (again && !stopped)
	} catch (e) {
		if (!stopped) console.error('[media]', (e as Error).message)
	} finally {
		indexing = false
	}
}

// --- Vignettes inutiles -----------------------------------------------------------------
export async function dropThumbs(ownerId: string, key: string): Promise<void> {
	for (const size of ['grid', 'large'] as const) await rm(thumbPath(ownerId, key, size), { force: true }).catch(() => {})
}

/** Vignettes sans fichier correspondant (compte supprimé, corbeille purgée…) et restes d'écriture. */
export async function sweepThumbs(): Promise<number> {
	let removed = 0
	for (const owner of await readdir(THUMBS_DIR).catch(() => [] as string[])) {
		if (!UUID_RE.test(owner)) continue
		const names = await readdir(join(THUMBS_DIR, owner)).catch(() => [] as string[])
		const { rows } = await pool.query<{ storage_key: string }>('SELECT storage_key FROM files WHERE owner_id = $1 AND storage_key IS NOT NULL', [owner])
		const live = new Set(rows.map((r) => r.storage_key))
		for (const n of names) {
			const key = n.split('.')[0]
			if (!KEY_RE.test(key) || live.has(key)) continue
			await rm(join(THUMBS_DIR, owner, n), { force: true }).catch(() => {})
			removed++
		}
	}
	return removed
}

export async function startMedia(): Promise<void> {
	// Analyse interrompue par un arrêt : ce fichier est peut-être en cause, on ne le reprend pas
	await pool.query(`UPDATE media SET status = 'failed', error = 'analyse interrompue' WHERE status = 'working'`)
	addChangeListener({
		wants: async () => true,
		handle: async (c) => { if (c.item.kind === 'folder' || kindOf(c.item.mime)) void kickIndex() },
	})
	setInterval(() => void kickIndex(), 5 * 60_000).unref()
	setInterval(() => void sweepThumbs().catch((e) => console.error('[media]', e.message)), 6 * 3600_000).unref()
	void kickIndex()
}
export function stopMedia(): void {
	stopped = true
	child?.kill()
}
