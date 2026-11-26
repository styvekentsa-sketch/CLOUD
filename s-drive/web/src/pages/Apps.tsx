import { AppShell, Soon } from '../components/AppShell'
import { IconActivity, IconAudio, IconDownload, IconPhoto, IconVideo } from '../components/Icons'

// « Fichiers » est dans ./Files ; ici, les applications encore à venir.
export { Files, FILES_SUBPAGES } from './Files'

const SOON = {
	photos: { Icon: IconPhoto, title: 'Photos', text: 'Vos photos, classées par date, avec une visionneuse plein écran.' },
	activite: { Icon: IconActivity, title: 'Activité', text: 'L’historique de ce qui se passe sur S-Drive : envois, partages, suppressions.' },
	videos: { Icon: IconVideo, title: 'Vidéos', text: 'Toutes vos vidéos en vignettes, avec lecteur intégré.' },
	audio: { Icon: IconAudio, title: 'Audio', text: 'Votre musique et vos enregistrements, avec lecteur intégré.' },
	application: { Icon: IconDownload, title: 'Application', text: 'Installez S-Drive sur votre téléphone ou votre ordinateur en un clic (nécessite HTTPS).' },
} as const

export function ComingSoon({ app }: { app: keyof typeof SOON }) {
	const s = SOON[app]
	return (
		<AppShell>
			<Soon Icon={s.Icon} title={s.title} text={`${s.text} Disponible dans une prochaine version.`} />
		</AppShell>
	)
}
