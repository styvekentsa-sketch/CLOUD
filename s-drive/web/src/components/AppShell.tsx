import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth'
import { Avatar } from './Avatar'
import { LogoHeader } from './Logo'
import { useToast } from './ui'
import { ProfileDialog } from './account/ProfileDialog'
import { PreferencesDialog } from './account/PreferencesDialog'
import {
	IconActivity, IconAudio, IconContacts, IconDashboard, IconDevice, IconDownload, IconFolder,
	IconLogout, IconMenu, IconMore, IconPhoto, IconSettings, IconUser, IconVideo,
} from './Icons'
import { Sheet } from './ui'
import { ContactsButton, NotificationsButton, SearchButton } from './HeaderPanels'

// Barre du haut : mêmes applications, même ordre que la version Nextcloud.
export const APPS = [
	{ to: '/tableau-de-bord', label: 'Tableau de bord', Icon: IconDashboard },
	{ to: '/fichiers', label: 'Fichiers', Icon: IconFolder },
	{ to: '/photos', label: 'Photos', Icon: IconPhoto },
	{ to: '/activite', label: 'Activité', Icon: IconActivity },
	{ to: '/videos', label: 'Vidéos', Icon: IconVideo },
	{ to: '/audio', label: 'Audio', Icon: IconAudio },
	{ to: '/application', label: 'Application', Icon: IconDownload },
]

function UserMenu() {
	const { user, logout } = useAuth()
	const navigate = useNavigate()
	const location = useLocation()
	const toast = useToast()
	const [open, setOpen] = useState(false)
	const [dialog, setDialog] = useState<'profile' | 'prefs' | null>(null)
	const [leaving, setLeaving] = useState(false)
	const ref = useRef<HTMLDivElement>(null)
	const trigger = useRef<HTMLButtonElement>(null)

	const close = (focusTrigger = false) => {
		setOpen(false)
		if (focusTrigger) trigger.current?.focus()
	}

	// Fermeture : clic ou toucher en dehors, Échap, changement de page
	useEffect(() => {
		if (!open) return
		const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') { e.preventDefault(); close(true); return }
			if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
			const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])]
			if (!items.length) return
			e.preventDefault()
			const i = items.indexOf(document.activeElement as HTMLButtonElement)
			items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus()
		}
		document.addEventListener('pointerdown', onDown)
		document.addEventListener('keydown', onKey)
		ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
		return () => {
			document.removeEventListener('pointerdown', onDown)
			document.removeEventListener('keydown', onKey)
		}
	}, [open]) // eslint-disable-line react-hooks/exhaustive-deps
	useEffect(() => { setOpen(false) }, [location.pathname])
	// « Choisir les notifications reçues » (panneau des notifications) ouvre les paramètres personnels
	useEffect(() => {
		const open = () => setDialog('prefs')
		window.addEventListener('sdrive:open-prefs', open)
		return () => window.removeEventListener('sdrive:open-prefs', open)
	}, [])

	const signOut = async () => {
		setOpen(false)
		setLeaving(true)
		try {
			await logout()
			navigate('/connexion', { replace: true })
		} catch {
			setLeaving(false)
			toast('Déconnexion impossible : vérifiez votre connexion et réessayez.', 'critical')
		}
	}

	if (!user) return null
	return (
		<div className="user-menu" ref={ref}>
			<button ref={trigger} type="button" className="header-btn user-menu-trigger" onClick={() => setOpen((o) => !o)}
				aria-haspopup="menu" aria-expanded={open} aria-label="Menu du compte" disabled={leaving}>
				<Avatar name={user.displayName} seed={user.username} status="online" />
			</button>
			{open && (
				<div className="popover user-menu-pop" role="menu" aria-label="Menu du compte">
					<div className="user-menu-head">
						<Avatar name={user.displayName} seed={user.username} size={44} />
						<div>
							<strong>{user.displayName}</strong>
							<span>{user.email}</span>
						</div>
					</div>
					<button type="button" role="menuitem" className="menu-item" onClick={() => { setOpen(false); setDialog('profile') }}>
						<IconUser /> <span>Voir le profil</span>
					</button>
					<button type="button" role="menuitem" className="menu-item" onClick={() => { setOpen(false); setDialog('prefs') }}>
						<IconSettings /> <span>Paramètres personnels</span>
					</button>
					<button type="button" role="menuitem" className="menu-item" onClick={() => { setOpen(false); navigate('/appareils') }}>
						<IconDevice /> <span>Clients & appareils</span>
					</button>
					<hr className="menu-sep" />
					<button type="button" role="menuitem" className="menu-item" onClick={signOut}>
						<IconLogout /> <span>Se déconnecter</span>
					</button>
				</div>
			)}
			<ProfileDialog open={dialog === 'profile'} onClose={() => { setDialog(null); trigger.current?.focus() }} />
			<PreferencesDialog open={dialog === 'prefs'} onClose={() => { setDialog(null); trigger.current?.focus() }} />
		</div>
	)
}

// Titre affiché dans la barre du haut sur téléphone (comme une application native)
const TITLES: [RegExp, string][] = [
	[/^\/fichiers\/corbeille/, 'Corbeille'],
	[/^\/fichiers\/recents/, 'Récents'],
	[/^\/fichiers\/favoris/, 'Favoris'],
	[/^\/fichiers\/partages/, 'Partages'],
	[/^\/fichiers\/etiquettes/, 'Étiquettes'],
	[/^\/fichiers\/arborescence/, 'Arborescence'],
	[/^\/fichiers/, 'Fichiers'],
	[/^\/tableau-de-bord\/comptes/, 'Comptes'],
	[/^\/tableau-de-bord\/sessions/, 'Sessions'],
	[/^\/tableau-de-bord\/partages/, 'Partages publics'],
	[/^\/tableau-de-bord\/journal/, 'Journal de sécurité'],
	[/^\/tableau-de-bord\/serveur/, 'Serveur VPS'],
	[/^\/tableau-de-bord\/systeme/, 'Système'],
	[/^\/tableau-de-bord\/parametres/, 'Paramètres'],
	[/^\/tableau-de-bord/, 'S-Drive'],
	[/^\/appareils/, 'Appareils'],
	[/^\/photos/, 'Photos'],
	[/^\/activite/, 'Activité'],
	[/^\/videos/, 'Vidéos'],
	[/^\/audio/, 'Audio'],
	[/^\/application/, 'Application'],
]
const titleFor = (path: string) => TITLES.find(([re]) => re.test(path))?.[1] ?? 'S-Drive'

export function AppShell({ children, navigation }: { children: ReactNode; navigation?: ReactNode }) {
	// Petits écrans : la navigation de gauche devient un tiroir ouvert par le bouton ☰
	const [navOpen, setNavOpen] = useState(false)
	const { pathname } = useLocation()
	useEffect(() => { setNavOpen(false) }, [pathname])
	// Tiroir ouvert : Échap le ferme, la page derrière ne défile plus
	useEffect(() => {
		if (!navOpen) return
		const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNavOpen(false) }
		document.addEventListener('keydown', onKey)
		document.documentElement.classList.add('is-locked')
		return () => { document.removeEventListener('keydown', onKey); document.documentElement.classList.remove('is-locked') }
	}, [navOpen])
	// Rappel permanent pour les administrateurs quand la maintenance est active
	const { user, config } = useAuth()
	const maintenanceOn = user?.role === 'admin' && !!config?.maintenance.enabled
	return (
		<div className={`shell${navigation ? ' shell--with-nav' : ''}`}>
			<header className="header">
				<div className="header-start">
					{navigation && (
						<button type="button" className="header-btn header-nav-toggle" onClick={() => setNavOpen((o) => !o)}
							aria-label={navOpen ? 'Fermer le menu' : 'Ouvrir le menu'} aria-expanded={navOpen}>
							<IconMenu />
						</button>
					)}
					<NavLink to="/tableau-de-bord" className="header-logo" aria-label="S-Drive — Tableau de bord">
						<LogoHeader />
					</NavLink>
					<h1 className="header-title">{titleFor(pathname)}</h1>
					<nav className="app-menu" aria-label="Applications">
						{APPS.map(({ to, label, Icon }) => (
							<NavLink key={to} to={to} className={({ isActive }) => `app-menu-entry${isActive ? ' is-active' : ''}`}
								aria-label={label}>
								<Icon size={20} />
								<span className="app-menu-label">{label}</span>
							</NavLink>
						))}
					</nav>
				</div>
				<div className="header-end">
					<SearchButton />
					<NotificationsButton />
					<ContactsButton />
					<UserMenu />
				</div>
			</header>
			{maintenanceOn && (
				<div className="admin-maintenance-bar" role="status">
					<IconSettings size={16} />
					<span><strong>Mode maintenance actif</strong> — les utilisateurs ne peuvent pas se connecter.</span>
					<NavLink to="/tableau-de-bord/parametres">Gérer</NavLink>
				</div>
			)}
			<div className={`content${navigation ? ' content--with-nav' : ''}${navOpen ? ' nav-is-open' : ''}`}>
				{navigation && (
					<>
						<button type="button" className="header-btn nav-toggle" onClick={() => setNavOpen((o) => !o)}
							aria-label={navOpen ? 'Fermer la navigation' : 'Ouvrir la navigation'} aria-expanded={navOpen}>
							<IconMenu />
						</button>
						<aside className="app-navigation"
							onClick={(e) => { if ((e.target as HTMLElement).closest('a')) setNavOpen(false) }}>
							{navigation}
						</aside>
						<div className="nav-backdrop" onClick={() => setNavOpen(false)} aria-hidden="true" />
					</>
				)}
				<main className="app-content">{children}</main>
			</div>
			<MobileTabBar />
		</div>
	)
}

// --- Barre d'onglets du bas (téléphone) ----------------------------------------------
const TABS = [
	{ to: '/tableau-de-bord', label: 'Accueil', Icon: IconDashboard, match: /^\/tableau-de-bord/ },
	{ to: '/fichiers', label: 'Fichiers', Icon: IconFolder, match: /^\/fichiers/ },
	{ to: '/photos', label: 'Photos', Icon: IconPhoto, match: /^\/photos/ },
	{ to: '/activite', label: 'Activité', Icon: IconActivity, match: /^\/activite/ },
]
const MORE = [
	{ to: '/videos', label: 'Vidéos', Icon: IconVideo },
	{ to: '/audio', label: 'Audio', Icon: IconAudio },
	{ to: '/application', label: 'Application', Icon: IconDownload },
]

function MobileTabBar() {
	const { pathname } = useLocation()
	const navigate = useNavigate()
	const [more, setMore] = useState(false)
	useEffect(() => { setMore(false) }, [pathname])
	const closeMore = useCallback(() => setMore(false), [])
	const moreActive = MORE.some((m) => pathname.startsWith(m.to)) || pathname.startsWith('/appareils')
	const go = (to: string) => { setMore(false); navigate(to) }
	const fire = (event: string) => { setMore(false); window.dispatchEvent(new CustomEvent(event)) }
	return (
		<>
			<nav className="tabbar" aria-label="Navigation principale">
				{TABS.map(({ to, label, Icon, match }) => (
					<NavLink key={to} to={to} className={`tabbar-item${match.test(pathname) ? ' is-active' : ''}`}
						aria-current={match.test(pathname) ? 'page' : undefined}>
						<Icon size={22} /><span>{label}</span>
					</NavLink>
				))}
				<button type="button" className={`tabbar-item${more || moreActive ? ' is-active' : ''}`} onClick={() => setMore(true)}
					aria-haspopup="dialog" aria-expanded={more}>
					<IconMore size={22} /><span>Plus</span>
				</button>
			</nav>
			{more && (
				<Sheet title="Plus" onClose={closeMore}>
					{MORE.map(({ to, label, Icon }) => (
						<button key={to} type="button" className={`sheet-item${pathname.startsWith(to) ? ' is-active' : ''}`} onClick={() => go(to)}>
							<Icon size={22} /><span>{label}</span>
						</button>
					))}
					<hr className="sheet-sep" />
					<button type="button" className={`sheet-item${pathname.startsWith('/appareils') ? ' is-active' : ''}`} onClick={() => go('/appareils')}><IconDevice size={22} /><span>Clients & appareils</span></button>
					<button type="button" className="sheet-item" onClick={() => fire('sdrive:open-contacts')}><IconContacts size={22} /><span>Contacts</span></button>
					<button type="button" className="sheet-item" onClick={() => fire('sdrive:open-prefs')}><IconSettings size={22} /><span>Paramètres personnels</span></button>
				</Sheet>
			)}
		</>
	)
}

/** Message « bientôt disponible » utilisé par les applications de la version 2+. */
export function Soon({ Icon, title, text }: { Icon: (p: { size?: number }) => ReactNode; title: string; text: string }) {
	return (
		<div className="empty">
			<span className="empty-icon"><Icon size={48} /></span>
			<h2>{title}</h2>
			<p>{text}</p>
		</div>
	)
}
