import { Fragment, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, ApiError, type MediaItem } from '../api'
import { AppShell } from '../components/AppShell'
import { IconAudio, IconDownload, IconFolder, IconMore, IconPause, IconPlay, IconSearch, IconTrash, IconUpload } from '../components/Icons'
import { Cover, trackTitle, usePlayer } from '../components/media/Player'
import { clock, useEndReached, useMedia } from '../components/media/useMedia'
import { ActionMenu, Segmented, useToast } from '../components/ui'
import { UploadPanel, downloadFile, storageChanged, useUploads } from '../components/uploads'
import { bytes } from '../format'

type View = 'recent' | 'title' | 'artist' | 'album'
const norm = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
const cmp = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' }).compare

export function Audio() {
	const toast = useToast()
	const navigate = useNavigate()
	const player = usePlayer()
	const { items, total, error, hasMore, more, reload, remove } = useMedia('audio')
	const { uploads, add, cancelAll, clear } = useUploads(reload)
	const picker = useRef<HTMLInputElement>(null)
	const [view, setView] = useState<View>('recent')
	const [q, setQ] = useState('')
	const [dragging, setDragging] = useState(false)
	const depth = useRef(0)
	const end = useEndReached(() => void more())
	// Tri ou recherche : il faut toute la liste
	useEffect(() => { if ((q.trim() || view !== 'recent') && hasMore) void more() }, [q, view, hasMore, more, items])

	const list = useMemo(() => {
		const t = norm(q.trim())
		const l = (items ?? []).filter((i) => !t || [i.name, i.title, i.artist, i.album].some((x) => x && norm(x).includes(t)))
		if (view === 'recent') return l
		const group = (i: MediaItem) => (view === 'artist' ? i.artist : view === 'album' ? i.album : '') || '￿' // sans étiquette : à la fin
		return [...l].sort((a, b) => cmp(group(a), group(b)) || cmp(trackTitle(a), trackTitle(b)))
	}, [items, q, view])
	const heading = (i: MediaItem) => (view === 'artist' ? i.artist || 'Artiste inconnu' : view === 'album' ? i.album || 'Sans album' : '')

	const trash = async (i: MediaItem) => {
		try {
			await api.trashFile(i.id)
			player.drop(i.id)
			remove(new Set([i.id]))
			toast(`« ${i.name} » a été mis à la corbeille.`)
			storageChanged()
		} catch (e) {
			toast(e instanceof ApiError ? e.message : 'Suppression impossible.', 'critical')
		}
	}
	const send = (files: FileList | null) => {
		const all = [...(files ?? [])]
		const ok = all.filter((f) => f.type.startsWith('audio/') || /\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|wma|aiff?|amr|weba)$/i.test(f.name))
		if (ok.length < all.length) toast(`${all.length - ok.length} fichier(s) ignoré(s) : ce ne sont pas des fichiers audio.`, 'critical')
		add(ok.map((file) => ({ file, folder: null, relDir: ['Audio'] })))
	}
	const drag = {
		onDragEnter: (e: DragEvent) => { if (e.dataTransfer.types.includes('Files')) { depth.current++; setDragging(true) } },
		onDragLeave: () => { depth.current = Math.max(0, depth.current - 1); if (!depth.current) setDragging(false) },
		onDragOver: (e: DragEvent) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() },
		onDrop: (e: DragEvent) => { e.preventDefault(); depth.current = 0; setDragging(false); send(e.dataTransfer.files) },
	}

	return (
		<AppShell>
			<div className="media media--audio" {...drag}>
				<div className="media-head">
					<div className="media-title"><h1>Audio</h1>{total.n > 0 && <span className="muted">{total.n} titre{total.n > 1 ? 's' : ''} · {bytes(total.bytes)}</span>}</div>
					<div className="media-actions">
						<label className="media-search"><IconSearch size={18} /><input type="search" placeholder="Titre, artiste, album" aria-label="Rechercher dans l’audio" value={q} onChange={(e) => setQ(e.target.value)} /></label>
						{list.length > 0 && <button type="button" className="btn btn-ghost" onClick={() => player.play(list, list[0])}><IconPlay size={18} /> <span className="btn-label">Tout lire</span></button>}
						<button type="button" className="btn btn-primary" onClick={() => picker.current?.click()}><IconUpload size={18} /> <span className="btn-label">Envoyer</span></button>
					</div>
				</div>
				<input ref={picker} type="file" multiple hidden accept="audio/*,.flac,.opus,.m4a,.amr" onChange={(e) => { send(e.target.files); e.target.value = '' }} />
				{error && <p className="form-error media-note" role="alert">{error}</p>}
				{items === null ? <p className="muted media-note">Chargement…</p>
					: items.length === 0 && !error ? (
						<div className="empty">
							<span className="empty-icon"><IconAudio size={48} /></span>
							<h2>Aucun fichier audio pour l’instant</h2>
							<p>Envoyez votre musique et vos enregistrements pour les écouter ici. La lecture continue quand vous changez de page.</p>
							<button type="button" className="btn btn-primary empty-cta" onClick={() => picker.current?.click()}><IconUpload size={18} /> Envoyer de l’audio</button>
						</div>
					) : (
						<>
							<div className="media-filter">
								<Segmented<View> label="Classement" value={view} onChange={setView}
									options={[{ value: 'recent', label: 'Récents' }, { value: 'title', label: 'Titres' }, { value: 'artist', label: 'Artistes' }, { value: 'album', label: 'Albums' }]} />
							</div>
							{list.length === 0 && <p className="muted media-note">Aucun résultat pour « {q.trim()} ».</p>}
							<ul className="tracks">
								{list.map((i, n) => {
									const on = player.current?.id === i.id
									const h = heading(i)
									return (
										<Fragment key={i.id}>
											{h && (n === 0 || heading(list[n - 1]) !== h) && <li className="tracks-head"><h2>{h}</h2></li>}
											<li className={`track${on ? ' is-on' : ''}`}>
												<button type="button" className="track-main" onClick={() => (on ? player.toggle() : player.play(list, i))} aria-label={`${on && player.playing ? 'Pause' : 'Lire'} ${trackTitle(i)}`}>
													<span className="track-cover"><Cover item={i} /><span className="track-play">{on && player.playing ? <IconPause size={20} /> : <IconPlay size={20} />}</span></span>
													<span className="track-text"><strong>{trackTitle(i)}</strong><span className="muted">{[i.artist, i.album].filter(Boolean).join(' · ') || bytes(i.size)}</span></span>
												</button>
												<span className="track-time muted">{i.duration ? clock(i.duration) : ''}</span>
												<ActionMenu label={`Actions pour ${i.name}`} trigger={<IconMore />} actions={[
													{ label: 'Télécharger', icon: <IconDownload size={18} />, onSelect: () => downloadFile(i) },
													{ label: 'Voir dans Fichiers', icon: <IconFolder size={18} />, onSelect: () => navigate(i.parentId ? `/fichiers?dossier=${i.parentId}` : '/fichiers') },
													'separator',
													{ label: 'Supprimer', icon: <IconTrash size={18} />, danger: true, onSelect: () => void trash(i) },
												]} />
											</li>
										</Fragment>
									)
								})}
							</ul>
						</>
					)}
				<div ref={end} className="media-end" />
				{dragging && <div className="drop-overlay" aria-hidden="true"><IconUpload size={40} /><strong>Déposez pour envoyer dans « Audio »</strong></div>}
			</div>
			<UploadPanel uploads={uploads} onCancelAll={cancelAll} onClose={clear} />
		</AppShell>
	)
}
