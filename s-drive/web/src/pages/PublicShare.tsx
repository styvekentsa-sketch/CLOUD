import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useParams } from 'react-router-dom'
import { api, ApiError, publicFileUrl, type PublicItem, type PublicShare as Share } from '../api'
import { Field, GuestLayout } from '../components/Guest'
import { IconAlert, IconAudio, IconChevronRight, IconDownload, IconEye, IconFile, IconFolder, IconLock, IconPhoto, IconVideo } from '../components/Icons'
import { ago, bytes } from '../format'

// =============================================================================
//  Page publique d'un lien de partage : /s/<jeton>. Aucun compte nécessaire.
// =============================================================================

const PREVIEW = /^(image\/(jpeg|png|gif|webp|avif|bmp)|video\/(mp4|webm)|audio\/|application\/pdf|text\/plain)/
const IMAGE = /^image\/(jpeg|png|gif|webp|avif|bmp)$/

function KindIcon({ item }: { item: PublicItem }) {
	if (item.kind === 'folder') return <span className="ficon ficon--folder"><IconFolder size={22} /></span>
	const m = item.mime ?? ''
	if (m.startsWith('image/')) return <span className="ficon ficon--image"><IconPhoto size={22} /></span>
	if (m.startsWith('video/')) return <span className="ficon ficon--video"><IconVideo size={22} /></span>
	if (m.startsWith('audio/')) return <span className="ficon ficon--audio"><IconAudio size={22} /></span>
	return <span className="ficon"><IconFile size={22} /></span>
}

export function PublicShare() {
	const { token = '' } = useParams()
	const storeKey = `sdrive-share:${token}`
	const [access, setAccess] = useState(() => sessionStorage.getItem(storeKey) ?? '')
	const [dir, setDir] = useState<string | undefined>(undefined)
	const [data, setData] = useState<Share | null>(null)
	const [locked, setLocked] = useState<Share['share'] | null>(null)
	const [error, setError] = useState('')
	const [pw, setPw] = useState('')
	const [pwError, setPwError] = useState('')
	const [busy, setBusy] = useState(false)

	const load = useCallback(() => {
		setError('')
		api.publicShare(token, { dir, k: access || undefined })
			.then((d) => { setData(d); setLocked(null); document.title = `${d.share.name} – S-Drive` })
			.catch((e) => {
				if (e instanceof ApiError && e.code === 'password_required') {
					sessionStorage.removeItem(storeKey)
					setLocked({ name: '', type: 'file', owner: '', expiresAt: null, protected: true })
					return
				}
				setError(e instanceof ApiError ? e.message : 'Ce lien ne peut pas être ouvert pour le moment.')
			})
	}, [token, dir, access, storeKey])
	useEffect(() => { load() }, [load])

	const unlock = async (e: FormEvent) => {
		e.preventDefault()
		setBusy(true)
		setPwError('')
		try {
			const r = await api.unlockShare(token, pw)
			sessionStorage.setItem(storeKey, r.access)
			setAccess(r.access)
		} catch (err) {
			setPwError(err instanceof ApiError ? (err.fields.password ?? err.message) : 'Vérification impossible.')
		} finally {
			setBusy(false)
		}
	}

	const url = (item?: string, inline = false) => publicFileUrl(token, { item, k: access, inline })

	if (error) {
		return (
			<GuestLayout>
				<div className="share-public-msg">
					<IconAlert size={40} />
					<h1 className="guest-title">Lien indisponible</h1>
					<p className="guest-note">{error}</p>
				</div>
			</GuestLayout>
		)
	}

	if (locked) {
		return (
			<GuestLayout>
				<form className="login-form" onSubmit={unlock} noValidate>
					<div className="share-public-msg"><IconLock size={36} /></div>
					<h1 className="guest-title">Lien protégé</h1>
					<p className="guest-note">Saisissez le mot de passe communiqué par la personne qui vous a envoyé ce lien.</p>
					<Field id="share-unlock" label="Mot de passe" type="password" value={pw} onChange={(e) => setPw(e.target.value)} error={pwError || undefined} autoFocus autoComplete="off" />
					<button type="submit" className="btn btn-primary btn-wide" disabled={busy || !pw}>{busy ? '…' : 'Ouvrir'}</button>
				</form>
			</GuestLayout>
		)
	}

	if (!data) return <GuestLayout><p className="guest-note">Chargement…</p></GuestLayout>

	const { share, item } = data
	const sharedBy = <p className="guest-note">Partagé par <strong>{share.owner}</strong>{share.expiresAt && <> · disponible jusqu’au {new Date(share.expiresAt).toLocaleDateString()}</>}</p>

	if (item.kind === 'file') {
		const mime = item.mime ?? ''
		return (
			<GuestLayout wide>
				<div className="share-public-file">
					{IMAGE.test(mime) ? <img className="share-public-img" src={url(undefined, true)} alt={item.name} />
						: mime.startsWith('video/') && PREVIEW.test(mime) ? <video className="share-public-img" src={url(undefined, true)} controls preload="metadata" />
							: mime.startsWith('audio/') ? <audio src={url(undefined, true)} controls preload="metadata" />
								: <span className="share-public-big"><KindIcon item={item} /></span>}
					<h1 className="guest-title share-public-name">{item.name}</h1>
					<p className="guest-note">{bytes(item.size)} · modifié {ago(item.updatedAt)}</p>
					{sharedBy}
					<div className="share-public-actions">
						<a className="btn btn-primary" href={url()} download><IconDownload size={18} /> Télécharger</a>
						{PREVIEW.test(mime) && !IMAGE.test(mime) && !mime.startsWith('audio/') && !mime.startsWith('video/') && (
							<a className="btn btn-secondary" href={url(undefined, true)} target="_blank" rel="noopener noreferrer"><IconEye size={18} /> Aperçu</a>
						)}
					</div>
				</div>
			</GuestLayout>
		)
	}

	const path = data.path ?? []
	const items = data.items ?? []
	return (
		<GuestLayout wide>
			<h1 className="guest-title share-public-name"><IconFolder size={22} /> {share.name}</h1>
			{sharedBy}
			{path.length > 1 && (
				<nav className="move-path" aria-label="Emplacement">
					{path.map((p, i) => (
						<span key={p.id} className="crumb-sep">
							{i > 0 && <IconChevronRight size={14} />}
							{i === path.length - 1 ? <strong className="crumb crumb--current">{p.name}</strong>
								: <button type="button" className="crumb" onClick={() => setDir(i === 0 ? undefined : p.id)}>{p.name}</button>}
						</span>
					))}
				</nav>
			)}
			{items.length === 0 ? <p className="guest-note">Ce dossier est vide.</p> : (
				<ul className="share-public-list">
					{items.map((f) => (
						<li key={f.id}>
							{f.kind === 'folder' ? (
								<button type="button" className="share-public-row" onClick={() => setDir(f.id)}>
									<KindIcon item={f} /><span className="share-public-label">{f.name}</span><IconChevronRight size={16} />
								</button>
							) : (
								<div className="share-public-row">
									<KindIcon item={f} />
									<span className="share-public-label">{f.name}<small className="muted">{bytes(f.size)}</small></span>
									{PREVIEW.test(f.mime ?? '') && <a className="icon-btn" href={url(f.id, true)} target="_blank" rel="noopener noreferrer" aria-label={`Aperçu de ${f.name}`}><IconEye size={18} /></a>}
									<a className="icon-btn" href={url(f.id)} download aria-label={`Télécharger ${f.name}`}><IconDownload size={18} /></a>
								</div>
							)}
						</li>
					))}
				</ul>
			)}
		</GuestLayout>
	)
}
