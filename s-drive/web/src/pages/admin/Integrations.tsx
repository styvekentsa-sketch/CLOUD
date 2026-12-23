import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { api, ApiError, type Integration, type IntegrationActivity, type IntegrationScope } from '../../api'
import { Checkbox, Field } from '../../components/Guest'
import {
	IconActivity, IconAlert, IconArrowRight, IconEdit, IconFile, IconFolder, IconKey, IconLink, IconLock, IconMore, IconMove, IconPlus,
	IconRefresh, IconRestore, IconTrash, IconUnlock, IconUpload,
} from '../../components/Icons'
import { ActionMenu, Badge, Dialog, Segmented, useData, useTicker, useToast } from '../../components/ui'
import { ago, bytes, dateTime } from '../../format'
import { AdminLayout, PageHeader } from './AdminLayout'

const SCOPES: { value: IntegrationScope; label: string; text: string }[] = [
	{ value: 'events:write', label: 'Envoyer des événements', text: 'Opérations de l’application, visibles ici en direct.' },
	{ value: 'files:write', label: 'Déposer des fichiers', text: 'Uniquement dans son dossier.' },
	{ value: 'files:read', label: 'Lire ses fichiers', text: 'Uniquement dans son dossier.' },
	{ value: 'files:delete', label: 'Supprimer ses fichiers', text: 'Mise à la corbeille, récupérable.' },
]
const DEFAULT_SCOPES: IntegrationScope[] = ['events:write', 'files:write', 'files:read']

/** Code unique à coller dans l'application : adresse, clé d'API et secret des webhooks. */
function connectionCode(key: string, webhookSecret: string): string {
	const json = JSON.stringify({ v: 1, url: window.location.origin, key, secret: webhookSecret })
	return `sdc1.${btoa(json).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
}

function health(i: Integration): { tone: 'good' | 'warning' | 'critical' | 'neutral'; label: string } {
	if (i.status === 'paused') return { tone: 'neutral', label: 'En pause' }
	if (!i.connectedAt) return { tone: 'warning', label: 'En attente du code' }
	if (i.webhookError) return { tone: 'critical', label: 'Webhook en erreur' }
	if (!i.webhookUrl) return { tone: 'warning', label: 'Sans retour (webhook)' }
	if (!i.webhookOkAt) return { tone: 'warning', label: 'Vérification…' }
	return { tone: 'good', label: 'Connectée' }
}

/** Actualisation en direct (Server-Sent Events), avec relève régulière si le flux est coupé. */
function useLive(onSignal: (integrationId: string) => void): boolean {
	const [live, setLive] = useState(false)
	const cb = useRef(onSignal)
	cb.current = onSignal
	useEffect(() => {
		const es = new EventSource('/api/admin/integrations/stream')
		// Plusieurs signaux rapprochés : une seule relecture
		const timers = new Map<string, number>()
		es.onopen = () => setLive(true)
		es.onerror = () => setLive(false)
		es.onmessage = (e) => {
			const { integrationId } = JSON.parse(e.data) as { integrationId: string }
			if (timers.has(integrationId)) return
			timers.set(integrationId, window.setTimeout(() => { timers.delete(integrationId); cb.current(integrationId) }, 250))
		}
		return () => { es.close(); timers.forEach((t) => clearTimeout(t)) }
	}, [])
	return live
}

// --- Libellés lisibles ------------------------------------------------------------------
const FILE_LABELS: Record<string, string> = {
	ping: 'Test de connexion', 'file.created': 'Fichier ajouté', 'file.updated': 'Fichier remplacé', 'file.moved': 'Fichier déplacé ou renommé',
	'file.trashed': 'Mis à la corbeille', 'file.restored': 'Restauré', 'file.deleted': 'Supprimé définitivement',
	'integration.paused': 'Mise en pause', 'integration.resumed': 'Reprise',
}
const FILE_ICONS: Record<string, (s: number) => ReactNode> = {
	'file.created': (s) => <IconUpload size={s} />, 'file.updated': (s) => <IconRefresh size={s} />, 'file.moved': (s) => <IconMove size={s} />,
	'file.trashed': (s) => <IconTrash size={s} />, 'file.deleted': (s) => <IconTrash size={s} />, 'file.restored': (s) => <IconRestore size={s} />,
}
const str = (v: unknown) => (typeof v === 'string' ? v : '')

type Line = { key: string; at: string; dir: 'in' | 'out'; title: string; detail: string; icon: ReactNode; badge: ReactNode }

function lines(a: IntegrationActivity, filter: 'all' | 'in' | 'out'): Line[] {
	const incoming: Line[] = a.events.map((e) => {
		const details = e.data.details && typeof e.data.details === 'object' ? Object.entries(e.data.details as Record<string, unknown>).map(([k, v]) => `${k} : ${String(v)}`).join(' · ') : ''
		return {
			key: `e${e.id}`, at: e.receivedAt, dir: 'in',
			title: str(e.data.title) || e.type,
			detail: [str(e.data.by) && `par ${str(e.data.by)}`, details].filter(Boolean).join(' · '),
			icon: e.type.startsWith('document.') ? <IconFile size={18} /> : <IconActivity size={18} />,
			badge: <Badge tone="info">Reçu</Badge>,
		}
	})
	const outgoing: Line[] = a.deliveries.map((d) => {
		const item = (d.data.item ?? {}) as { path?: string | null; name?: string }
		return {
			key: `d${d.id}`, at: d.createdAt, dir: 'out',
			title: FILE_LABELS[d.type] ?? d.type,
			detail: [item.path || item.name, d.lastError && d.status !== 'delivered' ? `${d.lastError}${d.nextAttemptAt ? `, nouvel essai ${dateTime(d.nextAttemptAt)}` : ''}` : ''].filter(Boolean).join(' · '),
			icon: FILE_ICONS[d.type]?.(18) ?? <IconLink size={18} />,
			badge: d.status === 'delivered'
				? <Badge tone="good">Livré{d.durationMs !== null ? ` en ${d.durationMs} ms` : ''}</Badge>
				: d.status === 'failed' ? <Badge tone="critical" icon={<IconAlert size={14} />}>Échec</Badge>
					: <Badge tone="warning">{d.attempts > 0 ? `Essai ${d.attempts}` : 'Envoi…'}</Badge>,
		}
	})
	return [...(filter === 'out' ? [] : incoming), ...(filter === 'in' ? [] : outgoing)]
		.sort((x, y) => new Date(y.at).getTime() - new Date(x.at).getTime()).slice(0, 80)
}

// --- Fil d'activité -----------------------------------------------------------------------
function Activity({ integration, stamp }: { integration: Integration; stamp: number }) {
	const [filter, setFilter] = useState<'all' | 'in' | 'out'>('all')
	const { data, error } = useData(() => api.integrationActivity(integration.id), [integration.id, stamp], 30_000)
	useTicker()
	const list = data ? lines(data, filter) : []
	return (
		<div className="intg-activity">
			<div className="intg-activity-head">
				<h3>Échanges en direct</h3>
				<Segmented<'all' | 'in' | 'out'> label="Sens" value={filter} onChange={setFilter}
					options={[{ value: 'all', label: 'Tout' }, { value: 'in', label: 'Reçus' }, { value: 'out', label: 'Envoyés' }]} />
			</div>
			{error && <p className="form-error" role="alert">{error}</p>}
			{!data && !error && <p className="muted">Chargement…</p>}
			{data && list.length === 0 && <p className="muted intg-empty">Aucun échange pour l’instant.</p>}
			<ul className="intg-feed">
				{list.map((l) => (
					<li key={l.key}>
						<span className={`intg-ico intg-ico--${l.dir}`}>{l.icon}</span>
						<div>
							<strong>{l.title}</strong>
							{l.detail && <span className="muted">{l.detail}</span>}
						</div>
						<span className="intg-when muted" title={dateTime(l.at)}>{ago(l.at)}</span>
						{l.badge}
					</li>
				))}
			</ul>
		</div>
	)
}

// --- Page ------------------------------------------------------------------------------------
export function Integrations() {
	const toast = useToast()
	const { data, error, reload } = useData(() => api.integrations(), [], 30_000, 'admin')
	const [stamps, setStamps] = useState<Record<string, number>>({})
	const live = useLive((id) => { reload(); setStamps((s) => ({ ...s, [id]: (s[id] ?? 0) + 1 })) })
	const [creating, setCreating] = useState(false)
	const [code, setCode] = useState<{ name: string; code: string } | null>(null)
	const [confirm, setConfirm] = useState<{ kind: 'rotate' | 'remove'; it: Integration } | null>(null)
	const [editing, setEditing] = useState<Integration | null>(null)
	const [busy, setBusy] = useState(false)
	const list = data?.integrations ?? []

	const act = async (fn: () => Promise<unknown>, ok: string) => {
		setBusy(true)
		try {
			await fn()
			if (ok) toast(ok)
			reload()
		} catch (e) {
			toast(e instanceof ApiError ? e.message : 'Action impossible.', 'critical')
		} finally {
			setBusy(false)
			setConfirm(null)
		}
	}

	return (
		<AdminLayout>
			<PageHeader title="Intégrations"
				subtitle={<>Applications reliées à S-Drive par API et webhooks. <span className={`intg-live${live ? ' is-on' : ''}`}><span className="badge-dot" /> {live ? 'En direct' : 'Reconnexion…'}</span></>}
				actions={<button type="button" className="btn btn-primary" onClick={() => setCreating(true)}><IconPlus size={18} /> Connecter une application</button>} />
			{error && <p className="form-error" role="alert">{error}</p>}

			{data && list.length === 0 && (
				<section className="sys-card intg-intro">
					<IconLink size={32} />
					<h2>Aucune application reliée</h2>
					<p className="muted">Reliez par exemple le Dashboard GTC : ses reçus, factures et courriers arrivent dans S-Drive dès leur création, et il est prévenu de ce qui change dans son dossier.</p>
				</section>
			)}

			{list.map((i) => {
				const h = health(i)
				return (
					<section key={i.id} className="sys-card intg-card">
						<header className="intg-head">
							<div>
								<h2>{i.name}</h2>
								<p className="muted">{i.site || 'Pas encore connectée'} · compte {i.owner.displayName}</p>
							</div>
							<div className="intg-head-actions">
								<Badge tone={h.tone}>{h.label}</Badge>
								<ActionMenu label={`Actions pour ${i.name}`} trigger={<IconMore />} actions={[
									{ label: 'Tester le webhook', icon: <IconActivity size={18} />, disabled: !i.webhookUrl, onSelect: () => void act(() => api.pingIntegration(i.id), 'Test envoyé.') },
									{ label: 'Relancer les envois en échec', icon: <IconRefresh size={18} />, disabled: i.failed + i.pending === 0, onSelect: () => void act(() => api.retryIntegration(i.id), 'Envois relancés.') },
									{ label: 'Permissions', icon: <IconEdit size={18} />, onSelect: () => setEditing(i) },
									i.status === 'active'
										? { label: 'Mettre en pause', icon: <IconLock size={18} />, onSelect: () => void act(() => api.updateIntegration(i.id, { status: 'paused' }), 'Connexion en pause.') }
										: { label: 'Reprendre', icon: <IconUnlock size={18} />, onSelect: () => void act(() => api.updateIntegration(i.id, { status: 'active' }), 'Connexion reprise.') },
									'separator',
									{ label: 'Nouveau code de connexion', icon: <IconKey size={18} />, onSelect: () => setConfirm({ kind: 'rotate', it: i }) },
									{ label: 'Supprimer la connexion', icon: <IconTrash size={18} />, danger: true, onSelect: () => setConfirm({ kind: 'remove', it: i }) },
								]} />
							</div>
						</header>

						<div className="intg-flow">
							<div><span className="muted">Application <IconArrowRight size={14} /> S-Drive</span>
								<strong>{i.events24h} événement{i.events24h > 1 ? 's' : ''} en 24 h</strong>
								<span className="muted">{i.lastSeenAt ? `dernier appel ${ago(i.lastSeenAt)}` : 'aucun appel reçu'}</span></div>
							<div><span className="muted">S-Drive <IconArrowRight size={14} /> Application</span>
								<strong>{i.pending > 0 ? `${i.pending} en attente` : i.failed > 0 ? `${i.failed} en échec` : 'À jour'}</strong>
								<span className="muted">{i.webhookError ? i.webhookError : i.webhookOkAt ? `dernier webhook ${ago(i.webhookOkAt)}` : 'aucun webhook livré'}</span></div>
							<div><span className="muted"><IconFolder size={14} /> Dossier</span>
								<strong>{i.rootFolder}</strong>
								<span className="muted">{bytes(i.owner.used)} utilisés{i.owner.quota === null ? '' : ` sur ${bytes(i.owner.quota)}`}</span></div>
							<div><span className="muted"><IconKey size={14} /> Clé</span>
								<strong className="mono">{i.keyHint}…</strong>
								<span className="muted">{i.scopes.length} permission{i.scopes.length > 1 ? 's' : ''}{i.lastIp ? ` · ${i.lastIp}` : ''}</span></div>
						</div>

						{i.connectedAt && <Activity integration={i} stamp={stamps[i.id] ?? 0} />}
					</section>
				)
			})}

			<CreateDialog open={creating} onClose={() => setCreating(false)}
				onCreated={(name, key, secret) => { setCreating(false); setCode({ name, code: connectionCode(key, secret) }); reload() }} />
			<ScopesDialog integration={editing} onClose={() => setEditing(null)}
				onSave={(scopes) => { const it = editing!; setEditing(null); void act(() => api.updateIntegration(it.id, { scopes }), 'Permissions enregistrées.') }} />
			<CodeDialog code={code} onClose={() => setCode(null)} />

			<Dialog open={confirm !== null} onClose={() => setConfirm(null)} title={confirm?.kind === 'rotate' ? 'Créer un nouveau code ?' : 'Supprimer la connexion ?'}
				footer={<>
					<button type="button" className="btn btn-ghost" onClick={() => setConfirm(null)}>Annuler</button>
					{confirm?.kind === 'rotate'
						? <button type="button" className="btn btn-primary" disabled={busy} onClick={() => {
							const it = confirm.it
							void act(async () => { const r = await api.rotateIntegration(it.id); setCode({ name: it.name, code: connectionCode(r.key, r.webhookSecret) }) }, '')
						}}>Créer le code</button>
						: <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void act(() => api.deleteIntegration(confirm!.it.id), 'Connexion supprimée.')}>Supprimer</button>}
				</>}>
				{confirm?.kind === 'rotate'
					? <p>L’ancien code de « {confirm.it.name} » cesse de fonctionner immédiatement. Vous devrez coller le nouveau dans l’application.</p>
					: <p>« {confirm?.it.name} » n’aura plus accès à S-Drive et son historique d’échanges sera effacé. Les fichiers déjà reçus restent dans le compte.</p>}
			</Dialog>
		</AdminLayout>
	)
}

function ScopePicker({ value, onChange }: { value: IntegrationScope[]; onChange: (v: IntegrationScope[]) => void }) {
	return (
		<fieldset className="intg-scopes">
			<legend>Permissions</legend>
			{SCOPES.map((s) => (
				<div key={s.value}>
					<Checkbox label={s.label} checked={value.includes(s.value)}
						onChange={(on) => onChange(on ? [...value, s.value] : value.filter((v) => v !== s.value))} />
					<span className="muted">{s.text}</span>
				</div>
			))}
		</fieldset>
	)
}

function ScopesDialog({ integration, onClose, onSave }: { integration: Integration | null; onClose: () => void; onSave: (s: IntegrationScope[]) => void }) {
	const [scopes, setScopes] = useState<IntegrationScope[]>([])
	useEffect(() => { if (integration) setScopes(integration.scopes) }, [integration])
	return (
		<Dialog open={integration !== null} onClose={onClose} title={`Permissions de ${integration?.name ?? ''}`}
			footer={<>
				<button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
				<button type="button" className="btn btn-primary" disabled={scopes.length === 0} onClick={() => onSave(scopes)}>Enregistrer</button>
			</>}>
			<ScopePicker value={scopes} onChange={setScopes} />
		</Dialog>
	)
}

function CreateDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (name: string, key: string, secret: string) => void }) {
	const { data } = useData(() => (open ? api.adminUsers({}) : Promise.resolve(null)), [open])
	const users = (data?.users ?? []).filter((u) => u.status === 'active')
	const [name, setName] = useState('Dashboard GTC')
	const [ownerId, setOwnerId] = useState('')
	const [folder, setFolder] = useState('GTC')
	const [scopes, setScopes] = useState<IntegrationScope[]>(DEFAULT_SCOPES)
	const [fields, setFields] = useState<Record<string, string>>({})
	const [error, setError] = useState('')
	const [busy, setBusy] = useState(false)

	const submit = async (e: FormEvent) => {
		e.preventDefault()
		setBusy(true)
		setError('')
		setFields({})
		try {
			const r = await api.createIntegration({ name: name.trim(), ownerId: ownerId || users[0]?.id || '', rootFolder: folder.trim(), scopes })
			onCreated(name.trim(), r.key, r.webhookSecret)
		} catch (err) {
			if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields)
			else setError(err instanceof ApiError ? err.message : 'Création impossible.')
		} finally {
			setBusy(false)
		}
	}
	return (
		<Dialog open={open} onClose={onClose} title="Connecter une application"
			footer={<>
				<button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
				<button type="submit" form="intg-form" className="btn btn-primary" disabled={busy || scopes.length === 0}>{busy ? 'Création…' : 'Créer le code'}</button>
			</>}>
			<form id="intg-form" onSubmit={submit} noValidate>
				<Field label="Nom de l’application" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} error={fields.name} />
				<label className="intg-select">
					<span>Compte S-Drive qui reçoit les fichiers</span>
					<select value={ownerId || users[0]?.id || ''} onChange={(e) => setOwnerId(e.target.value)}>
						{users.map((u) => <option key={u.id} value={u.id}>{u.displayName} (@{u.username})</option>)}
					</select>
					{fields.ownerId && <span className="field-msg field-msg--error">{fields.ownerId}</span>}
				</label>
				<Field label="Dossier réservé" value={folder} onChange={(e) => setFolder(e.target.value)} maxLength={255} error={fields.rootFolder}
					hint="L’application ne voit que ce dossier, créé à la racine du compte." />
				<ScopePicker value={scopes} onChange={setScopes} />
				{fields.scopes && <p className="form-error">{fields.scopes}</p>}
				{error && <p className="form-error" role="alert">{error}</p>}
			</form>
		</Dialog>
	)
}

function CodeDialog({ code, onClose }: { code: { name: string; code: string } | null; onClose: () => void }) {
	const toast = useToast()
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(code!.code)
			toast('Code copié.')
		} catch {
			toast('Copie impossible : sélectionnez le code et copiez-le.', 'critical')
		}
	}
	return (
		<Dialog open={code !== null} onClose={onClose} title="Code de connexion"
			footer={<button type="button" className="btn btn-primary" onClick={onClose}>Terminé</button>}>
			<p>Collez ce code dans <strong>{code?.name}</strong> (Dashboard GTC : menu « S-Drive »).</p>
			<div className="invite-link">
				<input readOnly value={code?.code ?? ''} aria-label="Code de connexion" onFocus={(e) => e.target.select()} />
				<button type="button" className="btn btn-secondary" onClick={copy}>Copier</button>
			</div>
			<p className="form-warning"><IconAlert size={18} /><span>Il donne accès au dossier de cette connexion et ne sera plus affiché. En cas de doute, créez un nouveau code : l’ancien est coupé aussitôt.</span></p>
		</Dialog>
	)
}
