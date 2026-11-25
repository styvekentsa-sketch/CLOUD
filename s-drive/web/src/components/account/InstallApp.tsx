import { useEffect, useState } from 'react'
import { canPrompt, isInstalled, onInstallChange, platform, promptInstall } from '../../install'
import { IconDownload } from '../Icons'
import { Badge, useToast } from '../ui'

/** Étapes d'installation manuelle, selon l'appareil (quand le navigateur ne propose pas la fenêtre). */
function ManualSteps() {
	const p = platform()
	if (p === 'ios') return (
		<ol className="install-steps">
			<li>Ouvrez S-Drive dans <strong>Safari</strong>.</li>
			<li>Touchez le bouton <strong>Partager</strong> (carré avec une flèche vers le haut).</li>
			<li>Choisissez <strong>« Sur l’écran d’accueil »</strong>, puis <strong>Ajouter</strong>.</li>
		</ol>
	)
	if (p === 'android') return (
		<ol className="install-steps">
			<li>Dans <strong>Chrome</strong>, touchez le menu <strong>⋮</strong> en haut à droite.</li>
			<li>Choisissez <strong>« Installer l’application »</strong> ou <strong>« Ajouter à l’écran d’accueil »</strong>.</li>
			<li>Confirmez : l’icône S-Drive apparaît avec vos applications.</li>
		</ol>
	)
	return (
		<ol className="install-steps">
			<li>Dans <strong>Chrome</strong> ou <strong>Edge</strong>, ouvrez le menu <strong>⋮</strong> (ou <strong>…</strong>) en haut à droite.</li>
			<li>Chrome : <strong>« Caster, enregistrer et partager » → « Installer la page en tant qu’application »</strong> (ou « Créer un raccourci », en cochant « Ouvrir dans une fenêtre »).<br />
				Edge : <strong>« Applications » → « Installer ce site en tant qu’application »</strong>.</li>
			<li>Validez le nom <strong>S-Drive</strong> : l’icône est ajoutée au bureau et au menu Démarrer.</li>
		</ol>
	)
}

/** « Application S-Drive » : installe S-Drive sur l'ordinateur ou le téléphone. */
export function InstallApp() {
	const toast = useToast()
	const [, refresh] = useState(0)
	const [showSteps, setShowSteps] = useState(false)
	useEffect(() => onInstallChange(() => refresh((n) => n + 1)), [])

	const installed = isInstalled()
	const install = async () => {
		if (canPrompt()) {
			if (await promptInstall()) toast('S-Drive est installé sur cet appareil.')
		} else {
			setShowSteps(true)
		}
	}

	return (
		<section className="profile-security">
			<div className="profile-security-head">
				<div>
					<h3><IconDownload size={18} /> Application S-Drive</h3>
					<p className="muted">Installez S-Drive sur cet ordinateur ou ce téléphone : une icône S-Drive, une fenêtre à part, sans barre d’adresse.</p>
				</div>
				{installed
					? <Badge tone="good">Déjà installée</Badge>
					: <button type="button" className="btn btn-primary" onClick={install}><IconDownload size={18} /> Télécharger l’application S-Drive</button>}
			</div>
			{showSteps && !installed && (
				<div className="install-help">
					{!window.isSecureContext && (
						<p className="muted">L’installation automatique sera disponible dès que S-Drive aura son adresse sécurisée (https). En attendant, installez-la en quelques clics :</p>
					)}
					<ManualSteps />
				</div>
			)}
		</section>
	)
}
