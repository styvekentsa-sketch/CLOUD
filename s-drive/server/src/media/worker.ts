import { execFile } from 'node:child_process'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { setPriority } from 'node:os'
import { dirname } from 'node:path'
import sharp, { type Sharp } from 'sharp'
import type { MediaInfo, MediaKind, WorkerJob } from './engine.js'

// =============================================================================
//  Processus séparé (lancé par engine.ts) : vignettes et métadonnées des photos,
//  vidéos et musiques. Sans accès à la base ni aux secrets ; priorité basse : l'API
//  reste fluide, et un fichier piégé ou énorme n'arrête au pire que ce processus.
// =============================================================================

try { setPriority(10) } catch { /* non autorisé : sans conséquence */ }
sharp.concurrency(1)
sharp.cache(false)

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe'
// Le contenu décide du format, pas l'extension : seuls de vrais formats audio / vidéo sont ouverts
// (un fichier « .mp4 » contenant une liste de lecture pourrait sinon faire lire d'autres fichiers du serveur).
const SAFE_INPUT = [
	'-protocol_whitelist', 'file',
	'-format_whitelist', 'mov,matroska,webm,avi,mpegts,mpeg,mpegvideo,flv,asf,ogg,mp3,wav,flac,aac,aiff,amr,caf,m4v,h264',
]
const GRID = 640
const LARGE = 2048

const run = (bin: string, args: string[], timeout = 40_000) => new Promise<string>((resolve, reject) => {
	execFile(bin, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
})

/** Écrit puis renomme : jamais de vignette à moitié écrite servie à quelqu'un. */
async function save(img: Sharp, out: string): Promise<void> {
	await mkdir(dirname(out), { recursive: true })
	const tmp = `${out}.${process.pid}.tmp`
	try {
		await img.toFile(tmp)
		await rename(tmp, out)
	} catch (e) {
		await rm(tmp, { force: true })
		throw e
	}
}

const OPTS = { limitInputPixels: 120_000_000, failOn: 'none', sequentialRead: true } as const
const shrink = (img: Sharp, px: number) =>
	img.resize(px, px, { fit: 'inside', withoutEnlargement: true }).webp({ quality: px === GRID ? 76 : 84, effort: 3 })

async function isHeic(path: string): Promise<boolean> {
	const f = await open(path, 'r')
	try {
		const b = Buffer.alloc(12)
		await f.read(b, 0, 12, 0)
		return b.toString('latin1', 4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(b.toString('latin1', 8, 12))
	} finally {
		await f.close()
	}
}

/** Photo prête à être réduite, remise à l'endroit (orientation EXIF ; HEIC des iPhone décodé à part). */
async function openPhoto(path: string): Promise<{ img: () => Sharp; width: number; height: number }> {
	if (await isHeic(path)) {
		const { default: decode } = await import('heic-decode')
		const d = await decode({ buffer: await readFile(path) })
		const raw = Buffer.from(d.data.buffer, d.data.byteOffset, d.data.byteLength)
		return { img: () => sharp(raw, { raw: { width: d.width, height: d.height, channels: 4 } }), width: d.width, height: d.height }
	}
	const m = await sharp(path, OPTS).metadata()
	if (!m.format || m.format === 'svg') throw new Error('format non pris en charge')
	const turned = (m.orientation ?? 1) >= 5
	return {
		img: () => sharp(path, OPTS).rotate(),
		width: (turned ? m.height : m.width) ?? 0,
		height: (turned ? m.width : m.height) ?? 0,
	}
}

const plausible = (d: unknown): string | null => {
	const t = d instanceof Date ? d : typeof d === 'string' ? new Date(d) : null
	if (!t || Number.isNaN(t.getTime())) return null
	// Appareils non réglés (1904, 1970, 2000…) ou date future : ignorée
	return t.getTime() > Date.UTC(1990, 0, 2) && t.getTime() < Date.now() + 86400_000 ? t.toISOString() : null
}

async function photo(path: string, grid: string): Promise<MediaInfo> {
	const p = await openPhoto(path)
	await save(shrink(p.img(), GRID), grid)
	let takenAt: string | null = null
	try {
		const { default: exifr } = await import('exifr')
		const x = await exifr.parse(path, { pick: ['DateTimeOriginal', 'CreateDate'] })
		takenAt = plausible(x?.DateTimeOriginal ?? x?.CreateDate)
	} catch { /* pas d'EXIF */ }
	return { width: p.width, height: p.height, takenAt, thumb: true }
}

type Probe = {
	format?: { duration?: string; tags?: Record<string, string> }
	streams?: { codec_type?: string; width?: number; height?: number; duration?: string; tags?: Record<string, string>; disposition?: { attached_pic?: number }; side_data_list?: { rotation?: number }[] }[]
}

async function probe(path: string): Promise<Probe> {
	return JSON.parse(await run(FFPROBE, ['-v', 'error', ...SAFE_INPUT, '-print_format', 'json', '-show_format', '-show_streams', `file:${path}`], 20_000)) as Probe
}

async function frame(path: string, grid: string, before: string[], map: string): Promise<boolean> {
	const tmp = `${grid}.${process.pid}.png`
	await mkdir(dirname(grid), { recursive: true })
	try {
		await run(FFMPEG, ['-v', 'error', '-nostdin', '-y', '-threads', '1', ...before, ...SAFE_INPUT, '-i', `file:${path}`,
			'-map', map, '-an', '-sn', '-frames:v', '1', '-vf', `scale=w=${GRID}:h=${GRID}:force_original_aspect_ratio=decrease`, '-f', 'image2', '-update', '1', tmp])
		await save(shrink(sharp(tmp, OPTS), GRID), grid)
		return true
	} catch {
		return false
	} finally {
		await rm(tmp, { force: true })
	}
}

/** Étiquettes : clés insensibles à la casse (Ogg et MP3 ne s'écrivent pas pareil). */
function tag(p: Probe, name: string): string | null {
	const all = [p.format?.tags, ...(p.streams ?? []).map((s) => s.tags)]
	for (const t of all) for (const [k, v] of Object.entries(t ?? {})) {
		if (k.toLowerCase() === name && v.trim()) return v.trim().replace(/\0/g, '').slice(0, 300)
	}
	return null
}
const seconds = (p: Probe): number | null => {
	const d = Number(p.format?.duration ?? p.streams?.find((s) => s.duration)?.duration)
	return Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : null
}

async function video(path: string, grid: string): Promise<MediaInfo> {
	const p = await probe(path)
	const v = p.streams?.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
	if (!v) throw new Error('aucune image dans cette vidéo')
	const d = seconds(p)
	const turned = Math.abs(Number(v.side_data_list?.find((s) => s.rotation !== undefined)?.rotation ?? 0)) % 180 === 90
	// Image prise un peu après le début : la première est souvent noire
	const at = Math.min(3, (d ?? 0) * 0.1)
	const thumb = await frame(path, grid, at > 0.2 ? ['-ss', at.toFixed(2)] : [], '0:v:0') || await frame(path, grid, [], '0:v:0')
	return {
		width: (turned ? v.height : v.width) ?? null, height: (turned ? v.width : v.height) ?? null,
		duration: d, takenAt: plausible(tag(p, 'creation_time')), title: tag(p, 'title'), thumb,
	}
}

async function audio(path: string, grid: string): Promise<MediaInfo> {
	const p = await probe(path)
	if (!p.streams?.some((s) => s.codec_type === 'audio')) throw new Error('aucun son dans ce fichier')
	const cover = p.streams.some((s) => s.codec_type === 'video')
	return {
		duration: seconds(p), title: tag(p, 'title'), artist: tag(p, 'artist') ?? tag(p, 'album_artist'), album: tag(p, 'album'),
		thumb: cover ? await frame(path, grid, [], '0:v:0') : false,
	}
}

const INDEX: Record<MediaKind, (path: string, grid: string) => Promise<MediaInfo>> = { photo, video, audio }

process.on('message', (job: WorkerJob) => {
	void (async () => {
		try {
			let info: MediaInfo = {}
			if (job.type === 'large') await save(shrink((await openPhoto(job.path)).img(), LARGE), job.out)
			else info = await INDEX[job.kind](job.path, job.out)
			process.send?.({ id: job.id, ok: true, info })
		} catch (e) {
			process.send?.({ id: job.id, ok: false, error: String((e as Error).message ?? e).split('\n')[0].slice(0, 200) })
		}
	})()
})
// L'API s'est arrêtée : ce processus aussi
process.on('disconnect', () => process.exit(0))
