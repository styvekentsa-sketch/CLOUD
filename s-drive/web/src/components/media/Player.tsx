import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { fileUrl, thumbUrl, type MediaItem } from '../../api'
import { useAuth } from '../../auth'
import { IconAudio, IconNext, IconPause, IconPlay, IconPrevious, IconRepeat, IconShuffle, IconVolume, IconX } from '../Icons'
import { useToast } from '../ui'
import { clock } from './useMedia'

// Lecteur audio de l'application : la musique continue d'une page à l'autre.
// Touches multimédias et écran verrouillé du téléphone : Media Session.

type Repeat = 'off' | 'all' | 'one'
type PlayerState = {
	current: MediaItem | null
	playing: boolean
	play: (list: MediaItem[], item: MediaItem) => void
	toggle: () => void
	/** Retire un morceau supprimé de la file. */
	drop: (id: string) => void
}
const Ctx = createContext<PlayerState | null>(null)
export function usePlayer(): PlayerState {
	const c = useContext(Ctx)
	if (!c) throw new Error('usePlayer hors de PlayerProvider')
	return c
}

export const trackTitle = (i: MediaItem) => i.title || i.name.replace(/\.[^.]+$/, '')

function shuffled<T>(list: T[], first: T): T[] {
	const rest = list.filter((x) => x !== first)
	for (let i = rest.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[rest[i], rest[j]] = [rest[j], rest[i]]
	}
	return [first, ...rest]
}
const pref = (k: string) => { try { return localStorage.getItem(`sdrive-player-${k}`) } catch { return null } }
const setPref = (k: string, v: string) => { try { localStorage.setItem(`sdrive-player-${k}`, v) } catch { /* navigation privée */ } }

export function PlayerProvider({ children }: { children: ReactNode }) {
	const { user } = useAuth()
	const toast = useToast()
	const audio = useRef<HTMLAudioElement>(null)
	const [order, setOrder] = useState<MediaItem[]>([])
	const [source, setSource] = useState<MediaItem[]>([])
	const [current, setCurrent] = useState<MediaItem | null>(null)
	const [playing, setPlaying] = useState(false)
	const [time, setTime] = useState(0)
	const [length, setLength] = useState(0)
	const [shuffle, setShuffle] = useState(pref('shuffle') === '1')
	const [repeat, setRepeat] = useState<Repeat>((pref('repeat') as Repeat) ?? 'off')
	const [volume, setVolume] = useState(() => { const v = Number(pref('volume') ?? 1); return v >= 0 && v <= 1 ? v : 1 })
	const errors = useRef(0)

	const start = useCallback((i: MediaItem) => {
		const a = audio.current!
		setCurrent(i)
		setTime(0)
		setLength(i.duration ?? 0)
		a.src = fileUrl(i.id, true)
		void a.play().catch(() => { /* bloqué ou illisible : onError / bouton lecture */ })
	}, [])
	const stop = useCallback(() => {
		const a = audio.current
		if (a) { a.pause(); a.removeAttribute('src'); a.load() }
		setCurrent(null)
		setOrder([])
		setSource([])
	}, [])

	const step = useCallback((n: number, auto = false) => {
		if (!current) return
		if (auto && repeat === 'one') { audio.current!.currentTime = 0; void audio.current!.play().catch(() => {}); return }
		const at = order.findIndex((x) => x.id === current.id)
		let to = at + n
		if (to >= order.length) {
			if (auto && repeat === 'off') return
			to = 0
		}
		if (to < 0) to = order.length - 1
		if (order[to]) start(order[to])
	}, [current, order, repeat, start])
	const previous = useCallback(() => {
		// Au-delà de 3 s : reprend le morceau au début, comme tous les lecteurs
		if (audio.current && audio.current.currentTime > 3) audio.current.currentTime = 0
		else step(-1)
	}, [step])
	const toggle = useCallback(() => {
		const a = audio.current!
		if (a.paused) void a.play().catch(() => {})
		else a.pause()
	}, [])
	const play = useCallback((list: MediaItem[], i: MediaItem) => {
		errors.current = 0
		setSource(list)
		setOrder(shuffle ? shuffled(list, i) : list)
		start(i)
	}, [shuffle, start])
	const drop = useCallback((id: string) => {
		setSource((l) => l.filter((x) => x.id !== id))
		setOrder((l) => l.filter((x) => x.id !== id))
		if (current?.id === id) { if (order.length > 1) step(1); else stop() }
	}, [current, order, step, stop])
	const toggleShuffle = () => {
		const on = !shuffle
		setShuffle(on)
		setPref('shuffle', on ? '1' : '0')
		if (current) setOrder(on ? shuffled(source, source.find((x) => x.id === current.id) ?? current) : source)
	}
	const cycleRepeat = () => {
		const r: Repeat = repeat === 'off' ? 'all' : repeat === 'all' ? 'one' : 'off'
		setRepeat(r)
		setPref('repeat', r)
	}
	useEffect(() => { if (audio.current) audio.current.volume = volume; setPref('volume', String(volume)) }, [volume])
	// Déconnexion : la musique s'arrête
	useEffect(() => { if (!user) stop() }, [user, stop])
	// Place réservée à la barre en bas de page
	useEffect(() => {
		document.documentElement.classList.toggle('has-player', !!current)
		return () => document.documentElement.classList.remove('has-player')
	}, [current])

	useEffect(() => {
		if (!('mediaSession' in navigator)) return
		const ms = navigator.mediaSession
		ms.metadata = current ? new MediaMetadata({
			title: trackTitle(current), artist: current.artist ?? '', album: current.album ?? '',
			artwork: current.thumb ? [{ src: new URL(thumbUrl(current, 'grid'), location.href).href, type: 'image/webp' }] : [],
		}) : null
		const on = (a: MediaSessionAction, h: MediaSessionActionHandler) => { try { ms.setActionHandler(a, current ? h : null) } catch { /* action inconnue */ } }
		on('play', toggle)
		on('pause', toggle)
		on('previoustrack', previous)
		on('nexttrack', () => step(1))
		on('seekto', (d) => { if (audio.current && d.seekTime !== undefined && d.seekTime !== null) audio.current.currentTime = d.seekTime })
	}, [current, toggle, previous, step])

	const onError = () => {
		if (!current || !audio.current?.getAttribute('src')) return
		toast(`« ${trackTitle(current)} » ne peut pas être lu par ce navigateur.`, 'critical')
		setPlaying(false)
		// Passe au suivant, sans tourner en rond si tout est illisible
		if (++errors.current < Math.min(3, order.length)) step(1)
	}

	const value = useMemo(() => ({ current, playing, play, toggle, drop }), [current, playing, play, toggle, drop])
	const REPEAT = { off: 'Répétition désactivée', all: 'Répéter la liste', one: 'Répéter ce morceau' }
	return (
		<Ctx.Provider value={value}>
			{children}
			<audio ref={audio} preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => step(1, true)} onError={onError}
				onPlaying={() => { errors.current = 0 }}
				onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
				onDurationChange={(e) => { if (Number.isFinite(e.currentTarget.duration)) setLength(e.currentTarget.duration) }} />
			{current && createPortal(
				<section className="player" aria-label="Lecteur audio">
					<input className="player-seek" type="range" min={0} max={Math.max(1, length)} step={0.5} value={Math.min(time, length)} aria-label="Position"
						aria-valuetext={`${clock(time)} sur ${clock(length)}`} style={{ '--p': `${length ? (time / length) * 100 : 0}%` } as React.CSSProperties}
						onChange={(e) => { const t = Number(e.target.value); setTime(t); if (audio.current) audio.current.currentTime = t }} />
					<div className="player-track">
						<Cover item={current} size={44} />
						<div><strong title={trackTitle(current)}>{trackTitle(current)}</strong><span className="muted">{current.artist ?? 'Artiste inconnu'}</span></div>
					</div>
					<div className="player-controls">
						<button type="button" className={`icon-btn player-extra${shuffle ? ' is-on' : ''}`} onClick={toggleShuffle} aria-pressed={shuffle} aria-label="Lecture aléatoire" title="Lecture aléatoire"><IconShuffle size={18} /></button>
						<button type="button" className="icon-btn" onClick={previous} aria-label="Précédent"><IconPrevious size={22} /></button>
						<button type="button" className="player-play" onClick={toggle} aria-label={playing ? 'Pause' : 'Lecture'}>{playing ? <IconPause size={22} /> : <IconPlay size={22} />}</button>
						<button type="button" className="icon-btn" onClick={() => step(1)} aria-label="Suivant"><IconNext size={22} /></button>
						<button type="button" className={`icon-btn player-extra${repeat !== 'off' ? ' is-on' : ''}`} onClick={cycleRepeat} aria-label={REPEAT[repeat]} title={REPEAT[repeat]}><IconRepeat size={18} />{repeat === 'one' && <span className="player-one">1</span>}</button>
					</div>
					<div className="player-side">
						<span className="muted player-time">{clock(time)} / {clock(length)}</span>
						<label className="player-volume"><IconVolume size={18} /><input type="range" min={0} max={1} step={0.02} value={volume} onChange={(e) => setVolume(Number(e.target.value))} aria-label="Volume" /></label>
						<button type="button" className="icon-btn" onClick={stop} aria-label="Fermer le lecteur"><IconX size={18} /></button>
					</div>
				</section>, document.body)}
		</Ctx.Provider>
	)
}

export function Cover({ item, size = 40 }: { item: MediaItem; size?: number }) {
	return (
		<span className="cover" style={{ width: size, height: size }}>
			{item.thumb ? <img src={thumbUrl(item, 'grid')} alt="" loading="lazy" decoding="async" /> : <IconAudio size={size * 0.5} />}
		</span>
	)
}
