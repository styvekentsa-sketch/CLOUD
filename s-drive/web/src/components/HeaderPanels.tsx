import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api, type AppNotification, type Contact, type FileItem } from '../api'
import { useAuth } from '../auth'
import { ago, bytes, dateTime } from '../format'
import { Avatar } from './Avatar'
import {
	IconAlert, IconArrowRight, IconAudio, IconBell, IconContacts, IconFile, IconFolder, IconKey, IconPhoto,
	IconSearch, IconSettings, IconShield, IconUser, IconVideo, IconX,
} from './Icons'
import { APPS } from './AppShell'
import { useToast } from './ui'
import { useLive } from '../live'

// =============================================================================
//  Boutons de la barre du haut : recherche globale, notifications, contacts.
//  Chacun ouvre un panneau flottant (fermeture : clic à côté, Échap, changement de page).
// =============================================================================

function usePanel() {
	const [open, setOpen] = useState(false)
	const ref = useRef<HTMLDivElement>(null)
	const trigger = useRef<HTMLButtonElement>(null)
	const close = useCallback((focus = false) => {
		setOpen(false)
		if (focus) trigger.current?.focus()
	}, [])
	useEffect(() => {
		if (!open) return
		const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
		const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); close(true) } }
		document.addEventListener('pointerdown', onDown)
		document.addEventListener('keydown', onKey)
		return () => {
			document.removeEventListener('pointerdown', onDown)
			document.removeEventListener('keydown', onKey)
		}
	}, [open, close])
	return { open, setOpen, close, ref, trigger }
}

/** En-tête des panneaux en plein écran sur téléphone : titre + fermeture (pas d'Échap sur mobile). */
function MobileHead({ title, onClose }: { title: string; onClose: () => void }) {
	return (
		<div className="hpanel-mhead">
			<strong>{title}</strong>
			<button type="button" className="icon-btn" onClick={onClose} aria-label="Fermer"><IconX size={22} /></button>
		</div>
	)
}

// --- Recherche -------------------------------------------------------------------------
type Hit = { key: string; icon: ReactNode; title: string; sub: string; go: () => void }

// Fonction (et non constante) : APPS vient d'AppShell, qui importe ce fichier
const pagesList = () => [
	...APPS.map((a) => ({ to: a.to, label: a.label, sub: 'Application', Icon: a.Icon })),
	{ to: '/fichiers/recents', label: 'Fichiers récents', sub: 'Fichiers', Icon: IconFile },
	{ to: '/fichiers/corbeille', label: 'Fichiers supprimés (corbeille)', sub: 'Fichiers', Icon: IconFile },
]
const ADMIN_PAGES = [
	{ to: '/tableau-de-bord/comptes', label: 'Comptes utilisateurs', sub: 'Administration', Icon: IconUser },
	{ to: '/tableau-de-bord/sessions', label: 'Sessions', sub: 'Administration', Icon: IconShield },
	{ to: '/tableau-de-bord/partages', label: 'Partages publics', sub: 'Administration', Icon: IconShield },
	{ to: '/tableau-de-bord/journal', label: 'Journal de sécurité', sub: 'Administration', Icon: IconShield },
	{ to: '/tableau-de-bord/serveur', label: 'Serveur VPS (disque, mémoire)', sub: 'Administration', Icon: IconSettings },
	{ to: '/tableau-de-bord/systeme', label: 'Système et maintenance', sub: 'Administration', Icon: IconSettings },
	{ to: '/tableau-de-bord/parametres', label: 'Paramètres de la plateforme', sub: 'Administration', Icon: IconSettings },
]
const norm = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

function fileIcon(f: FileItem) {
	if (f.kind === 'folder') return <IconFolder size={20} />
	const m = f.mime ?? ''
	return m.startsWith('image/') ? <IconPhoto size={20} /> : m.startsWith('video/') ? <IconVideo size={20} />
		: m.startsWith('audio/') ? <IconAudio size={20} /> : <IconFile size={20} />
}

export function SearchButton() {
	const p = usePanel()
	const { user } = useAuth()
	const navigate = useNavigate()
	const [q, setQ] = useState('')
	const [files, setFiles] = useState<FileItem[] | null>(null)
	const [active, setActive] = useState(0)
	const input = useRef<HTMLInputElement>(null)

	// Raccourcis : Ctrl+K (ou ⌘K), ou « / » hors d'un champ de saisie
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const typing = (e.target as HTMLElement)?.closest('input, textarea, select, [contenteditable="true"]')
			if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !typing)) {
				e.preventDefault()
				p.setOpen(true)
			}
		}
		document.addEventListener('keydown', onKey)
		return () => document.removeEventListener('keydown', onKey)
	}, [p])
	useEffect(() => { if (p.open) setTimeout(() => input.current?.focus(), 20); else { setQ(''); setFiles(null) } }, [p.open])

	// Recherche dans les fichiers, 250 ms après la dernière frappe
	useEffect(() => {
		const term = q.trim()
		if (term.length < 2) { setFiles(null); return }
		let gone = false
		const t = setTimeout(() => {
			api.searchFiles(term).then((r) => { if (!gone) setFiles(r.items.slice(0, 8)) }).catch(() => { if (!gone) setFiles([]) })
		}, 250)
		return () => { gone = true; clearTimeout(t) }
	}, [q])
	useEffect(() => setActive(0), [q, files])

	const go = (to: string) => { p.close(); navigate(to) }
	const term = norm(q.trim())
	const pages = term ? [...pagesList(), ...(user?.role === 'admin' ? ADMIN_PAGES : [])].filter((x) => norm(x.label).includes(term)).slice(0, 5) : []
	const hits: Hit[] = [
		...(files ?? []).map((f) => ({
			key: f.id, icon: fileIcon(f), title: f.name,
			sub: f.kind === 'folder' ? 'Dossier' : `${bytes(f.size)} · modifié ${ago(f.updatedAt)}`,
			go: () => go(f.kind === 'folder' ? `/fichiers?dossier=${f.id}` : f.parentId ? `/fichiers?dossier=${f.parentId}` : '/fichiers'),
		})),
		...pages.map((x) => ({ key: x.to, icon: <x.Icon size={20} />, title: x.label, sub: x.sub, go: () => go(x.to) })),
	]
	const onKeyDown = (e: ReactKeyboardEvent) => {
		if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, Math.max(0, hits.length - 1))) }
		if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)) }
		if (e.key === 'Enter') {
			e.preventDefault()
			if (hits[active]) hits[active].go()
			else if (q.trim()) go(`/fichiers?q=${encodeURIComponent(q.trim())}`)
		}
	}

	return (
		<div className="hpanel-wrap" ref={p.ref}>
			<button ref={p.trigger} type="button" className={`header-btn${p.open ? ' is-open' : ''}`} aria-label="Rechercher" title="Rechercher (Ctrl+K)"
				aria-expanded={p.open} onClick={() => p.setOpen((o) => !o)}>
				<IconSearch />
			</button>
			{p.open && (
				<div className="popover hpanel hpanel--search" role="dialog" aria-label="Recherche">
					<MobileHead title="Recherche" onClose={() => p.close(true)} />
					<div className="hsearch-box">
						<IconSearch size={20} />
						<input ref={input} type="search" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKeyDown}
							placeholder="Rechercher des fichiers, dossiers, pages…" aria-label="Rechercher" role="combobox" aria-expanded={hits.length > 0} />
						<kbd>Échap</kbd>
					</div>
					{term.length === 0 ? (
						<p className="hpanel-empty">Tapez au moins 2 lettres. Astuce : <kbd>Ctrl</kbd> + <kbd>K</kbd> ou <kbd>/</kbd> ouvre la recherche depuis n’importe quelle page.</p>
					) : (
						<ul className="hlist" role="listbox">
							{hits.map((h, i) => (
								<li key={h.key} role="option" aria-selected={i === active}>
									<button type="button" className={`hitem${i === active ? ' is-active' : ''}`} onMouseEnter={() => setActive(i)} onClick={h.go}>
										<span className="hitem-icon">{h.icon}</span>
										<span className="hitem-text"><strong>{h.title}</strong><span>{h.sub}</span></span>
									</button>
								</li>
							))}
							{files === null && q.trim().length >= 2 && <li className="hpanel-empty">Recherche…</li>}
							{files !== null && hits.length === 0 && <li className="hpanel-empty">Aucun résultat pour « {q.trim()} ».</li>}
						</ul>
					)}
					{q.trim().length >= 2 && (
						<button type="button" className="hpanel-foot" onClick={() => go(`/fichiers?q=${encodeURIComponent(q.trim())}`)}>
							Voir tous les résultats dans Fichiers <IconArrowRight size={16} />
						</button>
					)}
				</div>
			)}
		</div>
	)
}

// --- Notifications ---------------------------------------------------------------------
const TONE_ICON: Record<AppNotification['kind'], ReactNode> = {
	new_device: <IconShield size={20} />,
	login_failures: <IconAlert size={20} />,
	password_changed: <IconKey size={20} />,
	sessions_revoked: <IconShield size={20} />,
	account_changed: <IconUser size={20} />,
	storage: <IconAlert size={20} />,
	password_reset: <IconKey size={20} />,
	reset_request: <IconKey size={20} />,
}

export function NotificationsButton() {
	const p = usePanel()
	const navigate = useNavigate()
	const [data, setData] = useState<{ items: AppNotification[]; unread: number } | null>(null)
	const toast = useToast()
	// Notifications déjà vues dans cet onglet : seules les nouvelles s'affichent en bulle
	const seen = useRef<Set<string> | null>(null)
	const load = useCallback(() => api.notifications().then((d) => {
		setData(d)
		const first = seen.current === null
		const known = seen.current ?? new Set<string>()
		const fresh = d.items.filter((n) => n.unread && !known.has(n.id))
		for (const n of d.items) known.add(n.id)
		seen.current = known
		if (!first) {
			for (const n of fresh.slice(0, 3)) toast(`🔔 ${n.title}`, n.tone === 'critical' ? 'critical' : 'good')
		}
	}).catch(() => {}), [toast])

	// Chargement au démarrage, puis en temps réel dès que le serveur signale du nouveau
	// (et toutes les 5 minutes par sécurité, ex. alerte de stockage qui n'est pas un événement)
	useLive('notifications', () => { void load() })
	useEffect(() => {
		void load()
		const t = setInterval(load, 300_000)
		return () => clearInterval(t)
	}, [load])

	const toggle = () => {
		const opening = !p.open
		p.setOpen(opening)
		if (opening) void load()
	}
	const markRead = async () => {
		await api.markNotificationsRead().catch(() => {})
		setData((d) => (d ? { items: d.items.map((n) => ({ ...n, unread: false })), unread: 0 } : d))
	}
	const unread = data?.unread ?? 0

	return (
		<div className="hpanel-wrap" ref={p.ref}>
			<button ref={p.trigger} type="button" className={`header-btn${p.open ? ' is-open' : ''}`} onClick={toggle} aria-expanded={p.open}
				aria-label={unread ? `Notifications (${unread} non lue${unread > 1 ? 's' : ''})` : 'Notifications'} title="Notifications">
				<IconBell />
				{unread > 0 && <span className="hbadge" aria-hidden="true">{unread > 9 ? '9+' : unread}</span>}
			</button>
			{p.open && (
				<div className="popover hpanel" role="dialog" aria-label="Notifications">
					<header className="hpanel-head">
						<strong>Notifications</strong>
						{unread > 0 && <button type="button" className="hpanel-link" onClick={markRead}>Tout marquer comme lu</button>}
						<button type="button" className="icon-btn hpanel-x" onClick={() => p.close(true)} aria-label="Fermer"><IconX size={22} /></button>
					</header>
					{!data ? <p className="hpanel-empty">Chargement…</p> : data.items.length === 0 ? (
						<div className="hpanel-blank">
							<IconBell size={36} />
							<strong>Aucune notification</strong>
							<span>Vous serez prévenu ici d’une connexion inhabituelle, d’un espace presque plein, etc.</span>
						</div>
					) : (
						<ul className="hlist">
							{data.items.map((n) => (
								<li key={n.id}>
									<div className={`hnotif hnotif--${n.tone}${n.unread ? ' is-unread' : ''}`}
										role={n.link ? 'button' : undefined} tabIndex={n.link ? 0 : undefined}
										onClick={n.link ? () => { p.close(); navigate(n.link!) } : undefined}>
										<span className="hitem-icon">{TONE_ICON[n.kind]}</span>
										<span className="hitem-text">
											<strong>{n.title}</strong>
											<span className="hnotif-text">{n.text}</span>
											<time dateTime={n.at} title={dateTime(n.at)}>{n.kind === 'storage' ? 'Maintenant' : ago(n.at)}</time>
										</span>
										{n.unread && <span className="hdot" aria-label="Non lue" />}
									</div>
								</li>
							))}
						</ul>
					)}
					<button type="button" className="hpanel-foot" onClick={() => { p.close(); window.dispatchEvent(new CustomEvent('sdrive:open-prefs')) }}>
						Choisir les notifications reçues <IconSettings size={16} />
					</button>
				</div>
			)}
		</div>
	)
}

// --- Contacts --------------------------------------------------------------------------
export function ContactsButton() {
	const p = usePanel()
	const { user } = useAuth()
	const [q, setQ] = useState('')
	const [list, setList] = useState<Contact[] | null>(null)
	const [copied, setCopied] = useState<string | null>(null)

	// Téléphone : ouvert depuis l'onglet « Plus » (le bouton n'est pas dans la barre du haut)
	useEffect(() => {
		const open = () => setTimeout(() => p.setOpen(true), 0)
		window.addEventListener('sdrive:open-contacts', open)
		return () => window.removeEventListener('sdrive:open-contacts', open)
	}, [p])

	useEffect(() => {
		if (!p.open) { setQ(''); return }
		let gone = false
		const t = setTimeout(() => {
			api.contacts(q.trim()).then((r) => { if (!gone) setList(r.contacts) }).catch(() => { if (!gone) setList([]) })
		}, q ? 200 : 0)
		return () => { gone = true; clearTimeout(t) }
	}, [p.open, q])

	const copy = async (c: Contact) => {
		try {
			await navigator.clipboard.writeText(c.username)
			setCopied(c.id)
			setTimeout(() => setCopied(null), 1500)
		} catch { /* presse-papiers indisponible */ }
	}
	const isAdmin = user?.role === 'admin'

	return (
		<div className="hpanel-wrap" ref={p.ref}>
			<button ref={p.trigger} type="button" className={`header-btn${p.open ? ' is-open' : ''}`} aria-label="Contacts" title="Contacts"
				aria-expanded={p.open} onClick={() => p.setOpen((o) => !o)}>
				<IconContacts />
			</button>
			{p.open && (
				<div className="popover hpanel" role="dialog" aria-label="Contacts">
					<MobileHead title="Contacts" onClose={() => p.close(true)} />
					<div className="hsearch-box hsearch-box--small">
						<IconSearch size={18} />
						<input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Rechercher un membre…" aria-label="Rechercher un membre" autoFocus />
						{q && <button type="button" className="icon-btn" aria-label="Effacer" onClick={() => setQ('')}><IconX size={16} /></button>}
					</div>
					{!list ? <p className="hpanel-empty">Chargement…</p> : list.length === 0 ? (
						<div className="hpanel-blank">
							<IconContacts size={36} />
							<strong>{q ? 'Aucun membre trouvé' : 'Vous êtes seul pour l’instant'}</strong>
							<span>{q ? 'Essayez un autre nom ou identifiant.' : isAdmin ? 'Invitez des personnes depuis l’administration.' : 'Les autres membres de S-Drive apparaîtront ici.'}</span>
							{isAdmin && !q && <Link className="btn btn-secondary" to="/tableau-de-bord/comptes" onClick={() => p.close()}>Gérer les comptes</Link>}
						</div>
					) : (
						<ul className="hlist">
							{list.map((c) => (
								<li key={c.id} className="hcontact">
									<Avatar name={c.displayName} seed={c.username} size={36} status={c.online ? 'online' : undefined} />
									<span className="hitem-text">
										<strong>{c.displayName}{c.role === 'admin' && <span className="hrole">Admin</span>}</strong>
										<span>@{c.username}{c.email ? ` · ${c.email}` : ''}</span>
										<span className="hmuted">{c.online ? 'En ligne' : c.lastSeenAt ? `Vu ${ago(c.lastSeenAt)}` : 'Jamais connecté'}</span>
									</span>
									<span className="hcontact-actions">
										<button type="button" className="hpanel-link" onClick={() => copy(c)}>{copied === c.id ? 'Copié ✓' : 'Copier l’identifiant'}</button>
										{c.email && <a className="hpanel-link" href={`mailto:${c.email}`}>E-mail</a>}
									</span>
								</li>
							))}
						</ul>
					)}
					{isAdmin && (
						<Link className="hpanel-foot" to="/tableau-de-bord/comptes" onClick={() => p.close()}>
							Gérer les comptes <IconArrowRight size={16} />
						</Link>
					)}
				</div>
			)}
		</div>
	)
}
