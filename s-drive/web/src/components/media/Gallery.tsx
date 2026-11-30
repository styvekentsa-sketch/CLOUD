import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api, ApiError, thumbUrl, type MediaItem, type MediaKind } from '../../api'
import { bytes } from '../../format'
import { AppShell } from '../AppShell'
import { IconCheck, IconDownload, IconPhoto, IconPlay, IconSearch, IconTrash, IconUpload, IconVideo, IconX } from '../Icons'
import { UploadPanel, downloadFile, storageChanged, useUploads } from '../uploads'
import { useToast } from '../ui'
import { Viewer } from './Viewer'
import { byDay, clock, useEndReached, useMedia } from './useMedia'

const KIND = {
	photo: { title: 'Photos', one: 'photo', many: 'photos', folder: 'Photos', accept: 'image/*,.heic,.heif', Icon: IconPhoto, empty: 'Aucune photo pour l’instant', text: 'Envoyez vos photos : elles seront classées par date de prise de vue.' },
	video: { title: 'Vidéos', one: 'vidéo', many: 'vidéos', folder: 'Vidéos', accept: 'video/*,.mkv', Icon: IconVideo, empty: 'Aucune vidéo pour l’instant', text: 'Envoyez vos vidéos pour les regarder ici, sur tous vos appareils.' },
} as const

const norm = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

/** Photos et Vidéos : galerie par date, sélection, envoi, visionneuse plein écran. */
export function Gallery({ kind }: { kind: Extract<MediaKind, 'photo' | 'video'> }) {
	const k = KIND[kind]
	const toast = useToast()
	const { items, total, error, hasMore, more, reload, remove } = useMedia(kind)
	const { uploads, add, cancelAll, clear } = useUploads(reload)
	const picker = useRef<HTMLInputElement>(null)
	const [q, setQ] = useState('')
	const [selecting, setSelecting] = useState(false)
	const [picked, setPicked] = useState<Set<string>>(new Set())
	const lastPicked = useRef<string | null>(null)
	const [busy, setBusy] = useState(false)
	const [dragging, setDragging] = useState(false)
	const depth = useRef(0)
	// Élément ouvert dans l'adresse : « Précédent » ferme la visionneuse, comme dans une application
	const [params, setParams] = useSearchParams()
	const openId = params.get('voir')

	const list = useMemo(() => {
		const t = norm(q.trim())
		return t ? (items ?? []).filter((i) => norm(i.name).includes(t)) : items ?? []
	}, [items, q])
	// Une recherche porte sur tout : le reste de la médiathèque est chargé
	useEffect(() => { if (q.trim() && hasMore) void more() }, [q, hasMore, more, items])
	const days = useMemo(() => byDay(list), [list])
	const end = useEndReached(() => void more())
	const index = openId ? list.findIndex((i) => i.id === openId) : -1

	const show = useCallback((i: MediaItem | null, replace = false) => setParams(i ? { voir: i.id } : {}, { replace }), [setParams])
	const closeViewer = useCallback(() => show(null, true), [show])
	useEffect(() => { if (openId && items && index < 0 && !hasMore) closeViewer() }, [openId, items, index, hasMore, closeViewer])

	const stopSelecting = () => { setSelecting(false); setPicked(new Set()); lastPicked.current = null }
	useEffect(() => {
		if (!selecting) return
		const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') stopSelecting() }
		document.addEventListener('keydown', onKey)
		return () => document.removeEventListener('keydown', onKey)
	}, [selecting])

	const toggle = (i: MediaItem, range: boolean) => {
		setSelecting(true)
		const anchor = range ? lastPicked.current : null // lu maintenant : la mise à jour d'état est différée
		setPicked((old) => {
			const set = new Set(old)
			const from = anchor ? list.findIndex((x) => x.id === anchor) : -1
			if (from >= 0) {
				const to = list.findIndex((x) => x.id === i.id)
				for (const x of list.slice(Math.min(from, to), Math.max(from, to) + 1)) set.add(x.id)
			} else if (!set.delete(i.id)) set.add(i.id)
			return set
		})
		lastPicked.current = i.id
	}

	const trash = async (targets: MediaItem[]) => {
		setBusy(true)
		const done = new Set<string>()
		let failed = ''
		for (const t of targets) {
			try { await api.trashFile(t.id); done.add(t.id) } catch (e) { failed = e instanceof ApiError ? e.message : 'Suppression impossible.' }
		}
		// Visionneuse ouverte : passe à l'élément suivant
		if (openId && done.has(openId)) {
			const after = list.slice(index + 1).find((x) => !done.has(x.id)) ?? list.slice(0, Math.max(0, index)).reverse().find((x) => !done.has(x.id)) ?? null
			show(after, true)
		}
		remove(done)
		setBusy(false)
		stopSelecting()
		if (done.size) toast(done.size === 1 ? `« ${targets.find((t) => done.has(t.id))!.name} » a été mis à la corbeille.` : `${done.size} éléments mis à la corbeille.`)
		if (failed) toast(failed, 'critical')
		storageChanged()
	}
	const downloadPicked = async () => {
		for (const i of list.filter((x) => picked.has(x.id))) {
			downloadFile(i)
			await new Promise((r) => setTimeout(r, 400)) // les navigateurs bloquent les téléchargements trop rapprochés
		}
		stopSelecting()
	}

	const send = (files: FileList | null) => {
		const all = [...(files ?? [])]
		const ok = all.filter((f) => f.type.startsWith(`${kind === 'photo' ? 'image' : 'video'}/`) || (kind === 'photo' ? /\.hei[cf]$/i : /\.(mkv|avi|mov|m4v|3gp|wmv|flv)$/i).test(f.name))
		if (ok.length < all.length) toast(`${all.length - ok.length} fichier(s) ignoré(s) : ce ne sont pas des ${k.many}.`, 'critical')
		add(ok.map((file) => ({ file, folder: null, relDir: [k.folder] })))
	}
	const drag = {
		onDragEnter: (e: DragEvent) => { if (e.dataTransfer.types.includes('Files')) { depth.current++; setDragging(true) } },
		onDragLeave: () => { depth.current = Math.max(0, depth.current - 1); if (!depth.current) setDragging(false) },
		onDragOver: (e: DragEvent) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() },
		onDrop: (e: DragEvent) => { e.preventDefault(); depth.current = 0; setDragging(false); send(e.dataTransfer.files) },
	}

	return (
		<AppShell>
			<div className={`media media--${kind}${selecting ? ' is-selecting' : ''}${dragging ? ' is-dragging' : ''}`} {...drag}>
				{selecting ? (
					<div className="media-head media-head--select">
						<button type="button" className="icon-btn" onClick={stopSelecting} aria-label="Annuler la sélection"><IconX size={22} /></button>
						<strong className="media-count">{picked.size} sélectionnée{picked.size > 1 ? 's' : ''}</strong>
						<div className="media-actions">
							<button type="button" className="btn btn-ghost" disabled={!picked.size || busy} onClick={() => void downloadPicked()}><IconDownload size={18} /> <span className="btn-label">Télécharger</span></button>
							<button type="button" className="btn btn-ghost btn-danger-ghost" disabled={!picked.size || busy} onClick={() => void trash(list.filter((x) => picked.has(x.id)))}><IconTrash size={18} /> <span className="btn-label">Supprimer</span></button>
						</div>
					</div>
				) : (
					<div className="media-head">
						<div className="media-title"><h1>{k.title}</h1>{total.n > 0 && <span className="muted">{total.n} {total.n > 1 ? k.many : k.one} · {bytes(total.bytes)}</span>}</div>
						<div className="media-actions">
							<label className="media-search"><IconSearch size={18} /><input type="search" placeholder="Rechercher" aria-label={`Rechercher dans les ${k.many}`} value={q} onChange={(e) => setQ(e.target.value)} /></label>
							{list.length > 0 && <button type="button" className="btn btn-ghost" onClick={() => setSelecting(true)}><IconCheck size={18} /> <span className="btn-label">Sélectionner</span></button>}
							<button type="button" className="btn btn-primary" onClick={() => picker.current?.click()}><IconUpload size={18} /> <span className="btn-label">Envoyer</span></button>
						</div>
					</div>
				)}
				<input ref={picker} type="file" multiple hidden accept={k.accept} onChange={(e) => { send(e.target.files); e.target.value = '' }} />

				{error && <p className="form-error media-note" role="alert">{error}</p>}
				{items === null ? <p className="muted media-note">Chargement…</p>
					: items.length === 0 && !error ? (
						<div className="empty">
							<span className="empty-icon"><k.Icon size={48} /></span>
							<h2>{k.empty}</h2>
							<p>{k.text}</p>
							<button type="button" className="btn btn-primary empty-cta" onClick={() => picker.current?.click()}><IconUpload size={18} /> Envoyer des {k.many}</button>
						</div>
					) : list.length === 0 && !hasMore ? <p className="muted media-note">Aucun résultat pour « {q.trim()} ».</p>
						: days.map((d) => (
							<section key={d.key} className="media-day">
								<h2>{d.title}</h2>
								<div className="media-grid">
									{d.items.map((i) => <Tile key={i.id} item={i} picked={picked.has(i.id)} onOpen={(range) => (selecting ? toggle(i, range) : show(i))} onPick={(range) => toggle(i, range)} />)}
								</div>
							</section>
						))}
				<div ref={end} className="media-end" />
				{dragging && <div className="drop-overlay" aria-hidden="true"><IconUpload size={40} /><strong>Déposez pour envoyer dans « {k.folder} »</strong></div>}
			</div>
			<UploadPanel uploads={uploads} onCancelAll={cancelAll} onClose={clear} />
			{index >= 0 && <Viewer items={list} index={index} onIndex={(n) => show(list[n], true)} onClose={closeViewer} onDelete={(i) => void trash([i])} onEnd={more} />}
		</AppShell>
	)
}

function Tile({ item, picked, onOpen, onPick }: { item: MediaItem; picked: boolean; onOpen: (range: boolean) => void; onPick: (range: boolean) => void }) {
	const video = (item.mime ?? '').startsWith('video/')
	// Proportions bornées : un panorama ne prend pas toute la page
	const ratio = video ? 16 / 9 : Math.min(2.4, Math.max(0.55, item.width && item.height ? item.width / item.height : 1))
	let body: ReactNode
	if (item.thumb) body = <img src={thumbUrl(item, 'grid')} alt="" loading="lazy" decoding="async" draggable={false} />
	else body = <span className={`media-noimg${item.ready ? '' : ' is-pending'}`}>{video ? <IconVideo size={30} /> : <IconPhoto size={30} />}</span>
	return (
		<figure className={`media-tile${picked ? ' is-picked' : ''}`} style={{ '--r': ratio } as React.CSSProperties}>
			<button type="button" className="media-open" onClick={(e) => onOpen(e.shiftKey)} aria-label={`${video ? 'Lire' : 'Ouvrir'} ${item.name}`}>
				{body}
				{video && <span className="media-play"><IconPlay size={22} /></span>}
				{video && item.duration ? <span className="media-duration">{clock(item.duration)}</span> : null}
			</button>
			<button type="button" className="media-check" role="checkbox" aria-checked={picked} aria-label={`Sélectionner ${item.name}`} onClick={(e) => onPick(e.shiftKey)}><IconCheck size={16} /></button>
			{video && <figcaption title={item.name}><strong>{item.title ?? item.name}</strong><span className="muted">{bytes(item.size)}</span></figcaption>}
		</figure>
	)
}
