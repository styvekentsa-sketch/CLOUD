import { useCallback, useEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react'
import { useAuth } from '../../auth'
import { deleteAvatar, setAvatarVersion, uploadAvatar, useAvatarVersion } from '../../avatars'
import { Avatar } from '../Avatar'
import { IconPhoto, IconTrash } from '../Icons'
import { ActionMenu, Dialog, useToast, type MenuAction } from '../ui'

// =============================================================================
//  Photo de profil (comme WhatsApp) : choisir une image ou prendre une photo,
//  recadrer dans un cercle (glisser, zoomer à la molette / au doigt / au curseur),
//  réduire à 512 × 512 dans le navigateur, puis envoyer (~60 Ko).
// =============================================================================

const OUT = 512        // taille de l'image envoyée
const VIEW = 300       // taille de la zone de recadrage à l'écran

const IconCamera = ({ size = 20 }: { size?: number }) => (
	<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
		<path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2l1.5-2h6l1.5 2h2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z" />
		<circle cx="12" cy="13" r="3.5" />
	</svg>
)

/** Fenêtre de recadrage circulaire. */
function CropDialog({ file, onClose, onDone }: { file: File | null; onClose: () => void; onDone: (blob: Blob) => Promise<void> }) {
	const [img, setImg] = useState<ImageBitmap | null>(null)
	const [zoom, setZoom] = useState(1)          // 1 = l'image couvre juste le cercle
	const [pos, setPos] = useState({ x: 0, y: 0 }) // décalage du centre, en pixels écran
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState('')
	const canvas = useRef<HTMLCanvasElement>(null)
	const drag = useRef<{ id: number; x: number; y: number }[]>([])
	const pinch = useRef<{ d: number; z: number } | null>(null)

	useEffect(() => {
		setImg(null); setZoom(1); setPos({ x: 0, y: 0 }); setError('')
		if (!file) return
		let gone = false
		// imageOrientation : les photos de téléphone (EXIF) sont remises à l'endroit
		createImageBitmap(file, { imageOrientation: 'from-image' })
			.then((b) => { if (!gone) setImg(b) })
			.catch(() => setError('Image illisible. Choisissez une photo JPEG, PNG ou WebP.'))
		return () => { gone = true }
	}, [file])

	// Échelle : l'image couvre le cercle à zoom 1
	const base = img ? VIEW / Math.min(img.width, img.height) : 1
	const scale = base * zoom
	const clamp = useCallback((p: { x: number; y: number }, s = scale) => {
		if (!img) return p
		const mx = Math.max(0, (img.width * s - VIEW) / 2), my = Math.max(0, (img.height * s - VIEW) / 2)
		return { x: Math.min(mx, Math.max(-mx, p.x)), y: Math.min(my, Math.max(-my, p.y)) }
	}, [img, scale])

	useEffect(() => {
		const c = canvas.current
		if (!c || !img) return
		const dpr = window.devicePixelRatio || 1
		c.width = VIEW * dpr; c.height = VIEW * dpr
		const g = c.getContext('2d')!
		g.setTransform(dpr, 0, 0, dpr, 0, 0)
		g.clearRect(0, 0, VIEW, VIEW)
		const w = img.width * scale, h = img.height * scale
		g.drawImage(img, VIEW / 2 - w / 2 + pos.x, VIEW / 2 - h / 2 + pos.y, w, h)
	}, [img, scale, pos])

	const setZoomKeep = (z: number) => {
		const nz = Math.min(5, Math.max(1, z))
		setZoom(nz)
		setPos((p) => clamp(p, base * nz))
	}
	const onDown = (e: RPointerEvent) => {
		(e.target as Element).setPointerCapture(e.pointerId)
		drag.current = [...drag.current.filter((d) => d.id !== e.pointerId), { id: e.pointerId, x: e.clientX, y: e.clientY }]
		if (drag.current.length === 2) {
			const [a, b] = drag.current
			pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y), z: zoom }
		}
	}
	const onMove = (e: RPointerEvent) => {
		const i = drag.current.findIndex((d) => d.id === e.pointerId)
		if (i < 0) return
		const prev = drag.current[i]
		drag.current[i] = { id: e.pointerId, x: e.clientX, y: e.clientY }
		if (drag.current.length === 2 && pinch.current) {
			const [a, b] = drag.current
			setZoomKeep(pinch.current.z * (Math.hypot(a.x - b.x, a.y - b.y) / pinch.current.d))
		} else if (drag.current.length === 1) {
			setPos((p) => clamp({ x: p.x + e.clientX - prev.x, y: p.y + e.clientY - prev.y }))
		}
	}
	const onUp = (e: RPointerEvent) => {
		drag.current = drag.current.filter((d) => d.id !== e.pointerId)
		if (drag.current.length < 2) pinch.current = null
	}
	// Molette : écouteur non passif pour zoomer sans faire défiler la fenêtre
	const stage = useRef<HTMLDivElement>(null)
	const zoomRef = useRef(zoom)
	zoomRef.current = zoom
	useEffect(() => {
		const el = stage.current
		if (!el) return
		const onWheel = (e: WheelEvent) => { e.preventDefault(); setZoomKeep(zoomRef.current * (e.deltaY < 0 ? 1.08 : 1 / 1.08)) }
		el.addEventListener('wheel', onWheel, { passive: false })
		return () => el.removeEventListener('wheel', onWheel)
	})

	const save = async () => {
		if (!img) return
		setBusy(true)
		setError('')
		try {
			const out = document.createElement('canvas')
			out.width = OUT; out.height = OUT
			const g = out.getContext('2d')!
			g.imageSmoothingQuality = 'high'
			const k = OUT / VIEW, w = img.width * scale * k, h = img.height * scale * k
			g.fillStyle = '#fff'
			g.fillRect(0, 0, OUT, OUT)
			g.drawImage(img, OUT / 2 - w / 2 + pos.x * k, OUT / 2 - h / 2 + pos.y * k, w, h)
			const blob = await new Promise<Blob | null>((res) => out.toBlob(res, 'image/jpeg', 0.88))
			if (!blob) throw new Error('Conversion de l’image impossible.')
			await onDone(blob)
		} catch (e) {
			setError(e instanceof Error ? e.message : 'Envoi impossible.')
		} finally {
			setBusy(false)
		}
	}

	return (
		<Dialog open={!!file} onClose={onClose} title="Recadrer la photo"
			footer={<>
				<button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
				<button type="button" className="btn btn-primary" onClick={save} disabled={!img || busy}>{busy ? 'Envoi…' : 'Enregistrer la photo'}</button>
			</>}>
			<div className="crop">
				<div ref={stage} className="crop-stage" style={{ width: VIEW, height: VIEW }}
					onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
					{img ? <canvas ref={canvas} style={{ width: VIEW, height: VIEW }} /> : <span className="muted">{error ? '' : 'Chargement…'}</span>}
					<span className="crop-mask" aria-hidden="true" />
				</div>
				<label className="crop-zoom">
					<span aria-hidden="true">−</span>
					<input type="range" min={1} max={5} step={0.01} value={zoom} onChange={(e) => setZoomKeep(Number(e.target.value))} aria-label="Zoom" />
					<span aria-hidden="true">+</span>
				</label>
				<p className="muted crop-hint">Faites glisser pour placer votre visage dans le cercle ; zoomez avec le curseur, la molette ou deux doigts.</p>
				{error && <p className="form-error" role="alert">{error}</p>}
			</div>
		</Dialog>
	)
}

/** Grande photo du profil avec bouton appareil photo (comme WhatsApp). */
export function ProfilePhoto({ size = 112 }: { size?: number }) {
	const { user } = useAuth()
	const toast = useToast()
	const version = useAvatarVersion(user?.username)
	const [file, setFile] = useState<File | null>(null)
	const pick = useRef<HTMLInputElement>(null)
	const camera = useRef<HTMLInputElement>(null)
	if (!user) return null

	const choose = (f: File | undefined) => {
		if (!f) return
		if (!/^image\//.test(f.type) && !/\.(jpe?g|png|webp|heic|heif)$/i.test(f.name)) return toast('Choisissez une image (JPEG, PNG, WebP).', 'critical')
		if (f.size > 40 * 1024 * 1024) return toast('Image trop lourde (40 Mo maximum avant recadrage).', 'critical')
		setFile(f)
	}
	const actions: MenuAction[] = [
		{ label: 'Choisir une photo', icon: <IconPhoto size={20} />, onSelect: () => pick.current?.click() },
		{ label: 'Prendre une photo', icon: <IconCamera size={20} />, onSelect: () => camera.current?.click() },
		...(version !== undefined ? ['separator' as const, {
			label: 'Supprimer la photo', icon: <IconTrash size={20} />, danger: true, onSelect: async () => {
				try { await deleteAvatar(); setAvatarVersion(user.username, null); toast('Photo de profil supprimée.') } catch (e) { toast((e as Error).message, 'critical') }
			},
		}] : []),
	]

	return (
		<div className="pphoto" style={{ width: size, height: size }}>
			<Avatar name={user.displayName} seed={user.username} size={size} />
			<div className="pphoto-btn">
				<ActionMenu label={version !== undefined ? 'Changer la photo de profil' : 'Ajouter une photo de profil'} trigger={<IconCamera size={20} />} actions={actions} />
			</div>
			<input ref={pick} type="file" accept="image/*" hidden onChange={(e) => { choose(e.target.files?.[0]); e.target.value = '' }} />
			<input ref={camera} type="file" accept="image/*" capture="user" hidden onChange={(e) => { choose(e.target.files?.[0]); e.target.value = '' }} />
			<CropDialog file={file} onClose={() => setFile(null)} onDone={async (blob) => {
				const v = await uploadAvatar(blob)
				setAvatarVersion(user.username, v)
				setFile(null)
				toast('Photo de profil mise à jour.')
			}} />
		</div>
	)
}

