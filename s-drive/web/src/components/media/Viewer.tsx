import { useCallback, useEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react'
import { Link } from 'react-router-dom'
import { fileUrl, thumbUrl, type MediaItem } from '../../api'
import { bytes } from '../../format'
import { IconChevronLeft, IconChevronRight, IconDownload, IconInfo, IconPause, IconPlay, IconTrash, IconX } from '../Icons'
import { downloadFile } from '../uploads'
import { clock } from './useMedia'

const SLIDE_MS = 4000
const MAX_ZOOM = 6
const isVideo = (i: MediaItem) => (i.mime ?? '').startsWith('video/')

// Reprise de lecture : position de chaque vidéo, gardée sur cet appareil
const POS = 'sdrive-video-'
const readPos = (id: string) => { try { return Number(localStorage.getItem(POS + id)) || 0 } catch { return 0 } }
const savePos = (id: string, t: number | null) => {
	try { if (t === null) localStorage.removeItem(POS + id); else localStorage.setItem(POS + id, String(Math.floor(t))) } catch { /* navigation privée */ }
}

/** Visionneuse plein écran : photos (zoom, déplacement, diaporama) et vidéos. */
export function Viewer({ items, index, onIndex, onClose, onDelete, onEnd }: {
	items: MediaItem[]
	index: number
	onIndex: (i: number) => void
	onClose: () => void
	onDelete: (i: MediaItem) => void
	/** Avant-dernier élément atteint : charger la suite. */
	onEnd?: () => void
}) {
	const item = items[index]
	const dialog = useRef<HTMLDialogElement>(null)
	const [info, setInfo] = useState(false)
	const [slides, setSlides] = useState(false)
	useEffect(() => {
		const d = dialog.current!
		if (!d.open) d.showModal()
		return () => d.close()
	}, [])

	const go = useCallback((step: number) => {
		const n = index + step
		if (n >= 0 && n < items.length) onIndex(n)
	}, [index, items.length, onIndex])
	useEffect(() => { if (index >= items.length - 3) onEnd?.() }, [index, items.length, onEnd])

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			// Dans un lecteur vidéo, les flèches servent à avancer / reculer
			if (e.target instanceof HTMLVideoElement) return
			if (e.key === 'ArrowLeft') go(-1)
			else if (e.key === 'ArrowRight') go(1)
			else if (e.key === 'i') setInfo((v) => !v)
			else if (e.key === 'Delete') onDelete(item)
			else return
			e.preventDefault()
		}
		document.addEventListener('keydown', onKey)
		return () => document.removeEventListener('keydown', onKey)
	}, [go, item, onDelete])

	// Diaporama : s'arrête à la dernière photo
	useEffect(() => {
		if (!slides) return
		if (index >= items.length - 1) { setSlides(false); return }
		const t = setTimeout(() => go(1), SLIDE_MS)
		return () => clearTimeout(t)
	}, [slides, index, items.length, go])

	// Photos voisines préparées d'avance
	useEffect(() => {
		for (const n of [index + 1, index - 1]) {
			const i = items[n]
			if (i && !isVideo(i)) new Image().src = thumbUrl(i, 'large')
		}
	}, [index, items])

	if (!item) return null
	const date = new Date(item.at).toLocaleString('fr-FR', { dateStyle: 'full', timeStyle: 'short' })
	return (
		<dialog ref={dialog} className="viewer" aria-label={item.name} onCancel={(e) => { e.preventDefault(); onClose() }}>
			<header className="viewer-bar">
				<button type="button" className="viewer-btn" onClick={onClose} aria-label="Fermer"><IconX size={22} /></button>
				<div className="viewer-title"><strong>{item.name}</strong><span>{date}</span></div>
				{!isVideo(item) && items.length > 1 && (
					<button type="button" className="viewer-btn viewer-btn--wide" onClick={() => setSlides((s) => !s)} aria-label={slides ? 'Arrêter le diaporama' : 'Diaporama'} title="Diaporama">
						{slides ? <IconPause size={20} /> : <IconPlay size={20} />}
					</button>
				)}
				<button type="button" className={`viewer-btn${info ? ' is-on' : ''}`} onClick={() => setInfo((v) => !v)} aria-label="Informations" aria-pressed={info} title="Informations"><IconInfo size={20} /></button>
				<button type="button" className="viewer-btn" onClick={() => downloadFile(item)} aria-label="Télécharger" title="Télécharger"><IconDownload size={20} /></button>
				<button type="button" className="viewer-btn" onClick={() => onDelete(item)} aria-label="Mettre à la corbeille" title="Mettre à la corbeille"><IconTrash size={20} /></button>
			</header>
			<div className="viewer-body">
				{isVideo(item) ? <VideoStage key={item.id} item={item} onEnded={() => savePos(item.id, null)} />
					: <PhotoStage key={item.id} item={item} onSwipe={go} onZoom={() => setSlides(false)} />}
				{index > 0 && <button type="button" className="viewer-nav viewer-nav--prev" onClick={() => go(-1)} aria-label="Précédent"><IconChevronLeft size={30} /></button>}
				{index < items.length - 1 && <button type="button" className="viewer-nav viewer-nav--next" onClick={() => go(1)} aria-label="Suivant"><IconChevronRight size={30} /></button>}
				{info && (
					<aside className="viewer-info">
						<dl>
							<dt>Nom</dt><dd>{item.name}</dd>
							<dt>Date</dt><dd>{date}</dd>
							{item.width && item.height ? <><dt>Dimensions</dt><dd>{item.width} × {item.height}</dd></> : null}
							{item.duration ? <><dt>Durée</dt><dd>{clock(item.duration)}</dd></> : null}
							<dt>Taille</dt><dd>{bytes(item.size)}</dd>
							<dt>Ajouté le</dt><dd>{new Date(item.createdAt).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })}</dd>
						</dl>
						<Link className="btn btn-secondary btn-wide" to={item.parentId ? `/fichiers?dossier=${item.parentId}` : '/fichiers'}>Voir dans Fichiers</Link>
					</aside>
				)}
			</div>
		</dialog>
	)
}

function VideoStage({ item, onEnded }: { item: MediaItem; onEnded: () => void }) {
	const ref = useRef<HTMLVideoElement>(null)
	const [failed, setFailed] = useState(false)
	if (failed) return <Unreadable item={item} text="Votre navigateur ne sait pas lire ce format vidéo." />
	return (
		<video ref={ref} className="viewer-video" src={fileUrl(item.id, true)} poster={item.thumb ? thumbUrl(item, 'grid') : undefined}
			controls autoPlay playsInline preload="metadata"
			onLoadedMetadata={(e) => {
				const t = readPos(item.id)
				if (t > 10 && t < e.currentTarget.duration - 15) e.currentTarget.currentTime = t
			}}
			onTimeUpdate={(e) => { if (Math.floor(e.currentTarget.currentTime) % 5 === 0 && e.currentTarget.currentTime > 10) savePos(item.id, e.currentTarget.currentTime) }}
			onEnded={onEnded} onError={() => setFailed(true)} />
	)
}

function Unreadable({ item, text }: { item: MediaItem; text: string }) {
	return (
		<div className="viewer-unreadable">
			<p>{text}</p>
			<button type="button" className="btn btn-primary" onClick={() => downloadFile(item)}><IconDownload size={18} /> Télécharger</button>
		</div>
	)
}

function PhotoStage({ item, onSwipe, onZoom }: { item: MediaItem; onSwipe: (step: number) => void; onZoom: () => void }) {
	const box = useRef<HTMLDivElement>(null)
	const [v, setV] = useState({ s: 1, x: 0, y: 0 })
	const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
	const pts = useRef(new Map<number, { x: number; y: number }>())
	const start = useRef<{ x: number; y: number; t: number } | null>(null)
	const moved = useRef(false)
	// Les GIF animés sont montrés tels quels
	const src = item.mime === 'image/gif' ? fileUrl(item.id, true) : thumbUrl(item, 'large')

	const clamp = (s: number, x: number, y: number) => {
		const r = box.current!.getBoundingClientRect()
		const k = Math.min(MAX_ZOOM, Math.max(1, s))
		const mx = (r.width * (k - 1)) / 2
		const my = (r.height * (k - 1)) / 2
		return { s: k, x: Math.min(mx, Math.max(-mx, x)), y: Math.min(my, Math.max(-my, y)) }
	}
	/** Zoom autour d'un point de l'écran. */
	const zoomAt = useCallback((factor: number, cx: number, cy: number) => {
		onZoom()
		setV((o) => {
			const r = box.current!.getBoundingClientRect()
			const px = cx - r.left - r.width / 2
			const py = cy - r.top - r.height / 2
			const s = Math.min(MAX_ZOOM, Math.max(1, o.s * factor))
			const f = s / o.s
			return clamp(s, px - (px - o.x) * f, py - (py - o.y) * f)
		})
	}, [onZoom])

	// Molette : écouteur non passif (la page ne doit pas défiler)
	useEffect(() => {
		const el = box.current!
		const onWheel = (e: WheelEvent) => { e.preventDefault(); zoomAt(Math.exp(-e.deltaY / 400), e.clientX, e.clientY) }
		el.addEventListener('wheel', onWheel, { passive: false })
		return () => el.removeEventListener('wheel', onWheel)
	}, [zoomAt])

	const down = (e: RPointerEvent) => {
		box.current!.setPointerCapture(e.pointerId)
		pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
		if (pts.current.size === 1) { start.current = { x: e.clientX, y: e.clientY, t: Date.now() }; moved.current = false } else start.current = null
	}
	const move = (e: RPointerEvent) => {
		const p = pts.current.get(e.pointerId)
		if (!p) return
		const before = [...pts.current.values()].map((q) => ({ ...q }))
		pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
		const after = [...pts.current.values()]
		if (after.length === 2) {
			const d = (a: { x: number; y: number }[]) => Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y)
			zoomAt(d(after) / Math.max(1, d(before)), (after[0].x + after[1].x) / 2, (after[0].y + after[1].y) / 2)
		} else if (v.s > 1) {
			moved.current = true
			setV((o) => clamp(o.s, o.x + e.clientX - p.x, o.y + e.clientY - p.y))
		}
	}
	const up = (e: RPointerEvent) => {
		pts.current.delete(e.pointerId)
		const s = start.current
		start.current = null
		if (!s || v.s > 1 || moved.current || Date.now() - s.t > 700) return
		const dx = e.clientX - s.x
		if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(e.clientY - s.y) * 1.5) onSwipe(dx < 0 ? 1 : -1)
	}

	if (state === 'failed') return <Unreadable item={item} text="Cette image ne peut pas être affichée ici." />
	return (
		<div ref={box} className={`viewer-photo${v.s > 1 ? ' is-zoomed' : ''}`} onPointerDown={down} onPointerMove={move} onPointerUp={up}
			onPointerCancel={(e) => { pts.current.delete(e.pointerId); start.current = null }}
			onDoubleClick={(e) => (v.s > 1 ? setV({ s: 1, x: 0, y: 0 }) : zoomAt(2.5, e.clientX, e.clientY))}>
			{/* Vignette floue en attendant la grande vue */}
			{state === 'loading' && item.thumb && <img className="viewer-img is-preview" src={thumbUrl(item, 'grid')} alt="" draggable={false} />}
			<img className="viewer-img" src={src} alt={item.name} draggable={false} style={{ transform: `translate(${v.x}px, ${v.y}px) scale(${v.s})`, opacity: state === 'ready' ? 1 : 0 }}
				onLoad={() => setState('ready')} onError={() => setState('failed')} />
		</div>
	)
}
