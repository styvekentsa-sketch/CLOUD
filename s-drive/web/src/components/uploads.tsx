import { useCallback, useRef, useState } from 'react'
import { api, ApiError, fileUrl, uploadFile } from '../api'
import { IconX } from './Icons'
import { useToast } from './ui'
import { setBusyCheck } from '../live'

// Envois de fichiers (Fichiers, Photos, Vidéos, Audio) : file d'attente, progression, dossiers créés au besoin.

export const STORAGE_EVENT = 'sdrive:storage'
export const storageChanged = () => window.dispatchEvent(new Event(STORAGE_EVENT))

export function downloadFile(f: { id: string; name: string }) {
	const a = document.createElement('a')
	a.href = fileUrl(f.id)
	a.download = f.name
	document.body.appendChild(a)
	a.click()
	a.remove()
}

// --- Envois -------------------------------------------------------------------------------
type Upload = { key: number; name: string; size: number; sent: number; state: 'queued' | 'sending' | 'done' | 'error' | 'cancelled'; error?: string; cancel?: () => void }
export type Job = { file: File; folder: string | null; relDir: string[] }

/** Lit un élément glissé (fichier ou dossier, récursivement) avec son chemin relatif. */
export async function readEntry(entry: FileSystemEntry, dir: string[], out: { file: File; relDir: string[] }[]): Promise<void> {
	if (entry.isFile) {
		const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej))
		out.push({ file, relDir: dir })
	} else if (entry.isDirectory) {
		const reader = (entry as FileSystemDirectoryEntry).createReader()
		const children: FileSystemEntry[] = []
		for (;;) {
			const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej))
			if (!batch.length) break
			children.push(...batch)
		}
		if (!children.length) out.push({ file: null as unknown as File, relDir: [...dir, entry.name] }) // dossier vide
		for (const c of children) await readEntry(c, [...dir, entry.name], out)
	}
}

// Envois en cours dans cet onglet : une nouvelle version de S-Drive attend qu'ils soient finis
let activeUploads = 0
setBusyCheck(() => activeUploads > 0)

export function useUploads(onFileDone: () => void) {
	const [uploads, setUploads] = useState<Upload[]>([])
	const queue = useRef<(Job & { key: number })[]>([])
	const running = useRef(false)
	const nextKey = useRef(1)
	const folderCache = useRef(new Map<string, string | null>())
	const toast = useToast()

	const patch = (key: number, p: Partial<Upload>) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, ...p } : x)))

	/** Crée (ou retrouve) la suite de dossiers relDir sous `base`. */
	const ensureFolders = useCallback(async (base: string | null, relDir: string[]): Promise<string | null> => {
		let parent = base
		for (let i = 0; i < relDir.length; i++) {
			const cacheKey = `${base ?? 'root'}/${relDir.slice(0, i + 1).join('/')}`
			if (folderCache.current.has(cacheKey)) { parent = folderCache.current.get(cacheKey)!; continue }
			try {
				parent = (await api.createFolder(parent, relDir[i])).id
			} catch (e) {
				if (!(e instanceof ApiError && e.status === 409)) throw e
				const existing = (await api.listFolder(parent)).items.find((x) => x.kind === 'folder' && x.name.toLowerCase() === relDir[i].toLowerCase())
				if (!existing) throw e
				parent = existing.id
			}
			folderCache.current.set(cacheKey, parent)
		}
		return parent
	}, [])

	const pump = useCallback(async () => {
		if (running.current) return
		running.current = true
		activeUploads++
		while (queue.current.length) {
			const job = queue.current.shift()!
			try {
				const folder = await ensureFolders(job.folder, job.relDir)
				if (!job.file) { onFileDone(); continue } // dossier vide : seulement créé
				const up = uploadFile(folder, job.file, (sent) => patch(job.key, { sent }))
				patch(job.key, { state: 'sending', cancel: up.cancel })
				await up.done
				patch(job.key, { state: 'done', sent: job.file.size, cancel: undefined })
				onFileDone()
			} catch (e) {
				const msg = e instanceof ApiError ? e.message : 'L’envoi a échoué.'
				patch(job.key, { state: e instanceof ApiError && e.code === 'aborted' ? 'cancelled' : 'error', error: msg, cancel: undefined })
				if (e instanceof ApiError && (e.code === 'quota_exceeded')) {
					toast(msg, 'critical')
					// Plus de place : inutile d'essayer les fichiers suivants
					for (const j of queue.current.splice(0)) patch(j.key, { state: 'cancelled', error: 'Espace insuffisant.' })
				}
			}
		}
		running.current = false
		activeUploads--
		folderCache.current.clear()
		storageChanged()
	}, [ensureFolders, onFileDone, toast])

	const add = useCallback((jobs: Job[]) => {
		const withKeys = jobs.map((j) => ({ ...j, key: nextKey.current++ }))
		setUploads((u) => [...u.filter((x) => x.state === 'sending' || x.state === 'queued'), ...withKeys.filter((j) => j.file).map((j) => ({
			key: j.key, name: [...j.relDir, j.file.name].join('/'), size: j.file.size, sent: 0, state: 'queued' as const,
		}))])
		queue.current.push(...withKeys)
		void pump()
	}, [pump])

	const cancelAll = () => {
		for (const j of queue.current.splice(0)) patch(j.key, { state: 'cancelled' })
		uploads.forEach((u) => u.cancel?.())
	}
	const clear = () => setUploads((u) => u.filter((x) => x.state === 'sending' || x.state === 'queued'))
	return { uploads, add, cancelAll, clear }
}

export function UploadPanel({ uploads, onCancelAll, onClose }: { uploads: Upload[]; onCancelAll: () => void; onClose: () => void }) {
	if (!uploads.length) return null
	const active = uploads.filter((u) => u.state === 'sending' || u.state === 'queued')
	const total = uploads.reduce((s, u) => s + u.size, 0)
	const sent = uploads.reduce((s, u) => s + (u.state === 'done' ? u.size : u.sent), 0)
	const failed = uploads.filter((u) => u.state === 'error').length
	return (
		<aside className="upload-panel" aria-live="polite" aria-label="Envois en cours">
			<header>
				<strong>{active.length ? `Envoi de ${active.length} fichier${active.length > 1 ? 's' : ''}…` : failed ? `${failed} envoi${failed > 1 ? 's' : ''} en échec` : 'Envois terminés'}</strong>
				{active.length
					? <button type="button" className="btn btn-ghost btn-small" onClick={onCancelAll}>Tout annuler</button>
					: <button type="button" className="icon-btn" aria-label="Fermer" onClick={onClose}><IconX size={18} /></button>}
			</header>
			{active.length > 0 && (
				<div className="meter upload-total" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((sent / Math.max(1, total)) * 100)}>
					<span style={{ width: `${(sent / Math.max(1, total)) * 100}%` }} />
				</div>
			)}
			<ul>
				{uploads.slice(-50).reverse().map((u) => (
					<li key={u.key} className={`upload-row upload-row--${u.state}`}>
						<span className="upload-name" title={u.name}>{u.name}</span>
						<span className="upload-state">
							{u.state === 'sending' && `${Math.round((u.sent / Math.max(1, u.size)) * 100)} %`}
							{u.state === 'queued' && 'En attente'}
							{u.state === 'done' && 'Envoyé'}
							{u.state === 'cancelled' && (u.error ?? 'Annulé')}
							{u.state === 'error' && <span title={u.error}>Échec</span>}
						</span>
						{u.state === 'error' && <span className="upload-error">{u.error}</span>}
					</li>
				))}
			</ul>
		</aside>
	)
}
