import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { AppShell } from '../components/AppShell'
import { IconDevice, IconDownload, IconFolder, IconPhone, IconServer, IconShield } from '../components/Icons'
import { Badge } from '../components/ui'
import { bytes, date } from '../format'
import { canPrompt, isInstalled, onInstallChange, platform, promptInstall } from '../install'

// =============================================================================
//  « Application » : télécharger S-Drive pour Windows (synchronisation d'un dossier),
//  installer l'application sur téléphone, autres systèmes.
//  Les installateurs sont servis par /telechargements/ (manifeste latest.json).
// =============================================================================

type Release = { version: string; file: string; size: number; sha256: string; date: string; notes?: string[] }
type Latest = { windows?: Release }

export function Downloads() {
	const [latest, setLatest] = useState<Latest | null>(null)
	const [failed, setFailed] = useState(false)
	const [, refresh] = useState(0)
	const isWindows = /Windows/i.test(navigator.userAgent)
	const mobile = platform() !== 'desktop'

	useEffect(() => {
		fetch('/telechargements/latest.json', { cache: 'no-store' })
			.then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
			.then(setLatest)
			.catch(() => setFailed(true))
	}, [])
	useEffect(() => onInstallChange(() => refresh((n) => n + 1)), [])
	const win = latest?.windows

	return (
		<AppShell>
			<div className="admin devices downloads">
				<div className="page-head">
					<div>
						<h1>Applications S-Drive</h1>
						<p className="muted">Vos fichiers sur tous vos appareils, synchronisés automatiquement avec votre cloud privé.</p>
					</div>
				</div>

				<section className={`dev-card dl-card${isWindows ? ' dl-card--featured' : ''}`}>
					<div className="dl-head">
						<span className="dl-logo dl-logo--windows" aria-hidden="true"><IconDevice size={28} /></span>
						<div>
							<h2>S-Drive pour Windows</h2>
							<p className="muted">Windows 10 et 11 · un dossier « S-Drive » synchronisé dans les deux sens</p>
						</div>
						{isWindows && <Badge tone="info">Recommandé pour ce PC</Badge>}
					</div>
					<ul className="dl-features">
						<li><IconFolder size={18} /> Dossier <strong>S-Drive</strong> dans l’Explorateur : déposez-y vos fichiers, ils partent dans le cloud ; ce qui est ajouté ailleurs arrive tout seul.</li>
						<li><IconShield size={18} /> Rien ne se perd : suppressions vers les corbeilles (Windows et S-Drive), copie gardée en cas de modification des deux côtés, pause si beaucoup de fichiers disparaissent d’un coup.</li>
						<li><IconServer size={18} /> Icône près de l’horloge, démarrage avec Windows, reprise automatique après une coupure.</li>
					</ul>
					{win ? (
						<div className="dl-action">
							<a className="btn btn-primary dl-btn" href={`/telechargements/${encodeURIComponent(win.file)}`} download>
								<IconDownload size={20} /> Télécharger pour Windows
							</a>
							<span className="muted">Version {win.version} · {bytes(win.size)} · {date(win.date)}</span>
						</div>
					) : (
						<p className="muted">{failed ? 'Téléchargement momentanément indisponible.' : 'Chargement…'}</p>
					)}
					{win && (
						<details className="dev-manual">
							<summary>Installation et vérification</summary>
							<ol className="dev-steps">
								<li>Ouvrez le fichier téléchargé. Si Windows affiche « Windows a protégé votre ordinateur » : <strong>Informations complémentaires</strong> → <strong>Exécuter quand même</strong> (application d’entreprise non signée par Microsoft).</li>
								<li>Connectez-vous avec l’adresse <code>{window.location.origin}</code>, votre identifiant et votre mot de passe S-Drive (il n’est pas enregistré : un mot de passe d’application est créé pour ce PC).</li>
								<li>Le dossier <strong>C:\Users\…\S-Drive</strong> est créé et synchronisé.</li>
							</ol>
							<p className="muted small-print">Empreinte SHA-256 du fichier : <code className="dl-hash">{win.sha256}</code></p>
						</details>
					)}
				</section>

				<section className={`dev-card dl-card${mobile ? ' dl-card--featured' : ''}`}>
					<div className="dl-head">
						<span className="dl-logo dl-logo--phone" aria-hidden="true"><IconPhone size={28} /></span>
						<div>
							<h2>Téléphone et tablette</h2>
							<p className="muted">Android, iPhone, iPad · l’application S-Drive sur l’écran d’accueil</p>
						</div>
						{mobile && <Badge tone="info">Recommandé ici</Badge>}
					</div>
					<div className="dl-action">
						{isInstalled() ? <Badge tone="good">Déjà installée sur cet appareil</Badge> : canPrompt() ? (
							<button type="button" className="btn btn-primary dl-btn" onClick={() => void promptInstall()}><IconDownload size={20} /> Installer l’application</button>
						) : (
							<p className="muted">
								{platform() === 'ios' ? 'Dans Safari : bouton Partager → « Sur l’écran d’accueil ».'
									: platform() === 'android' ? 'Dans Chrome : menu ⋮ → « Installer l’application ».'
										: 'Ouvrez cette page sur votre téléphone pour installer l’application.'}
							</p>
						)}
					</div>
					<p className="muted">Pour synchroniser les photos du téléphone ou ouvrir vos fichiers dans d’autres applications : <Link to="/appareils">Clients & appareils</Link> (Android, iPhone).</p>
				</section>

				<section className="dev-card dl-card">
					<div className="dl-head">
						<span className="dl-logo" aria-hidden="true"><IconServer size={28} /></span>
						<div>
							<h2>macOS, Linux et logiciels de sauvegarde</h2>
							<p className="muted">Connexion directe par le lecteur réseau (WebDAV), sans rien installer</p>
						</div>
					</div>
					<p className="muted">Finder, Fichiers (GNOME / KDE), rclone, Duplicati, Synology… : <Link to="/appareils">voir les guides pas à pas</Link>.</p>
				</section>
			</div>
		</AppShell>
	)
}
