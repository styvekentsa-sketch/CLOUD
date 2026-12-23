import { useEffect, useState, type FormEvent } from 'react'
import { api, ApiError, type AppPassword } from '../../api'
import { ago, dateTime } from '../../format'
import { Field } from '../Guest'
import { IconKey, IconTrash } from '../Icons'
import { useToast } from '../ui'
import { useLive } from '../../live'

/**
 * « Appareils et applications » : mots de passe d'application pour le lecteur réseau
 * (WebDAV), les sauvegardes automatiques (ex. site GTC), rclone… Un par appareil, révocable seul.
 */
export function AppPasswords() {
	const toast = useToast()
	const [list, setList] = useState<AppPassword[] | null>(null)
	const [name, setName] = useState('')
	const [error, setError] = useState('')
	const [busy, setBusy] = useState(false)
	const [created, setCreated] = useState<{ name: string; password: string; username: string } | null>(null)
	const [copied, setCopied] = useState(false)

	const load = () => api.appPasswords().then((r) => setList(r.appPasswords)).catch(() => setList([]))
	useEffect(() => { void load() }, [])
	// Créé ou révoqué depuis un autre appareil : liste à jour
	useLive('account', () => { void load() })

	const create = async (e: FormEvent) => {
		e.preventDefault()
		setBusy(true)
		setError('')
		try {
			const r = await api.createAppPassword(name.trim())
			setCreated({ name: r.name, password: r.password, username: r.username })
			setCopied(false)
			setName('')
			void load()
		} catch (err) {
			setError(err instanceof ApiError ? (err.fields.name ?? err.message) : 'Création impossible.')
		} finally {
			setBusy(false)
		}
	}
	const revoke = async (p: AppPassword) => {
		if (!window.confirm(`Révoquer « ${p.name} » ? L’appareil ou le logiciel qui l’utilise n’aura plus accès à S-Drive.`)) return
		try {
			await api.revokeAppPassword(p.id)
			toast(`« ${p.name} » révoqué.`)
			void load()
		} catch (err) {
			toast(err instanceof ApiError ? err.message : 'Révocation impossible.', 'critical')
		}
	}
	const copy = async () => {
		if (!created) return
		try { await navigator.clipboard.writeText(created.password); setCopied(true) } catch { /* copie manuelle */ }
	}
	const davUrl = `${window.location.origin}/dav/`

	return (
		<section className="profile-security">
			<div className="profile-security-head">
				<div>
					<h3><IconKey size={18} /> Appareils et applications</h3>
					<p className="muted">
						Pour connecter S-Drive comme lecteur réseau (Windows, Mac, Linux, téléphone) ou à un logiciel de sauvegarde,
						créez un mot de passe d’application : un par appareil, révocable à tout moment sans changer votre mot de passe.
						Adresse du serveur : <code className="mono">{davUrl}</code>
					</p>
				</div>
			</div>

			{created && (
				<div className="apppw-created" role="status">
					<strong>Mot de passe pour « {created.name} »</strong>
					<p className="muted">Copiez-le maintenant : il ne sera plus jamais affiché.</p>
					<div className="apppw-secret">
						<code>{created.password}</code>
						<button type="button" className="btn btn-primary" onClick={copy}>{copied ? 'Copié ✓' : 'Copier'}</button>
					</div>
					<dl className="apppw-kv">
						<dt>Serveur</dt><dd><code>{davUrl}</code></dd>
						<dt>Identifiant</dt><dd><code>{created.username}</code></dd>
					</dl>
					<button type="button" className="btn btn-ghost" onClick={() => setCreated(null)}>J’ai copié le mot de passe</button>
				</div>
			)}

			<form className="apppw-form" onSubmit={create} noValidate>
				<Field label="Nom de l’appareil ou du logiciel" value={name} onChange={(e) => setName(e.target.value)}
					error={error || undefined} maxLength={80} hint="Ex. « PC du bureau », « iPhone », « Sauvegarde site GTC »" />
				<button type="submit" className="btn btn-secondary" disabled={busy || !name.trim()}>Créer un mot de passe</button>
			</form>

			{list && list.length > 0 && (
				<ul className="apppw-list">
					{list.map((p) => (
						<li key={p.id}>
							<span className="apppw-name">
								<strong>{p.name}</strong>
								<span className="muted" title={p.lastUsedAt ? dateTime(p.lastUsedAt) : undefined}>
									Créé {ago(p.createdAt)} · {p.lastUsedAt ? `utilisé ${ago(p.lastUsedAt)}${p.lastIp ? ` (${p.lastIp})` : ''}` : 'jamais utilisé'}
								</span>
							</span>
							<button type="button" className="btn btn-ghost btn-danger-text" onClick={() => revoke(p)}><IconTrash size={16} /> Révoquer</button>
						</li>
					))}
				</ul>
			)}
		</section>
	)
}
