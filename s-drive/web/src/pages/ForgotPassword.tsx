import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link, useLocation, useParams } from 'react-router-dom'
import { api, ApiError, type ResetStatus } from '../api'
import { useAuth } from '../auth'
import { Field, GuestLayout } from '../components/Guest'
import { IconAlert, IconCheck, IconClock, IconKey, IconX } from '../components/Icons'
import { useResetStream } from '../live'

// =============================================================================
//  Mot de passe oublié : demande -> validation par un administrateur -> nouveau mot de passe.
//  Le navigateur garde le secret de sa demande (localStorage) et vérifie régulièrement si
//  l'administrateur l'a validée. La personne peut aussi recevoir un lien de l'administrateur.
// =============================================================================

const STORE = 'sdrive-password-reset'
const DAY_MS = 24 * 3600_000
type Saved = { token: string; login: string; at: number }

function readSaved(): Saved | null {
	try {
		const s = JSON.parse(localStorage.getItem(STORE) ?? 'null') as Saved | null
		return s && Date.now() - s.at < DAY_MS ? s : null
	} catch { return null }
}
const clearSaved = () => localStorage.removeItem(STORE)

function Message({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
	return (
		<div className="reset-msg">
			<span className="reset-icon">{icon}</span>
			<h1 className="guest-title">{title}</h1>
			{children}
		</div>
	)
}

/** Formulaire « nouveau mot de passe » (commun aux deux chemins). */
function NewPasswordForm({ token, who, onDone }: { token: string; who?: string; onDone: (username: string) => void }) {
	const { config } = useAuth()
	const min = config?.passwordMinLength ?? 12
	const [pw, setPw] = useState('')
	const [pw2, setPw2] = useState('')
	const [error, setError] = useState('')
	const [busy, setBusy] = useState(false)
	const submit = async (e: FormEvent) => {
		e.preventDefault()
		if (pw !== pw2) { setError('Les deux mots de passe sont différents.'); return }
		setBusy(true)
		setError('')
		try {
			const r = await api.completePasswordReset(token, pw)
			onDone(r.username)
		} catch (err) {
			setError(err instanceof ApiError ? (err.fields.password ?? err.message) : 'Enregistrement impossible.')
		} finally {
			setBusy(false)
		}
	}
	return (
		<form className="login-form" onSubmit={submit} noValidate>
			<Message icon={<IconKey size={36} />} title="Nouveau mot de passe">
				<p className="guest-note">
					{who ? <>Demande validée pour <strong>{who}</strong>. </> : 'Demande validée. '}
					Choisissez un nouveau mot de passe ({min} caractères minimum).
				</p>
			</Message>
			<Field label="Nouveau mot de passe" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
			<Field label="Confirmer le mot de passe" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
			{error && <p className="form-error" role="alert"><IconAlert size={20} /><span>{error}</span></p>}
			<button type="submit" className="btn btn-primary btn-wide" disabled={busy || pw.length < min || !pw2}>{busy ? '…' : 'Enregistrer le mot de passe'}</button>
		</form>
	)
}

function Done({ username }: { username: string }) {
	return (
		<GuestLayout>
			<Message icon={<IconCheck size={36} />} title="Mot de passe modifié">
				<p className="guest-note">Vous pouvez maintenant vous connecter avec votre nouveau mot de passe. Par sécurité, tous vos appareils ont été déconnectés.</p>
			</Message>
			<Link to="/connexion" state={{ login: username }} className="btn btn-primary btn-wide">Se connecter</Link>
		</GuestLayout>
	)
}

const CLOSED: Partial<Record<ResetStatus, { title: string; text: string }>> = {
	rejected: { title: 'Demande refusée', text: 'L’administrateur a refusé cette demande. Contactez-le directement si vous pensez qu’il s’agit d’une erreur.' },
	expired: { title: 'Demande expirée', text: 'Cette demande n’a pas été utilisée à temps (24 h). Faites une nouvelle demande.' },
	used: { title: 'Lien déjà utilisé', text: 'Un nouveau mot de passe a déjà été choisi avec cette demande.' },
	cancelled: { title: 'Demande remplacée', text: 'Une demande plus récente a été faite pour ce compte. Utilisez la plus récente, ou faites-en une nouvelle.' },
}

// --- /mot-de-passe-oublie ------------------------------------------------------------------------
export function ForgotPassword() {
	const location = useLocation()
	const [saved, setSaved] = useState<Saved | null>(readSaved)
	const [login, setLogin] = useState((location.state as { login?: string } | null)?.login ?? '')
	const [status, setStatus] = useState<{ status: ResetStatus; displayName?: string } | null>(null)
	const [error, setError] = useState('')
	const [busy, setBusy] = useState(false)
	const [done, setDone] = useState<string | null>(null)

	const check = useCallback(() => {
		if (!saved) return
		api.passwordResetStatus(saved.token).then(setStatus).catch(() => {})
	}, [saved])

	// Validation par l'administrateur : signalée instantanément par le serveur
	useResetStream(saved && (!status || status.status === 'pending' || status.status === 'approved') ? saved.token : null, check)

	// Par sécurité : vérifie aussi toutes les 30 s, et dès que l'onglet redevient visible
	useEffect(() => {
		if (!saved) return
		check()
		const t = setInterval(() => { if (document.visibilityState === 'visible') check() }, 30_000)
		const onVis = () => { if (document.visibilityState === 'visible') check() }
		document.addEventListener('visibilitychange', onVis)
		return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis) }
	}, [saved, check])

	const submit = async (e: FormEvent) => {
		e.preventDefault()
		setBusy(true)
		setError('')
		try {
			const r = await api.requestPasswordReset(login.trim())
			const s = { token: r.request, login: login.trim(), at: Date.now() }
			localStorage.setItem(STORE, JSON.stringify(s))
			setStatus({ status: 'pending' })
			setSaved(s)
		} catch (err) {
			setError(err instanceof ApiError ? err.message : 'Envoi impossible.')
		} finally {
			setBusy(false)
		}
	}
	const restart = () => { clearSaved(); setSaved(null); setStatus(null) }

	if (done) return <Done username={done} />

	if (saved) {
		const st = status?.status ?? 'pending'
		if (st === 'approved') {
			return <GuestLayout><NewPasswordForm token={saved.token} who={status?.displayName} onDone={(u) => { clearSaved(); setDone(u) }} /></GuestLayout>
		}
		const closed = CLOSED[st]
		if (closed) {
			return (
				<GuestLayout>
					<Message icon={st === 'rejected' ? <IconX size={36} /> : <IconAlert size={36} />} title={closed.title}><p className="guest-note">{closed.text}</p></Message>
					<button type="button" className="btn btn-primary btn-wide" onClick={restart}>Nouvelle demande</button>
					<Link to="/connexion" className="link-button reset-back">Retour à la connexion</Link>
				</GuestLayout>
			)
		}
		return (
			<GuestLayout>
				<Message icon={<IconClock size={36} />} title="Demande envoyée">
					<p className="guest-note">
						Si le compte « <strong>{saved.login}</strong> » existe, l’administrateur de S-Drive a été prévenu.
						Dès qu’il aura validé votre demande, cette page vous proposera de choisir un nouveau mot de passe.
					</p>
					<p className="guest-note">
						Vous pouvez fermer cette page et revenir plus tard <strong>sur ce même appareil</strong>.
						L’administrateur peut aussi vous envoyer directement un lien. La demande expire dans 24 h.
					</p>
				</Message>
				<p className="reset-wait" role="status"><span className="reset-spinner" aria-hidden="true" /> En attente de validation…</p>
				<button type="button" className="btn btn-secondary btn-wide" onClick={check}>Vérifier maintenant</button>
				<button type="button" className="link-button reset-back" onClick={restart}>Annuler et faire une autre demande</button>
				<Link to="/connexion" className="link-button reset-back">Retour à la connexion</Link>
			</GuestLayout>
		)
	}

	return (
		<GuestLayout>
			<form className="login-form" onSubmit={submit} noValidate>
				<Message icon={<IconKey size={36} />} title="Mot de passe oublié">
					<p className="guest-note">Indiquez votre nom d’utilisateur ou votre adresse e-mail. Un administrateur devra valider la demande avant que vous puissiez choisir un nouveau mot de passe.</p>
				</Message>
				<Field label="Nom d'utilisateur ou adresse e-mail" autoComplete="username" autoCapitalize="none" spellCheck={false}
					value={login} onChange={(e) => setLogin(e.target.value)} autoFocus />
				{error && <p className="form-error" role="alert"><IconAlert size={20} /><span>{error}</span></p>}
				<button type="submit" className="btn btn-primary btn-wide" disabled={busy || !login.trim()}>{busy ? 'Envoi…' : 'Envoyer la demande'}</button>
				<Link to="/connexion" className="link-button reset-back">Retour à la connexion</Link>
			</form>
		</GuestLayout>
	)
}

// --- /mot-de-passe/:token (lien remis par l'administrateur) --------------------------------------
export function ResetWithLink() {
	const { token = '' } = useParams()
	const [state, setState] = useState<{ status: ResetStatus; displayName?: string } | null>(null)
	const [done, setDone] = useState<string | null>(null)
	useEffect(() => {
		api.passwordResetStatus(token).then(setState).catch(() => setState({ status: 'expired' }))
	}, [token])

	if (done) return <Done username={done} />
	if (!state) return <GuestLayout><p className="guest-note">Vérification du lien…</p></GuestLayout>
	if (state.status === 'approved') {
		return <GuestLayout><NewPasswordForm token={token} who={state.displayName} onDone={(u) => { if (readSaved()) clearSaved(); setDone(u) }} /></GuestLayout>
	}
	const closed = CLOSED[state.status] ?? { title: 'Lien non valable', text: 'Ce lien n’est pas (ou plus) valable. Faites une nouvelle demande depuis la page de connexion.' }
	return (
		<GuestLayout>
			<Message icon={<IconAlert size={36} />} title={closed.title}><p className="guest-note">{closed.text}</p></Message>
			<Link to="/mot-de-passe-oublie" className="btn btn-primary btn-wide">Nouvelle demande</Link>
			<Link to="/connexion" className="link-button reset-back">Retour à la connexion</Link>
		</GuestLayout>
	)
}
