import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from 'react'
import { NavLink, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { api, ApiError, fileUrl, uploadFile, type FileItem } from '../api'
import { AppShell, Soon } from '../components/AppShell'
import { Field } from '../components/Guest'
import {
	IconAudio, IconChevronLeft, IconChevronRight, IconClock, IconDownload, IconEdit, IconEye, IconFile, IconFolder, IconFolderPlus,
	IconMore, IconMove, IconPhoto, IconPie, IconPlus, IconRefresh, IconRestore, IconShare, IconStar, IconTag,
	IconTrash, IconTree, IconUpload, IconUser, IconVideo, IconX,
} from '../components/Icons'
import { StorageBar } from '../components/Storage'
import { ActionMenu, Dialog, useToast, type MenuAction } from '../components/ui'
import { ago, bytes, dateTime } from '../format'

// =============================================================================
//  « Fichiers » : navigation dans les dossiers, envoi (bouton ou glisser-déposer,
//  dossiers compris), téléchargement, aperçu, renommage, déplacement, corbeille.
// =============================================================================

const FILES_NAV = [
	{ to: '/fichiers', label: 'Tous les fichiers', Icon: IconFolder, end: true },
	{ to: '/fichiers/personnels', label: 'Fichiers personnels', Icon: IconUser },
	{ to: '/fichiers/recents', label: 'Récents', Icon: IconClock },
	{ to: '/fichiers/favoris', label: 'Favoris', Icon: IconStar },
	{ to: '/fichiers/partages', label: 'Partages', Icon: IconShare },
	{ to: '/fichiers/etiquettes', label: 'Étiquettes', Icon: IconTag },
	{ to: '/fichiers/arborescence', label: 'Arborescence des dossiers', Icon: IconTree },
]

export const FILES_SUBPAGES = FILES_NAV.slice(1).map((n) => ({ path: n.to, title: n.label }))
	.concat({ path: '/fichiers/corbeille', title: 'Fichiers supprimés' })

const STORAGE_EVENT = 'sdrive:storage'
const storageChanged = () => window.dispatchEvent(new Event(STORAGE_EVENT))

function FilesNavigation() {
	const navigate = useNavigate()
	const [params] = useSearchParams()
	const [q, setQ] = useState(params.get('q') ?? '')
	const submit = (e: FormEvent) => {
		e.preventDefault()
		const v = q.trim()
		navigate(v ? `/fichiers?q=${encodeURIComponent(v)}` : '/fichiers')
	}
	return (
		<>
			<form role="search" onSubmit={submit}>
				<input className="nav-search" type="search" placeholder="Rechercher ici …" aria-label="Rechercher dans les fichiers"
					value={q} onChange={(e) => setQ(e.target.value)} />
			</form>
			<ul className="nav-list">
				{FILES_NAV.map(({ to, label, Icon, end }) => (
					<li key={to}>
						<NavLink to={to} end={end} className={({ isActive }) => `nav-entry${isActive ? ' is-active' : ''}`}>
							<Icon /> <span>{label}</span>
						</NavLink>
					</li>
				))}
			</ul>
			<ul className="nav-list nav-list--bottom">
				<li><NavLink to="/fichiers/corbeille" className={({ isActive }) => `nav-entry${isActive ? ' is-active' : ''}`}><IconTrash /> <span>Fichiers supprimés</span></NavLink></li>
				<li><MyStorage /></li>
			</ul>
		</>
	)
}

/** Espace de l'utilisateur, en bas de la navigation (mis à jour après chaque envoi / suppression). */
function MyStorage() {
	const [s, setS] = useState<{ used: number; quota: number | null } | null>(null)
	useEffect(() => {
		const load = () => api.myStorage().then(setS).catch(() => setS(null))
		void load()
		window.addEventListener(STORAGE_EVENT, load)
		return () => window.removeEventListener(STORAGE_EVENT, load)
	}, [])
	return (
		<div className="nav-entry nav-entry--static nav-storage">
			<IconPie />
			{s ? <StorageBar used={s.used} quota={s.quota} compact /> : <span>Stockage…</span>}
		</div>
	)
}

// --- Icônes par type ------------------------------------------------------------------
function KindIcon({ item, size = 22 }: { item: FileItem; size?: number }) {
	if (item.kind === 'folder') return <span className="ficon ficon--folder"><IconFolder size={size} /></span>
	const m = item.mime ?? ''
	if (m.startsWith('image/')) return <span className="ficon ficon--image"><IconPhoto size={size} /></span>
	if (m.startsWith('video/')) return <span className="ficon ficon--video"><IconVideo size={size} /></span>
	if (m.startsWith('audio/')) return <span className="ficon ficon--audio"><IconAudio size={size} /></span>
	return <span className="ficon"><IconFile size={size} /></span>
}

const PREVIEWABLE = /^(image\/(jpeg|png|gif|webp|avif|bmp)|video\/(mp4|webm)|audio\/|application\/pdf|text\/plain)/
const canPreview = (f: FileItem) => f.kind === 'file' && PREVIEWABLE.test(f.mime ?? '')

function download(f: FileItem) {
	const a = document.createElement('a')
	a.href = fileUrl(f.id)
	a.download = f.name
	document.body.appendChild(a)
	a.click()
	a.remove()
}

// --- Envois -------------------------------------------------------------------------------
type Upload = { key: number; name: string; size: number; sent: number; state: 'queued' | 'sending' | 'done' | 'error' | 'cancelled'; error?: string; cancel?: () => void }
type Job = { file: File; folder: string | null; relDir: string[] }

/** Lit un élément glissé (fichier ou dossier, récursivement) avec son chemin relatif. */
async function readEntry(entry: FileSystemEntry, dir: string[], out: { file: File; relDir: string[] }[]): Promise<void> {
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

function useUploads(onFileDone: () => void) {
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

function UploadPanel({ uploads, onCancelAll, onClose }: { uploads: Upload[]; onCancelAll: () => void; onClose: () => void }) {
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

// --- Dialogues -------------------------------------------------------------------------------
function NameDialog({ open, title, initial, confirm, onSubmit, onClose }: {
	open: boolean; title: string; initial: string; confirm: string
	onSubmit: (name: string) => Promise<void>; onClose: () => void
}) {
	const [name, setName] = useState(initial)
	const [error, setError] = useState('')
	const [busy, setBusy] = useState(false)
	const inputId = `name-${title.replace(/\W+/g, '-').toLowerCase()}`
	useEffect(() => {
		if (!open) return
		setName(initial)
		setError('')
		// Sélectionne le nom sans l'extension, comme l'Explorateur et le Finder
		setTimeout(() => {
			const el = document.getElementById(inputId) as HTMLInputElement | null
			if (!el) return
			el.focus()
			const dot = initial.lastIndexOf('.')
			el.setSelectionRange(0, dot > 0 ? dot : initial.length)
		}, 30)
	}, [open, initial, inputId])
	const submit = async (e: FormEvent) => {
		e.preventDefault()
		setBusy(true)
		setError('')
		try {
			await onSubmit(name)
			onClose()
		} catch (err) {
			setError(err instanceof ApiError ? (err.fields.name ?? err.message) : 'Opération impossible.')
		} finally {
			setBusy(false)
		}
	}
	return (
		<Dialog open={open} onClose={onClose} title={title}>
			<form onSubmit={submit} noValidate className="name-form">
				<Field id={inputId} label="Nom" value={name} onChange={(e) => setName(e.target.value)} error={error || undefined} maxLength={255} />
				<div className="pw-actions">
					<button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
					<button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? '…' : confirm}</button>
				</div>
			</form>
		</Dialog>
	)
}

/** Choix d'un dossier de destination (navigation dans l'arborescence). */
function MoveDialog({ item, onClose, onMoved }: { item: FileItem | null; onClose: () => void; onMoved: () => void }) {
	const [at, setAt] = useState<string | null>(null)
	const [listing, setListing] = useState<{ path: { id: string; name: string }[]; folders: FileItem[] } | null>(null)
	const [error, setError] = useState('')
	const [busy, setBusy] = useState(false)
	const toast = useToast()
	useEffect(() => { if (item) { setAt(item.parentId); setError('') } }, [item])
	useEffect(() => {
		if (!item) return
		setListing(null)
		api.listFolder(at)
			.then((l) => setListing({ path: l.path, folders: l.items.filter((x) => x.kind === 'folder' && x.id !== item.id) }))
			.catch(() => setListing({ path: [], folders: [] }))
	}, [at, item])
	const move = async () => {
		if (!item) return
		setBusy(true)
		setError('')
		try {
			await api.updateFile(item.id, { parentId: at })
			toast(`« ${item.name} » déplacé.`)
			onMoved()
			onClose()
		} catch (e) {
			setError(e instanceof ApiError ? e.message : 'Déplacement impossible.')
		} finally {
			setBusy(false)
		}
	}
	return (
		<Dialog open={!!item} onClose={onClose} title={item ? `Déplacer « ${item.name} »` : 'Déplacer'}
			footer={<>
				<button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
				<button type="button" className="btn btn-primary" onClick={move} disabled={busy || !item || at === item.parentId}>
					<IconMove size={18} /> Déplacer ici
				</button>
			</>}>
			<nav className="move-path" aria-label="Emplacement">
				<button type="button" className="crumb" onClick={() => setAt(null)}>Tous les fichiers</button>
				{listing?.path.map((p) => (
					<span key={p.id} className="crumb-sep"><IconChevronRight size={14} />
						<button type="button" className="crumb" onClick={() => setAt(p.id)}>{p.name}</button></span>
				))}
			</nav>
			<ul className="move-list">
				{!listing ? <li className="muted">Chargement…</li>
					: listing.folders.length === 0 ? <li className="muted">Aucun sous-dossier ici.</li>
						: listing.folders.map((f) => (
							<li key={f.id}><button type="button" onClick={() => setAt(f.id)}><IconFolder size={20} /> <span>{f.name}</span> <IconChevronRight size={16} /></button></li>
						))}
			</ul>
			{error && <p className="form-error" role="alert">{error}</p>}
		</Dialog>
	)
}

function ConfirmDialog({ open, title, text, confirm, onConfirm, onClose }: {
	open: boolean; title: string; text: ReactNode; confirm: string; onConfirm: () => Promise<void>; onClose: () => void
}) {
	const [busy, setBusy] = useState(false)
	return (
		<Dialog open={open} onClose={onClose} title={title}
			footer={<>
				<button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
				<button type="button" className="btn btn-danger" disabled={busy}
					onClick={async () => { setBusy(true); try { await onConfirm() } finally { setBusy(false); onClose() } }}>{confirm}</button>
			</>}>
			<p>{text}</p>
		</Dialog>
	)
}

// --- Liste ------------------------------------------------------------------------------------
function FileRows({ items, onOpen, actions, extra }: {
	items: FileItem[]
	onOpen: (f: FileItem) => void
	actions: (f: FileItem) => MenuAction[]
	extra?: { label: string; render: (f: FileItem) => ReactNode }
}) {
	return (
		<table className="files-table files-table--rows">
			<thead>
				<tr>
					<th>Nom</th>
					{extra && <th className="num col-extra">{extra.label}</th>}
					<th className="num">Taille</th>
					<th className="num">Modifié</th>
					<th className="col-actions"><span className="sr-only">Actions</span></th>
				</tr>
			</thead>
			<tbody>
				{items.map((f) => (
					<tr key={f.id} onDoubleClick={() => onOpen(f)}>
						<td className="col-name">
							<button type="button" className="file-link" onClick={() => onOpen(f)} title={f.name}>
								<KindIcon item={f} />
								<span className="file-text">
									<span className="file-name">{f.name}</span>
									{/* Téléphone : taille et date sous le nom (les colonnes sont masquées) */}
									<span className="file-meta">
										{f.kind === 'folder' ? 'Dossier' : bytes(f.size)} · {extra ? extra.render(f) : ago(f.updatedAt)}
									</span>
								</span>
							</button>
						</td>
						{extra && <td className="num col-extra">{extra.render(f)}</td>}
						<td className="num">{f.kind === 'folder' ? '—' : bytes(f.size)}</td>
						<td className="num" title={dateTime(f.updatedAt)}>{ago(f.updatedAt)}</td>
						<td className="col-actions"><ActionMenu label={`Actions pour ${f.name}`} trigger={<IconMore />} actions={actions(f)} /></td>
					</tr>
				))}
			</tbody>
		</table>
	)
}

// --- Page ------------------------------------------------------------------------------------
type Mode = 'folder' | 'recent' | 'trash' | 'search' | 'soon'

function modeFor(pathname: string, q: string | null): Mode {
	if (q) return 'search'
	if (pathname === '/fichiers' || pathname === '/fichiers/personnels') return 'folder'
	if (pathname === '/fichiers/recents') return 'recent'
	if (pathname === '/fichiers/corbeille') return 'trash'
	return 'soon'
}

export function Files({ title = 'Tous les fichiers' }: { title?: string }) {
	const { pathname } = useLocation()
	const [params, setParams] = useSearchParams()
	const q = params.get('q')
	const folderId = params.get('dossier')
	const mode = modeFor(pathname, q)
	const toast = useToast()
	const navigate = useNavigate()

	const [items, setItems] = useState<FileItem[] | null>(null)
	const [path, setPath] = useState<{ id: string; name: string }[]>([])
	const [loadError, setLoadError] = useState('')
	const [tick, setTick] = useState(0)
	const reload = useCallback(() => setTick((t) => t + 1), [])

	const [renaming, setRenaming] = useState<FileItem | null>(null)
	const [creating, setCreating] = useState(false)
	const [moving, setMoving] = useState<FileItem | null>(null)
	const [confirm, setConfirm] = useState<{ title: string; text: ReactNode; confirm: string; run: () => Promise<void> } | null>(null)
	const [dragging, setDragging] = useState(false)
	const dragDepth = useRef(0)
	const picker = useRef<HTMLInputElement>(null)
	const folderPicker = useRef<HTMLInputElement>(null)

	const { uploads, add, cancelAll, clear } = useUploads(reload)

	const openFolder = useCallback((id: string | null) => {
		setParams(id ? { dossier: id } : {})
	}, [setParams])

	useEffect(() => {
		if (mode === 'soon') return
		let gone = false
		setLoadError('')
		const load = mode === 'folder' ? api.listFolder(folderId).then((l) => { if (!gone) setPath(l.path); return l.items })
			: mode === 'recent' ? api.recentFiles().then((r) => r.items)
				: mode === 'trash' ? api.trash().then((r) => r.items)
					: api.searchFiles(q ?? '').then((r) => r.items)
		load.then((list) => { if (!gone) setItems(list) })
			.catch((e) => {
				if (gone) return
				if (e instanceof ApiError && e.status === 404 && mode === 'folder') { toast('Ce dossier n’existe plus.', 'critical'); openFolder(null); return }
				setLoadError(e instanceof ApiError ? e.message : 'Chargement impossible.')
				setItems([])
			})
		return () => { gone = true }
	}, [mode, folderId, q, tick, toast, openFolder])

	useEffect(() => { setItems(null) }, [mode, folderId, q])

	const open = (f: FileItem) => {
		if (f.kind === 'folder') {
			if (mode === 'trash') return
			if (pathname !== '/fichiers') navigate(`/fichiers?dossier=${f.id}`)
			else openFolder(f.id)
		} else if (mode !== 'trash') {
			if (canPreview(f)) window.open(fileUrl(f.id, true), '_blank', 'noopener')
			else download(f)
		}
	}

	const trash = async (f: FileItem) => {
		try {
			await api.trashFile(f.id)
			toast(`« ${f.name} » a été mis à la corbeille.`)
			reload()
		} catch (e) {
			toast(e instanceof ApiError ? e.message : 'Suppression impossible.', 'critical')
		}
	}

	const liveActions = (f: FileItem): MenuAction[] => [
		...(f.kind === 'folder'
			? [{ label: 'Ouvrir', icon: <IconFolder size={18} />, onSelect: () => open(f) }]
			: [
				...(canPreview(f) ? [{ label: 'Aperçu', icon: <IconEye size={18} />, onSelect: () => window.open(fileUrl(f.id, true), '_blank', 'noopener') }] : []),
				{ label: 'Télécharger', icon: <IconDownload size={18} />, onSelect: () => download(f) },
			]),
		'separator',
		{ label: 'Renommer', icon: <IconEdit size={18} />, onSelect: () => setRenaming(f) },
		{ label: 'Déplacer', icon: <IconMove size={18} />, onSelect: () => setMoving(f) },
		'separator',
		{ label: 'Supprimer', icon: <IconTrash size={18} />, danger: true, onSelect: () => trash(f) },
	]

	const trashActions = (f: FileItem): MenuAction[] => [
		{
			label: 'Restaurer', icon: <IconRestore size={18} />, onSelect: async () => {
				try {
					const r = await api.restoreFile(f.id)
					toast(r.name !== f.name ? `Restauré sous le nom « ${r.name} ».` : `« ${f.name} » a été restauré.`)
					reload()
				} catch (e) { toast(e instanceof ApiError ? e.message : 'Restauration impossible.', 'critical') }
			},
		},
		'separator',
		{
			label: 'Supprimer définitivement', icon: <IconTrash size={18} />, danger: true, onSelect: () => setConfirm({
				title: 'Supprimer définitivement ?',
				text: <>« {f.name} »{f.kind === 'folder' ? ' et tout son contenu' : ''} sera effacé du serveur. Cette action est irréversible.</>,
				confirm: 'Supprimer définitivement',
				run: async () => {
					const r = await api.deleteForever(f.id)
					toast(`Supprimé définitivement (${bytes(r.bytes)} libérés).`)
					storageChanged()
					reload()
				},
			}),
		},
	]

	// --- Envoi : bouton, sélection de dossier, glisser-déposer ---
	const enqueueFiles = (files: FileList | null, keepPaths = false) => {
		if (!files?.length) return
		add([...files].map((file) => ({
			file,
			folder: folderId,
			relDir: keepPaths && file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(0, -1) : [],
		})))
	}
	const onDrop = async (e: DragEvent) => {
		e.preventDefault()
		dragDepth.current = 0
		setDragging(false)
		if (mode !== 'folder') return
		const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter((x): x is FileSystemEntry => !!x)
		if (entries.length) {
			const out: { file: File; relDir: string[] }[] = []
			for (const en of entries) await readEntry(en, [], out)
			add(out.map((o) => ({ ...o, folder: folderId })))
		} else {
			enqueueFiles(e.dataTransfer.files)
		}
	}
	const dragProps = mode === 'folder' ? {
		onDragEnter: (e: DragEvent) => { if (e.dataTransfer.types.includes('Files')) { dragDepth.current++; setDragging(true) } },
		onDragLeave: () => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false) },
		onDragOver: (e: DragEvent) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() },
		onDrop,
	} : {}

	const newActions: MenuAction[] = [
		{ label: 'Envoyer des fichiers', icon: <IconUpload size={20} />, onSelect: () => picker.current?.click() },
		{ label: 'Envoyer un dossier', icon: <IconUpload size={20} />, onSelect: () => folderPicker.current?.click() },
		'separator',
		{ label: 'Nouveau dossier', icon: <IconFolderPlus size={20} />, onSelect: () => setCreating(true) },
	]

	const heading = mode === 'search' ? `Résultats pour « ${q} »` : mode === 'folder' && path.length ? path[path.length - 1].name : title

	return (
		<AppShell navigation={<FilesNavigation />}>
			<div className={`files-area${dragging ? ' is-dragging' : ''}`} {...dragProps}>
				<div className="files-toolbar">
					{mode === 'folder' && path.length > 0 && (
						<button type="button" className="icon-btn files-back" aria-label="Dossier parent"
							onClick={() => openFolder(path.length > 1 ? path[path.length - 2].id : null)}>
							<IconChevronLeft size={22} />
						</button>
					)}
					{mode === 'folder' ? (
						<nav className="files-breadcrumb" aria-label="Emplacement">
							<button type="button" className="crumb crumb--root" onClick={() => openFolder(null)} aria-label={title}><IconFolder /> <span>{title}</span></button>
							{path.map((p, i) => (
								<span key={p.id} className="crumb-sep"><IconChevronRight size={14} />
									{i === path.length - 1 ? <strong className="crumb crumb--current">{p.name}</strong>
										: <button type="button" className="crumb" onClick={() => openFolder(p.id)}>{p.name}</button>}
								</span>
							))}
						</nav>
					) : (
						<span className="files-breadcrumb"><IconFolder /> {heading}</span>
					)}
					{mode === 'folder' && (
						<div className="files-new">
							<ActionMenu label="Nouveau" trigger={<span className="btn btn-secondary btn-like"><IconPlus size={18} /> <span className="btn-label">Nouveau</span></span>} actions={newActions} />
						</div>
					)}
					{mode === 'trash' && items && items.length > 0 && (
						<button type="button" className="btn btn-secondary" onClick={() => setConfirm({
							title: 'Vider la corbeille ?',
							text: `Les ${items.length} élément${items.length > 1 ? 's' : ''} de la corbeille (et leur contenu) seront effacés définitivement.`,
							confirm: 'Vider la corbeille',
							run: async () => {
								const r = await api.emptyTrash()
								toast(`Corbeille vidée (${bytes(r.bytes)} libérés).`)
								storageChanged()
								reload()
							},
						})}><IconTrash size={18} /> Vider la corbeille</button>
					)}
					<button type="button" className="header-btn files-view" onClick={reload} aria-label="Actualiser"><IconRefresh /></button>
				</div>

				<input ref={picker} type="file" multiple hidden onChange={(e) => { enqueueFiles(e.target.files); e.target.value = '' }} />
				<input ref={folderPicker} type="file" hidden {...{ webkitdirectory: '', directory: '' }}
					onChange={(e) => { enqueueFiles(e.target.files, true); e.target.value = '' }} />

				{mode === 'soon' ? (
					<Soon Icon={IconFolder} title={title} text="Cette vue arrive dans une prochaine version de S-Drive. Vos fichiers sont dans « Tous les fichiers »." />
				) : items === null ? (
					<p className="muted files-loading">Chargement…</p>
				) : loadError ? (
					<p className="form-error files-loading" role="alert">{loadError}</p>
				) : items.length === 0 ? (
					mode === 'folder' ? (
						<div className="empty">
							<span className="empty-icon"><IconUpload size={48} /></span>
							<h2>{folderId ? 'Ce dossier est vide' : 'Aucun fichier pour l’instant'}</h2>
							<p>Glissez-déposez des fichiers ou des dossiers ici, ou utilisez le bouton « Nouveau ».</p>
							<button type="button" className="btn btn-primary empty-cta" onClick={() => picker.current?.click()}><IconUpload size={18} /> Envoyer des fichiers</button>
						</div>
					) : mode === 'trash' ? <Soon Icon={IconTrash} title="La corbeille est vide" text="Les éléments supprimés restent ici 30 jours avant d’être effacés." />
						: mode === 'recent' ? <Soon Icon={IconClock} title="Aucun fichier récent" text="Les fichiers que vous envoyez ou modifiez apparaîtront ici." />
							: <Soon Icon={IconFolder} title="Aucun résultat" text={`Aucun fichier ni dossier ne contient « ${q} ».`} />
				) : (
					<FileRows items={items} onOpen={open} actions={mode === 'trash' ? trashActions : liveActions}
						extra={mode === 'trash' ? { label: 'Supprimé', render: (f) => <span title={f.trashedAt ? dateTime(f.trashedAt) : ''}>{f.trashedAt ? ago(f.trashedAt) : ''}</span> } : undefined} />
				)}
				{mode === 'trash' && items && items.length > 0 && (
					<p className="muted files-note">Les éléments de la corbeille comptent dans votre espace et sont effacés automatiquement après 30 jours.</p>
				)}
				{/* Téléphone : bouton d'action flottant (envoyer, nouveau dossier) */}
				{mode === 'folder' && (
					<div className="fab">
						<ActionMenu label="Ajouter" trigger={<IconPlus size={26} />} actions={newActions} />
					</div>
				)}
				{dragging && <div className="drop-overlay" aria-hidden="true"><IconUpload size={40} /><strong>Déposez pour envoyer dans {path.length ? `« ${path[path.length - 1].name} »` : 'vos fichiers'}</strong></div>}
			</div>

			<UploadPanel uploads={uploads} onCancelAll={cancelAll} onClose={clear} />
			<NameDialog open={creating} title="Nouveau dossier" initial="Nouveau dossier" confirm="Créer" onClose={() => setCreating(false)}
				onSubmit={async (name) => { await api.createFolder(folderId, name); reload() }} />
			<NameDialog open={!!renaming} title="Renommer" initial={renaming?.name ?? ''} confirm="Renommer" onClose={() => setRenaming(null)}
				onSubmit={async (name) => { if (renaming) { await api.updateFile(renaming.id, { name }); reload() } }} />
			<MoveDialog item={moving} onClose={() => setMoving(null)} onMoved={reload} />
			<ConfirmDialog open={!!confirm} title={confirm?.title ?? ''} text={confirm?.text} confirm={confirm?.confirm ?? ''}
				onConfirm={async () => {
					try { await confirm?.run() } catch (e) { toast(e instanceof ApiError ? e.message : 'Opération impossible.', 'critical') }
				}} onClose={() => setConfirm(null)} />
		</AppShell>
	)
}
