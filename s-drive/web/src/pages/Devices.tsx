import { useState, type ReactNode } from 'react'
import { useAuth } from '../auth'
import { AppShell } from '../components/AppShell'
import { AppPasswords } from '../components/account/AppPasswords'
import { IconDevice, IconDownload, IconFolder, IconKey, IconPhone, IconServer, IconShield } from '../components/Icons'
import { useToast } from '../components/ui'

// =============================================================================
//  « Clients & appareils » : connecter S-Drive à Windows, macOS, Linux, Android,
//  iPhone, rclone et aux logiciels de sauvegarde (WebDAV), pas à pas.
// =============================================================================

type Platform = 'windows' | 'mac' | 'linux' | 'android' | 'ios' | 'rclone' | 'backup'

function detect(): Platform {
	const ua = navigator.userAgent
	if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ios'
	if (/Android/i.test(ua)) return 'android'
	if (/Windows/i.test(ua)) return 'windows'
	if (/Mac OS X/i.test(ua)) return 'mac'
	if (/Linux/i.test(ua)) return 'linux'
	return 'windows'
}

const TABS: { id: Platform; label: string }[] = [
	{ id: 'windows', label: 'Windows' },
	{ id: 'mac', label: 'macOS' },
	{ id: 'linux', label: 'Linux' },
	{ id: 'android', label: 'Android' },
	{ id: 'ios', label: 'iPhone / iPad' },
	{ id: 'rclone', label: 'rclone' },
	{ id: 'backup', label: 'Sauvegardes' },
]

function Copy({ value, label }: { value: string; label: string }) {
	const toast = useToast()
	const [done, setDone] = useState(false)
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(value)
			setDone(true)
			setTimeout(() => setDone(false), 1500)
		} catch {
			toast('Copie impossible : sélectionnez le texte et copiez-le.', 'critical')
		}
	}
	return (
		<div className="dev-copy">
			<span className="dev-copy-label">{label}</span>
			<code className="dev-copy-value">{value}</code>
			<button type="button" className="btn btn-secondary dev-copy-btn" onClick={copy}>{done ? 'Copié ✓' : 'Copier'}</button>
		</div>
	)
}

/** Fichier généré dans le navigateur et proposé au téléchargement. */
function download(name: string, content: string, type = 'text/plain') {
	const url = URL.createObjectURL(new Blob([content], { type }))
	const a = document.createElement('a')
	a.href = url
	a.download = name
	document.body.appendChild(a)
	a.click()
	a.remove()
	setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Steps({ children }: { children: ReactNode }) {
	return <ol className="dev-steps">{children}</ol>
}

export function Devices() {
	const { user } = useAuth()
	const [tab, setTab] = useState<Platform>(detect)
	const host = window.location.host
	const dav = `${window.location.origin}/dav/`
	const username = user?.username ?? ''

	// Windows : script de connexion du lecteur S: (le mot de passe est demandé, jamais écrit dans le fichier)
	const winScript = [
		'@echo off',
		'chcp 65001 >nul',
		'title Connexion du lecteur S-Drive',
		'echo Connexion de S-Drive comme lecteur S: ...',
		'echo Saisissez le mot de passe d\'application S-Drive quand il est demande (rien ne s\'affiche pendant la saisie).',
		'sc config WebClient start= auto >nul 2>&1',
		'net start WebClient >nul 2>&1',
		'net use S: /delete /y >nul 2>&1',
		`net use S: "${dav}" /user:"${username}" * /persistent:yes`,
		'if %errorlevel%==0 (',
		'  echo.',
		'  echo Termine : S-Drive est disponible dans l\'Explorateur (lecteur S:).',
		'  explorer S:\\',
		') else (',
		'  echo.',
		'  echo La connexion a echoue. Verifiez le mot de passe d\'application et votre connexion Internet.',
		')',
		'pause',
		'',
	].join('\r\n')
	// Windows : limite de taille des fichiers WebDAV portée à 4 Go (50 Mo par défaut)
	const winReg = [
		'Windows Registry Editor Version 5.00',
		'',
		'; S-Drive : autorise les fichiers jusqu\'a 4 Go dans le lecteur reseau (50 Mo par defaut).',
		'; Redemarrez l\'ordinateur (ou le service WebClient) apres l\'import.',
		'[HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\WebClient\\Parameters]',
		'"FileSizeLimitInBytes"=dword:ffffffff',
		'',
	].join('\r\n')
	const rcloneConf = [
		'[sdrive]',
		'type = webdav',
		`url = ${dav}`,
		'vendor = other',
		`user = ${username}`,
		'pass = (résultat de : rclone obscure VOTRE-MOT-DE-PASSE-D-APPLICATION)',
	].join('\n')

	return (
		<AppShell>
			<div className="admin devices">
				<div className="page-head">
					<div>
						<h1>Clients & appareils</h1>
						<p className="muted">Retrouvez vos fichiers S-Drive directement dans l’Explorateur Windows, le Finder, votre téléphone ou vos logiciels de sauvegarde.</p>
					</div>
				</div>

				<section className="dev-card dev-server">
					<h2><IconServer size={20} /> Informations de connexion</h2>
					<Copy label="Adresse du serveur (WebDAV)" value={dav} />
					<Copy label="Identifiant" value={username} />
					<p className="muted dev-note"><IconShield size={16} /> Mot de passe : utilisez un <strong>mot de passe d’application</strong> (ci-dessous), un par appareil.
						Il se révoque seul, sans changer votre mot de passe S-Drive. Connexion chiffrée (HTTPS) uniquement.</p>
				</section>

				<section className="dev-card">
					<AppPasswords />
				</section>

				<section className="dev-card">
					<h2><IconDevice size={20} /> Connecter un appareil</h2>
					<div className="dev-tabs" role="tablist" aria-label="Système">
						{TABS.map((t) => (
							<button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'is-active' : ''} onClick={() => setTab(t.id)}>
								{t.label}
							</button>
						))}
					</div>

					<div className="dev-panel" role="tabpanel">
						{tab === 'windows' && (
							<>
								<h3>Lecteur réseau dans l’Explorateur (S:)</h3>
								<div className="dev-actions">
									<button type="button" className="btn btn-primary" onClick={() => download('Connecter-S-Drive.bat', winScript)}>
										<IconDownload size={18} /> Script de connexion automatique
									</button>
									<button type="button" className="btn btn-secondary" onClick={() => download('S-Drive-fichiers-4Go.reg', winReg)}>
										<IconDownload size={18} /> Autoriser les fichiers de plus de 50 Mo
									</button>
								</div>
								<p className="muted">Double-cliquez sur le script, saisissez votre mot de passe d’application : S-Drive apparaît comme lecteur <strong>S:</strong>, reconnecté à chaque démarrage.</p>
								<details className="dev-manual">
									<summary>Ou à la main</summary>
									<Steps>
										<li>Ouvrez l’<strong>Explorateur</strong>, clic droit sur <strong>Ce PC</strong> → <strong>Connecter un lecteur réseau</strong>.</li>
										<li>Lecteur : <strong>S:</strong> · Dossier : <code>{dav}</code></li>
										<li>Cochez <strong>Se reconnecter lors de la connexion</strong> et <strong>Se connecter à l’aide d’informations d’identification différentes</strong>.</li>
										<li>Identifiant <code>{username}</code>, mot de passe d’application, cochez « Mémoriser ».</li>
									</Steps>
								</details>
								<p className="dev-tip">Windows limite les fichiers à <strong>50 Mo</strong> par défaut : importez le réglage ci-dessus (double-clic → Oui), puis redémarrez. Microsoft Office ouvre et enregistre directement depuis le lecteur S:.</p>
							</>
						)}
						{tab === 'mac' && (
							<>
								<h3>Finder</h3>
								<Steps>
									<li>Dans le Finder : menu <strong>Aller</strong> → <strong>Se connecter au serveur…</strong> (<kbd>⌘</kbd> <kbd>K</kbd>).</li>
									<li>Adresse : <code>{dav}</code> → <strong>Se connecter</strong>.</li>
									<li>Choisissez <strong>Utilisateur référencé</strong> : identifiant <code>{username}</code> et mot de passe d’application, cochez « Mémoriser dans mon trousseau ».</li>
									<li>S-Drive apparaît dans la barre latérale (section Emplacements). Pour le retrouver au démarrage : Réglages Système → Général → Ouverture → ajoutez le volume.</li>
								</Steps>
							</>
						)}
						{tab === 'linux' && (
							<>
								<h3>GNOME (Fichiers), KDE (Dolphin)</h3>
								<Steps>
									<li>Fichiers → <strong>Autres emplacements</strong> → « Connexion à un serveur » ; Dolphin : barre d’adresse.</li>
									<li>Adresse : <code>{`davs://${host}/dav/`}</code></li>
									<li>Identifiant <code>{username}</code>, mot de passe d’application.</li>
								</Steps>
								<details className="dev-manual">
									<summary>En ligne de commande (davfs2)</summary>
									<pre className="dev-code">{`sudo apt install davfs2\nsudo mkdir -p /mnt/sdrive\nsudo mount -t davfs ${dav} /mnt/sdrive -o uid=$USER`}</pre>
								</details>
							</>
						)}
						{tab === 'android' && (
							<>
								<h3>Application de fichiers compatible WebDAV</h3>
								<Steps>
									<li>Installez <strong>Solid Explorer</strong>, <strong>CX Explorateur</strong> ou <strong>FolderSync</strong> (synchronisation automatique des photos) depuis le Play Store.</li>
									<li>Ajoutez un stockage <strong>WebDAV</strong> : serveur <code>{host}</code>, chemin <code>/dav/</code>, <strong>HTTPS</strong> (port 443).</li>
									<li>Identifiant <code>{username}</code>, mot de passe d’application.</li>
								</Steps>
								<p className="dev-tip"><IconPhone size={16} /> Pour consulter S-Drive comme une application : Paramètres personnels → <strong>Télécharger l’application S-Drive</strong>.</p>
							</>
						)}
						{tab === 'ios' && (
							<>
								<h3>App Fichiers d’Apple (iOS 17 ou plus)</h3>
								<Steps>
									<li>Ouvrez <strong>Fichiers</strong> → <strong>Parcourir</strong> → menu <strong>⋯</strong> → <strong>Se connecter au serveur</strong>.</li>
									<li>Serveur : <code>{dav}</code></li>
									<li><strong>Utilisateur référencé</strong> : identifiant <code>{username}</code> et mot de passe d’application.</li>
								</Steps>
								<p className="dev-tip">Alternative : <strong>Documents by Readdle</strong> ou <strong>FE File Explorer</strong> (ajouter un serveur WebDAV). Pour installer l’application S-Drive : Safari → Partager → <strong>Sur l’écran d’accueil</strong>.</p>
							</>
						)}
						{tab === 'rclone' && (
							<>
								<h3>rclone (synchronisation, montage, scripts)</h3>
								<Steps>
									<li>Chiffrez le mot de passe d’application : <code>rclone obscure VOTRE-MOT-DE-PASSE</code></li>
									<li>Ajoutez ceci à votre configuration rclone (<code>rclone config file</code> indique où elle se trouve) :</li>
								</Steps>
								<pre className="dev-code">{rcloneConf}</pre>
								<div className="dev-actions">
									<button type="button" className="btn btn-secondary" onClick={() => download('sdrive-rclone.conf', rcloneConf + '\n')}><IconDownload size={18} /> Télécharger le modèle</button>
								</div>
								<p className="muted">Exemples : <code>rclone sync ~/Documents sdrive:Documents</code> · <code>rclone mount sdrive: S:</code></p>
							</>
						)}
						{tab === 'backup' && (
							<>
								<h3>Logiciels de sauvegarde (cible « WebDAV »)</h3>
								<ul className="dev-list">
									<li><strong>Site / dashboard GTC</strong> : Dashboard → Sauvegardes → « Sauvegarde automatique vers S-Drive » (chaque semaine).</li>
									<li><strong>Duplicati</strong> (Windows, Mac, Linux, gratuit, chiffré) : destination « WebDAV », serveur <code>{host}</code>, chemin <code>dav/Sauvegardes</code>, « Utiliser SSL ».</li>
									<li><strong>Synology Hyper Backup / Cloud Sync</strong> : cible « WebDAV », adresse <code>{dav}</code>.</li>
									<li><strong>QNAP HBS 3</strong>, <strong>Cyberduck</strong>, <strong>WinSCP</strong>, <strong>Mountain Duck</strong> : protocole WebDAV (HTTPS), même adresse.</li>
								</ul>
								<p className="dev-tip"><IconKey size={16} /> Créez un mot de passe d’application dédié à chaque logiciel (ex. « Duplicati PC bureau ») : vous pourrez le révoquer seul.</p>
							</>
						)}
					</div>
				</section>

				<p className="muted dev-foot"><IconFolder size={16} /> Les fichiers supprimés depuis un appareil vont dans la corbeille de S-Drive (récupérables 30 jours). Les quotas de stockage s’appliquent comme dans l’interface web.</p>
			</div>
		</AppShell>
	)
}
