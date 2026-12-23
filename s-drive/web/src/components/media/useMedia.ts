import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, type MediaItem, type MediaKind } from '../../api'
import { useLive } from '../../live'

/** Médiathèque chargée au fil du défilement ; relue tant que des vignettes sont en préparation. */
export function useMedia(kind: MediaKind) {
	const [items, setItems] = useState<MediaItem[] | null>(null)
	const [next, setNext] = useState<string | null>(null)
	const [total, setTotal] = useState<{ n: number; bytes: number }>({ n: 0, bytes: 0 })
	const [error, setError] = useState('')
	const busy = useRef(false)
	const again = useRef(false)
	const shown = useRef(0)
	shown.current = items?.length ?? 0

	/** Relit tout ce qui est déjà affiché (par pages de 500 au plus). */
	const reload = useCallback(async () => {
		if (busy.current) { again.current = true; return }
		busy.current = true
		again.current = false
		try {
			const want = Math.max(200, shown.current)
			let list: MediaItem[] = []
			let cursor: string | null = null
			do {
				const r = await api.media(kind, cursor, Math.min(500, want - list.length))
				if (r.total !== undefined) setTotal({ n: r.total, bytes: r.bytes ?? 0 })
				list = list.concat(r.items)
				cursor = r.next
			} while (cursor && list.length < want)
			setItems(list)
			setNext(cursor)
			setError('')
		} catch (e) {
			setError(e instanceof ApiError ? e.message : 'Chargement impossible.')
			setItems((l) => l ?? [])
		} finally {
			busy.current = false
			if (again.current) setTimeout(() => void reload(), 300)
		}
	}, [kind])

	const more = useCallback(async () => {
		if (busy.current || !next) return
		busy.current = true
		try {
			const r = await api.media(kind, next, 200)
			setItems((l) => {
				const known = new Set(l?.map((x) => x.id))
				return [...(l ?? []), ...r.items.filter((x) => !known.has(x.id))]
			})
			setNext(r.next)
		} catch { /* nouvel essai au prochain défilement */ } finally {
			busy.current = false
		}
	}, [kind, next])

	useEffect(() => { void reload() }, [reload])
	// Nouveau fichier (autre appareil) ou analyse terminée : la galerie se met à jour seule
	useLive(['files', 'media'], () => { void reload() })
	useEffect(() => {
		if (!items?.some((i) => !i.ready)) return
		const t = setTimeout(() => void reload(), 3000)
		return () => clearTimeout(t)
	}, [items, reload])
	// De retour sur l'onglet : nouveautés envoyées depuis un autre appareil
	useEffect(() => {
		const on = () => { if (!document.hidden) void reload() }
		document.addEventListener('visibilitychange', on)
		return () => document.removeEventListener('visibilitychange', on)
	}, [reload])

	const remove = useCallback((ids: Set<string>) => {
		setItems((l) => l?.filter((x) => !ids.has(x.id)) ?? null)
		setTotal((t) => ({ ...t, n: Math.max(0, t.n - ids.size) }))
	}, [])

	return { items, total, error, hasMore: next !== null, more, reload, remove }
}

/** Repère de fin de liste : charge la suite un peu avant d'y arriver. */
export function useEndReached(onEnd: () => void) {
	const ref = useRef<HTMLDivElement>(null)
	const cb = useRef(onEnd)
	cb.current = onEnd
	useEffect(() => {
		const el = ref.current
		if (!el) return
		const io = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) cb.current() }, { rootMargin: '800px' })
		io.observe(el)
		return () => io.disconnect()
	})
	return ref
}

/** « 1:02:03 » ou « 3:07 » */
export function clock(seconds: number | null | undefined): string {
	if (!seconds || !Number.isFinite(seconds)) return '0:00'
	const s = Math.floor(seconds)
	const h = Math.floor(s / 3600)
	const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0')
	return `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`
}

const dayKey = (iso: string) => new Date(iso).toLocaleDateString('sv-SE')
export function dayTitle(iso: string): string {
	const d = new Date(iso)
	const today = new Date()
	if (dayKey(iso) === dayKey(today.toISOString())) return 'Aujourd’hui'
	if (dayKey(iso) === dayKey(new Date(today.getTime() - 86400_000).toISOString())) return 'Hier'
	const s = d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) })
	return s.charAt(0).toUpperCase() + s.slice(1)
}
/** Regroupe une liste déjà triée par date. */
export function byDay<T extends { at: string }>(list: T[]): { key: string; title: string; items: T[] }[] {
	const out: { key: string; title: string; items: T[] }[] = []
	for (const i of list) {
		const key = dayKey(i.at)
		const last = out[out.length - 1]
		if (last?.key === key) last.items.push(i)
		else out.push({ key, title: dayTitle(i.at), items: [i] })
	}
	return out
}
