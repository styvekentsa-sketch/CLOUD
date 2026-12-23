import { useState } from 'react'
import { useAuth } from '../../auth'
import { api, ApiError, resetUrl, type PasswordResetRequest } from '../../api'
import { Avatar } from '../../components/Avatar'
import { IconCheck, IconDevice, IconLink, IconPhone, IconX } from '../../components/Icons'
import { Badge, Dialog, Segmented, useData, useToast } from '../../components/ui'
import { ago, dateTime, device } from '../../format'
import { AdminLayout, PageHeader } from './AdminLayout'
import { useLive } from '../../live'

// Tableau de bord > Mots de passe oubliés : valider ou refuser les demandes de réinitialisation.

function StatusBadge({ r }: { r: PasswordResetRequest }) {
	switch (r.status) {
		case 'pending': return <Badge tone="warning">En attente</Badge>
		case 'approved': return <Badge tone="good">Validée</Badge>
		case 'used': return <Badge tone="info">Mot de passe changé</Badge>
		case 'rejected': return <Badge tone="critical">Refusée</Badge>
		case 'cancelled': return <Badge tone="neutral">Remplacée</Badge>
		default: return <Badge tone="neutral">Expirée</Badge>
	}
}

/** Lien à usage unique à remettre à la personne (WhatsApp, SMS…). */
function LinkDialog({ link, name, onClose }: { link: string | null; name: string; onClose: () => void }) {
	const [copied, setCopied] = useState(false)
	const copy = async () => {
		if (!link) return
		try { await navigator.clipboard.writeText(link); setCopied(true) } catch { /* copie manuelle */ }
	}
	return (
		<Dialog open={!!link} onClose={() => { setCopied(false); onClose() }} title="Demande validée" wide
			footer={<>
				<button type="button" className="btn btn-ghost" onClick={() => { setCopied(false); onClose() }}>Fermer</button>
				<button type="button" className="btn btn-primary" onClick={copy}>{copied ? 'Copié ✓' : 'Copier le lien'}</button>
			</>}>
			<p><strong>{name}</strong> peut maintenant choisir un nouveau mot de passe depuis l’appareil qui a fait la demande : la page se met à jour toute seule.</p>
			<p>Si la personne a changé d’appareil, envoyez-lui ce lien (à usage unique, valable 24 h) :</p>
			{link && <input className="share-url reset-link" readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Lien de réinitialisation" />}
			<p className="muted">Ne l’envoyez qu’à cette personne : il permet de choisir le mot de passe du compte.</p>
		</Dialog>
	)
}

export function PasswordResets() {
	const toast = useToast()
	const { user } = useAuth()
	const [filter, setFilter] = useState<'pending' | 'all'>('pending')
	const { data, error, loading, reload } = useData(() => api.passwordResets(filter), [filter], 120_000)
	// Nouvelle demande, validation par un autre administrateur… : la liste se met à jour seule
	useLive('password-resets', reload)
	const [busy, setBusy] = useState<string | null>(null)
	const [shown, setShown] = useState<{ link: string; name: string } | null>(null)
	const [rejecting, setRejecting] = useState<PasswordResetRequest | null>(null)
	const list = data?.requests ?? []

	const approve = async (r: PasswordResetRequest) => {
		setBusy(r.id)
		try {
			const { token } = await api.approvePasswordReset(r.id)
			setShown({ link: resetUrl(token), name: r.user.displayName })
			reload()
		} catch (e) {
			toast(e instanceof ApiError ? e.message : 'Validation impossible.', 'critical')
		} finally { setBusy(null) }
	}
	const reject = async (r: PasswordResetRequest) => {
		setBusy(r.id)
		try {
			await api.rejectPasswordReset(r.id)
			toast(`Demande de ${r.user.displayName} refusée.`)
			reload()
		} catch (e) {
			toast(e instanceof ApiError ? e.message : 'Refus impossible.', 'critical')
		} finally { setBusy(null); setRejecting(null) }
	}

	return (
		<AdminLayout>
			<PageHeader title="Mots de passe oubliés"
				subtitle="Avant de valider, vérifiez que la demande vient bien de cette personne (appel, message…). Une demande non traitée expire après 24 h." />
			<div className="toolbar">
				<Segmented label="Afficher" value={filter} onChange={setFilter}
					options={[{ value: 'pending', label: 'À traiter' }, { value: 'all', label: 'Historique (90 jours)' }]} />
			</div>
			{error && <p className="form-error" role="alert">{error}</p>}
			<div className={`table-card${loading && data ? ' is-refreshing' : ''}`}>
				<table className="data-table data-table--cards">
					<thead>
						<tr>
							<th>Compte</th>
							<th className="c-md">Demandée</th>
							<th className="c-dev">Appareil</th>
							<th className="c-ip">Adresse IP</th>
							<th className="c-lg">État</th>
							<th className="c-act"><span className="sr-only">Actions</span></th>
						</tr>
					</thead>
					<tbody>
						{list.map((r) => {
							const d = device(r.userAgent)
							const own = r.user.id === user?.id
							return (
								<tr key={r.id}>
									<td className="cell-primary">
										<div className="user-cell">
											<Avatar name={r.user.displayName} seed={r.user.username} size={32} />
											<div><strong>{r.user.displayName}</strong><span className="muted">@{r.user.username} · {r.user.email}</span></div>
										</div>
									</td>
									<td className="muted nowrap" data-label="Demandée" title={dateTime(r.createdAt)}>{ago(r.createdAt)}</td>
									<td data-label="Appareil">
										<div className="device-cell" title={r.userAgent ?? undefined}>
											{d.mobile ? <IconPhone size={18} /> : <IconDevice size={18} />}
											<span>{d.browser}{d.os ? ` · ${d.os}` : ''}</span>
										</div>
									</td>
									<td className="mono" data-label="Adresse IP">{r.ip ?? '—'}</td>
									<td data-label="État">
										<StatusBadge r={r} />
										{r.decidedBy && r.status !== 'pending' && <span className="muted reset-by"> par {r.decidedBy}{r.decidedAt ? `, ${ago(r.decidedAt)}` : ''}</span>}
									</td>
									<td className="actions-cell">
										{r.status === 'pending' && (own
											? <span className="muted">Un autre administrateur doit valider</span>
											: <div className="reset-actions">
												<button type="button" className="btn btn-primary btn-sm" disabled={busy === r.id} onClick={() => approve(r)}><IconCheck size={16} /> Valider</button>
												<button type="button" className="btn btn-ghost btn-sm" disabled={busy === r.id} onClick={() => setRejecting(r)}><IconX size={16} /> Refuser</button>
											</div>)}
										{r.status === 'approved' && r.token && (
											<button type="button" className="btn btn-ghost btn-sm" onClick={() => setShown({ link: resetUrl(r.token!), name: r.user.displayName })}><IconLink size={16} /> Lien</button>
										)}
									</td>
								</tr>
							)
						})}
						{!loading && list.length === 0 && (
							<tr><td colSpan={6} className="table-empty">{filter === 'pending' ? 'Aucune demande à traiter.' : 'Aucune demande ces 90 derniers jours.'}</td></tr>
						)}
					</tbody>
				</table>
			</div>
			<LinkDialog link={shown?.link ?? null} name={shown?.name ?? ''} onClose={() => setShown(null)} />
			<Dialog open={!!rejecting} onClose={() => setRejecting(null)} title="Refuser la demande ?"
				footer={<>
					<button type="button" className="btn btn-ghost" onClick={() => setRejecting(null)}>Annuler</button>
					<button type="button" className="btn btn-danger" disabled={!!busy} onClick={() => rejecting && reject(rejecting)}>Refuser</button>
				</>}>
				<p>Le mot de passe de <strong>{rejecting?.user.displayName}</strong> ne pourra pas être changé avec cette demande. La personne verra que sa demande a été refusée.</p>
			</Dialog>
		</AdminLayout>
	)
}
