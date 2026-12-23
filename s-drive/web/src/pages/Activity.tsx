import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { api, ApiError, type ActivityEntry, type ActivityFilter } from '../api'
import { AppShell } from '../components/AppShell'
import { useLive } from '../live'
import {
	IconActivity, IconAlert, IconEdit, IconKey, IconLink, IconLock, IconLogin, IconLogout, IconMove, IconRefresh, IconRestore, IconSearch,
	IconShield, IconTrash, IconUpload, IconFolderPlus, IconUser,
} from '../components/Icons'
import { byDay, useEndReached } from '../components/media/useMedia'
import { Segmented, useToast } from '../components/ui'
import { bytes, device } from '../format'

const FILTERS: { value: ActivityFilter; label: string }[] = [
	{ value: 'all', label: 'Tout' }, { value: 'added', label: 'Ajouts' }, { value: 'changed', label: 'Modifications' },
	{ value: 'removed', label: 'Suppressions' }, { value: 'security', label: 'Sécurité' },
]
const REFRESH_MS = 15_000

/** Actions identiques et rapprochées (40 photos envoyées d'un coup) : une seule ligne dépliable. */
type Group = { key: string; at: string; entries: ActivityEntry[] }
function group(list: ActivityEntry[]): Group[] {
	const out: Group[] = []
	for (const e of list) {
		const last = out[out.length - 1]
		const p = last?.entries[last.entries.length - 1]
		if (last && p?.item && e.item && p.type === e.type && p.source === e.source && p.item.path === e.item.path && p.item.kind === e.item.kind
			&& new Date(p.at).getTime() - new Date(e.at).getTime() < 10 * 60_000 && new Date(p.at).toDateString() === new Date(e.at).toDateString()) last.entries.push(e)
		else out.push({ key: e.id, at: e.at, entries: [e] })
	}
	return out
}

const time = (iso: string) => new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
const from = (e: ActivityEntry) => {
	switch (e.source) {
		case 'desktop': return 'application Windows'
		case 'webdav': return 'lecteur réseau'
		case 'api': return e.sourceName ?? 'application reliée'
		default: return ''
	}
}
const where = (path: string | null | undefined) => (path === null || path === undefined ? '' : path === '' ? 'dans Tous les fichiers' : `dans ${path.split('/').join(' › ')}`)

type Look = { icon: ReactNode; tone: 'good' | 'info' | 'warning' | 'critical' | 'neutral' }
function look(e: ActivityEntry): Look {
	const s = 18
	switch (e.type) {
		case 'file.created': return { icon: e.item?.kind === 'folder' ? <IconFolderPlus size={s} /> : <IconUpload size={s} />, tone: 'good' }
		case 'file.updated': return { icon: <IconEdit size={s} />, tone: 'info' }
		case 'file.moved': return { icon: <IconMove size={s} />, tone: 'info' }
		case 'file.restored': return { icon: <IconRestore size={s} />, tone: 'good' }
		case 'file.trashed': return { icon: <IconTrash size={s} />, tone: 'warning' }
		case 'file.deleted': return { icon: <IconTrash size={s} />, tone: 'critical' }
		case 'login.success': return { icon: <IconLogin size={s} />, tone: 'neutral' }
		case 'logout': return { icon: <IconLogout size={s} />, tone: 'neutral' }
		case 'login.failure': return { icon: <IconAlert size={s} />, tone: 'critical' }
		case 'password.change': return { icon: <IconLock size={s} />, tone: 'warning' }
		case 'app_password.create': case 'app_password.revoke': return { icon: <IconKey size={s} />, tone: 'info' }
		case 'user.update': return { icon: <IconUser size={s} />, tone: 'info' }
		default: return { icon: e.type.startsWith('share') || e.type.startsWith('integration') ? <IconLink size={s} /> : <IconShield size={s} />, tone: 'info' }
	}
}

const base = (p: string | null | undefined) => (p ?? '').split('/').pop() ?? ''
const dir = (p: string | null | undefined) => (p ?? '').split('/').slice(0, -1).join('/')

function sentence(g: Group): ReactNode {
	const e = g.entries[0]
	const n = g.entries.length
	const i = e.item
	if (i) {
		const folder = i.kind === 'folder'
		if (n > 1) {
			const what = `${n} ${folder ? 'dossiers' : 'fichiers'}`
			const verb: Record<string, string> = { 'file.created': folder ? 'créés' : 'ajoutés', 'file.updated': 'modifiés', 'file.moved': 'déplacés', 'file.trashed': 'mis à la corbeille', 'file.restored': 'restaurés', 'file.deleted': 'supprimés définitivement' }
			return <><strong>{what}</strong> {verb[e.type] ?? ''}</>
		}
		const name = <strong>{i.name}</strong>
		switch (e.type) {
			case 'file.created': return <>{name} {folder ? 'créé' : 'ajouté'}</>
			case 'file.updated': return <>{name} modifié{e.count > 1 ? ` ${e.count} fois` : ''}</>
			case 'file.moved': {
				const renamed = base(i.previousPath) !== i.name
				const moved = dir(i.previousPath) !== (i.path ?? '')
				return renamed && !moved ? <><strong>{base(i.previousPath)}</strong> renommé en {name}</>
					: renamed ? <><strong>{base(i.previousPath)}</strong> déplacé et renommé en {name}</> : <>{name} déplacé</>
			}
			case 'file.trashed': return <>{name} mis à la corbeille</>
			case 'file.restored': return <>{name} restauré</>
			case 'file.deleted': return <>{name} supprimé définitivement</>
		}
	}
	const m = e.meta ?? {}
	const str = (v: unknown) => (typeof v === 'string' ? `« ${v} »` : '')
	switch (e.type) {
		case 'login.success': return <>Connexion à votre compte</>
		case 'login.failure': return <>Tentative de connexion échouée</>
		case 'logout': return <>Déconnexion</>
		case 'password.change': return <>Mot de passe modifié</>
		case 'sessions.revoke': case 'session.revoke': return <>Session{e.type === 'sessions.revoke' ? 's' : ''} fermée{e.type === 'sessions.revoke' ? 's' : ''}{e.actor ? ` par ${e.actor}` : ''}</>
		case 'share.create': return <>Lien public créé {str(m.itemName)}</>
		case 'share.revoke': return <>Lien public révoqué {str(m.itemName)}{e.actor ? ` par ${e.actor}` : ''}</>
		case 'app_password.create': return <>Accès créé pour {str(m.name)}</>
		case 'app_password.revoke': return <>Accès révoqué pour {str(m.name)}</>
		case 'user.update': return <>Compte modifié{e.actor ? ` par ${e.actor}` : ''}</>
		case 'integration.create': return <>Application {str(m.name)} reliée à votre compte</>
		case 'integration.revoke': return <>Application {str(m.name)} détachée de votre compte</>
		case 'integration.rotate': return <>Nouveau code pour l’application {str(m.name)}</>
		case 'integration.update': return <>Application {str(m.name)} modifiée</>
		default: return <>{e.type}</>
	}
}

function detail(g: Group): string {
	const e = g.entries[0]
	if (e.item) {
		const size = g.entries.reduce((s, x) => s + (x.item?.size ?? 0), 0)
		return [
			e.type === 'file.moved' && dir(e.item.previousPath) !== (e.item.path ?? '') ? `de ${dir(e.item.previousPath).split('/').join(' › ') || 'Tous les fichiers'} vers ${(e.item.path ?? '').split('/').join(' › ') || 'Tous les fichiers'}` : where(e.item.path),
			e.item.kind === 'file' && size > 0 && e.type !== 'file.moved' ? bytes(size) : '',
			from(e),
		].filter(Boolean).join(' · ')
	}
	const d = device(e.userAgent)
	return [e.userAgent && d.os ? `${d.browser} sur ${d.os}` : '', e.ip ?? ''].filter(Boolean).join(' · ')
}

export function Activity() {
	const toast = useToast()
	const [filter, setFilter] = useState<ActivityFilter>('all')
	const [q, setQ] = useState('')
	const [term, setTerm] = useState('')
	const [items, setItems] = useState<ActivityEntry[] | null>(null)
	const [next, setNext] = useState<string | null>(null)
	const [error, setError] = useState('')
	const [open, setOpen] = useState<Set<string>>(new Set())
	const busy = useRef(false)
	const generation = useRef(0)

	useEffect(() => { const t = setTimeout(() => setTerm(q.trim()), 300); return () => clearTimeout(t) }, [q])

	const load = useCallback(async () => {
		const g = ++generation.current
		try {
			const r = await api.activity(filter, term, null)
			if (g !== generation.current) return
			setItems(r.items)
			setNext(r.next)
			setError('')
		} catch (e) {
			if (g !== generation.current) return
			setError(e instanceof ApiError ? e.message : 'Chargement impossible.')
			setItems((l) => l ?? [])
		}
	}, [filter, term])
	useEffect(() => { setItems(null); setOpen(new Set()); void load() }, [load])

	// Nouveautés ajoutées en tête, sans perdre ce qui est déjà déroulé (en temps réel, et par sécurité à intervalle)
	const tickRef = useRef<() => Promise<void>>(async () => {})
	useLive('files', () => { void tickRef.current() })
	useEffect(() => {
		const tick = async () => {
			if (document.hidden) return
			const g = generation.current
			try {
				const r = await api.activity(filter, term, null)
				if (g !== generation.current) return
				setItems((l) => {
					if (!l) return r.items
					const fresh = new Map(r.items.map((x) => [x.id, x]))
					const oldest = r.items.length ? new Date(r.items[r.items.length - 1].at).getTime() : 0
					return [...r.items, ...l.filter((x) => !fresh.has(x.id) && new Date(x.at).getTime() <= oldest)]
				})
			} catch { /* prochain essai */ }
		}
		tickRef.current = tick
		const t = setInterval(() => void tick(), REFRESH_MS)
		return () => clearInterval(t)
	}, [filter, term])

	const more = async () => {
		if (!next || busy.current) return
		busy.current = true
		const g = generation.current
		try {
			const r = await api.activity(filter, term, next)
			if (g === generation.current) {
				setItems((l) => { const known = new Set(l?.map((x) => x.id)); return [...(l ?? []), ...r.items.filter((x) => !known.has(x.id))] })
				setNext(r.next)
			}
		} catch { /* nouvel essai au prochain défilement */ } finally { busy.current = false }
	}
	const end = useEndReached(() => void more())
	const days = useMemo(() => byDay(group(items ?? [])), [items])

	const restore = async (e: ActivityEntry) => {
		try {
			const r = await api.restoreFile(e.item!.id)
			toast(r.name !== e.item!.name ? `Restauré sous le nom « ${r.name} ».` : `« ${r.name} » a été restauré.`)
			void load()
		} catch (err) { toast(err instanceof ApiError ? err.message : 'Restauration impossible.', 'critical') }
	}
	const action = (e: ActivityEntry) => {
		const i = e.item
		if (!i || i.state === 'gone') return null
		if (i.state === 'trashed') return e.type === 'file.trashed' ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => void restore(e)}><IconRestore size={16} /> Restaurer</button> : null
		const target = i.kind === 'folder' ? i.id : i.parentId
		return <Link className="btn btn-ghost btn-sm" to={target ? `/fichiers?dossier=${target}` : '/fichiers'}>{i.kind === 'folder' ? 'Ouvrir' : 'Afficher'}</Link>
	}

	return (
		<AppShell>
			<div className="media activity">
				<div className="media-head">
					<div className="media-title"><h1>Activité</h1><span className="muted">Vos 180 derniers jours, visibles par vous seul</span></div>
					<div className="media-actions">
						<label className="media-search"><IconSearch size={18} /><input type="search" placeholder="Nom d’un fichier" aria-label="Rechercher dans l’activité" value={q} onChange={(e) => setQ(e.target.value)} /></label>
						<button type="button" className="icon-btn" onClick={() => void load()} aria-label="Actualiser" title="Actualiser"><IconRefresh size={20} /></button>
					</div>
				</div>
				<div className="media-filter"><Segmented<ActivityFilter> label="Filtre" value={filter} onChange={setFilter} options={FILTERS} /></div>
				{error && <p className="form-error media-note" role="alert">{error}</p>}
				{items === null ? <p className="muted media-note">Chargement…</p>
					: items.length === 0 && !error ? (
						<div className="empty">
							<span className="empty-icon"><IconActivity size={48} /></span>
							<h2>{term ? 'Aucun résultat' : 'Rien à afficher'}</h2>
							<p>{term ? `Aucune activité sur un fichier contenant « ${term} ».` : 'Vos envois, modifications, suppressions et connexions apparaîtront ici.'}</p>
						</div>
					) : days.map((d) => (
						<section key={d.key} className="activity-day">
							<h2>{d.title}</h2>
							<ul>
								{d.items.map((g) => {
									const e = g.entries[0]
									const l = look(e)
									const many = g.entries.length > 1
									const isOpen = open.has(g.key)
									return (
										<li key={g.key}>
											<div className="activity-row">
												<span className={`activity-ico activity-ico--${l.tone}`}>{l.icon}</span>
												<div className="activity-text"><span>{sentence(g)}</span>{detail(g) && <span className="muted">{detail(g)}</span>}</div>
												<time className="muted" dateTime={e.at}>{time(e.at)}</time>
												<span className="activity-act">
													{many ? <button type="button" className="btn btn-ghost btn-sm" aria-expanded={isOpen}
														onClick={() => setOpen((s) => { const n = new Set(s); if (!n.delete(g.key)) n.add(g.key); return n })}>{isOpen ? 'Masquer' : 'Détail'}</button> : action(e)}
												</span>
											</div>
											{many && isOpen && (
												<ul className="activity-sub">
													{g.entries.map((x) => <li key={x.id}><span>{x.item?.name}</span><span className="muted">{x.item?.size ? bytes(x.item.size) : ''}</span>{action(x)}</li>)}
												</ul>
											)}
										</li>
									)
								})}
							</ul>
						</section>
					))}
				<div ref={end} className="media-end" />
			</div>
		</AppShell>
	)
}
