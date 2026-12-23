import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, ApiError, shareUrl, TAG_COLORS, type FileItem, type MyShare, type Tag, type TreeFolder } from '../api'
import { Soon } from '../components/AppShell'
import { Field } from '../components/Guest'
import {
	IconCheck, IconChevronRight, IconEdit, IconExport, IconFile, IconFolder, IconLink, IconLock, IconMore, IconPlus,
	IconShare, IconTag, IconTrash, IconTree,
} from '../components/Icons'
import { ActionMenu, Badge, Dialog, useToast, type MenuAction } from '../components/ui'
import { ago, dateTime } from '../format'

// =============================================================================
//  Fichiers : Partages (liens publics), Étiquettes, Arborescence des dossiers,
//  et les fenêtres « Partager » / « Étiquettes » ouvertes depuis le menu ⋯.
// =============================================================================

const errorText = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback)

async function copyText(text: string): Promise<boolean> {
	try { await navigator.clipboard.writeText(text); return true } catch { return false }
}

/** Date locale (aaaa-mm-jj) pour <input type="date">, à `days` jours d'aujourd'hui. */
const dayInput = (days: number) => {
	const d = new Date(Date.now() + days * 86400000)
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
/** Fin de la journée choisie (le lien fonctionne jusqu'au soir). */
const endOfDay = (v: string) => new Date(`${v}T23:59:59`).toISOString()

function ShareBadges({ s }: { s: MyShare }) {
	return (
		<span className="share-badges">
			{!s.available ? <Badge tone="critical">Élément supprimé</Badge>
				: s.status === 'expired' ? <Badge tone="warning">Expiré</Badge>
					: <Badge tone="good">Actif</Badge>}
			{s.protected && <Badge tone="neutral" icon={<IconLock size={13} />}>Mot de passe</Badge>}
			{s.expiresAt && s.status !== 'expired' && <Badge tone="info">Expire {new Date(s.expiresAt).toLocaleDateString()}</Badge>}
		</span>
	)
}

// --- Fenêtre « Partager » ---------------------------------------------------------------------
export function ShareDialog({ item, onClose, onChanged }: { item: Pick<FileItem, 'id' | 'name' | 'kind'> | null; onClose: () => void; onChanged?: () => void }) {
	const toast = useToast()
	const [shares, setShares] = useState<MyShare[] | null>(null)
	const [usePw, setUsePw] = useState(false)
	const [pw, setPw] = useState('')
	const [useExp, setUseExp] = useState(false)
	const [exp, setExp] = useState(dayInput(7))
	const [error, setError] = useState('')
	const [busy, setBusy] = useState(false)
	const [editing, setEditing] = useState<MyShare | null>(null)

	const load = useCallback(() => {
		if (!item) return
		api.myShares(item.id).then((r) => setShares(r.shares)).catch(() => setShares([]))
	}, [item])
	useEffect(() => {
		if (!item) return
		setShares(null); setUsePw(false); setPw(''); setUseExp(false); setExp(dayInput(7)); setError(''); setEditing(null)
		load()
	}, [item, load])

	const copy = async (s: MyShare) => {
		if (!s.token) return
		toast((await copyText(shareUrl(s.token))) ? 'Lien copié dans le presse-papiers.' : 'Copie impossible : sélectionnez le lien et copiez-le.', 'good')
	}

	const create = async (e: FormEvent) => {
		e.preventDefault()
		if (!item) return
		setBusy(true)
		setError('')
		try {
			const s = await api.createShare(item.id, { password: usePw ? pw : null, expiresAt: useExp ? endOfDay(exp) : null })
			if (s.token && (await copyText(shareUrl(s.token)))) toast('Lien créé et copié dans le presse-papiers.')
			else toast('Lien créé.')
			setUsePw(false); setPw(''); setUseExp(false)
			load()
			onChanged?.()
		} catch (err) {
			setError(errorText(err, 'Création du lien impossible.'))
		} finally {
			setBusy(false)
		}
	}

	const remove = async (s: MyShare) => {
		try {
			await api.deleteShare(s.id)
			toast('Lien supprimé : il ne fonctionne plus.')
			load()
			onChanged?.()
		} catch (err) { toast(errorText(err, 'Suppression impossible.'), 'critical') }
	}

	return (
		<Dialog open={!!item} onClose={onClose} title={item ? `Partager « ${item.name} »` : 'Partager'} wide>
			<h3 className="share-h">Liens de partage</h3>
			<p className="muted share-intro">Toute personne qui a le lien peut {item?.kind === 'folder' ? 'parcourir ce dossier et télécharger son contenu' : 'voir et télécharger ce fichier'}, sans compte S-Drive.</p>
			{shares === null ? <p className="muted">Chargement…</p> : shares.length === 0 ? <p className="muted">Aucun lien pour l’instant.</p> : (
				<ul className="share-list">
					{shares.map((s) => (
						<li key={s.id}>
							<div className="share-row">
								<IconLink size={18} />
								{s.token
									? <input className="share-url" readOnly value={shareUrl(s.token)} onFocus={(e) => e.target.select()} aria-label="Adresse du lien" />
									: <span className="muted">Lien créé avant cette version (non recopiable)</span>}
								{s.token && <button type="button" className="btn btn-secondary btn-sm" onClick={() => copy(s)}>Copier</button>}
								<ActionMenu label="Options du lien" trigger={<IconMore />} actions={[
									...(s.token ? [{ label: 'Ouvrir le lien', icon: <IconExport size={18} />, onSelect: () => window.open(shareUrl(s.token!), '_blank', 'noopener') }] : []),
									{ label: 'Mot de passe et expiration', icon: <IconEdit size={18} />, onSelect: () => setEditing(s) },
									'separator',
									{ label: 'Supprimer le lien', icon: <IconTrash size={18} />, danger: true, onSelect: () => remove(s) },
								]} />
							</div>
							<div className="share-sub">
								<ShareBadges s={s} />
								<span className="muted">{s.views} vue{s.views > 1 ? 's' : ''} · {s.downloads} téléchargement{s.downloads > 1 ? 's' : ''} · créé {ago(s.createdAt)}</span>
							</div>
						</li>
					))}
				</ul>
			)}

			<form className="share-form" onSubmit={create} noValidate>
				<h3 className="share-h">Nouveau lien</h3>
				<label className="check"><input type="checkbox" checked={usePw} onChange={(e) => setUsePw(e.target.checked)} /> Protéger par un mot de passe</label>
				{usePw && <Field id="share-pw" label="Mot de passe du lien" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" maxLength={200} />}
				<label className="check"><input type="checkbox" checked={useExp} onChange={(e) => setUseExp(e.target.checked)} /> Date d’expiration</label>
				{useExp && <input className="share-date" type="date" value={exp} min={dayInput(0)} onChange={(e) => setExp(e.target.value)} aria-label="Le lien fonctionne jusqu’au" />}
				{error && <p className="form-error" role="alert">{error}</p>}
				<div className="pw-actions">
					<button type="button" className="btn btn-ghost" onClick={onClose}>Fermer</button>
					<button type="submit" className="btn btn-primary" disabled={busy || (usePw && pw.length < 4) || (useExp && !exp)}>
						<IconLink size={18} /> {busy ? '…' : 'Créer un lien'}
					</button>
				</div>
			</form>
			<ShareEditDialog share={editing} onClose={() => setEditing(null)} onSaved={() => { load(); onChanged?.() }} />
		</Dialog>
	)
}

/** Mot de passe et date d'expiration d'un lien existant. */
function ShareEditDialog({ share, onClose, onSaved }: { share: MyShare | null; onClose: () => void; onSaved: () => void }) {
	const toast = useToast()
	const [pwMode, setPwMode] = useState<'keep' | 'set' | 'none'>('keep')
	const [pw, setPw] = useState('')
	const [useExp, setUseExp] = useState(false)
	const [exp, setExp] = useState('')
	const [error, setError] = useState('')
	const [busy, setBusy] = useState(false)
	useEffect(() => {
		if (!share) return
		setPwMode(share.protected ? 'keep' : 'none'); setPw(''); setError('')
		setUseExp(!!share.expiresAt)
		setExp(share.expiresAt ? new Date(share.expiresAt).toLocaleDateString('sv-SE') : dayInput(7))
	}, [share])
	const save = async (e: FormEvent) => {
		e.preventDefault()
		if (!share) return
		setBusy(true)
		setError('')
		try {
			const change: { password?: string | null; expiresAt?: string | null } = { expiresAt: useExp ? endOfDay(exp) : null }
			if (pwMode === 'set') change.password = pw
			if (pwMode === 'none' && share.protected) change.password = null
			await api.updateShare(share.id, change)
			toast('Lien mis à jour.')
			onSaved()
			onClose()
		} catch (err) {
			setError(errorText(err, 'Modification impossible.'))
		} finally {
			setBusy(false)
		}
	}
	return (
		<Dialog open={!!share} onClose={onClose} title="Mot de passe et expiration">
			<form className="share-form" onSubmit={save} noValidate>
				<fieldset className="share-radios">
					<legend>Mot de passe</legend>
					{share?.protected && <label className="check"><input type="radio" name="pw" checked={pwMode === 'keep'} onChange={() => setPwMode('keep')} /> Garder le mot de passe actuel</label>}
					<label className="check"><input type="radio" name="pw" checked={pwMode === 'set'} onChange={() => setPwMode('set')} /> {share?.protected ? 'Changer le mot de passe' : 'Ajouter un mot de passe'}</label>
					<label className="check"><input type="radio" name="pw" checked={pwMode === 'none'} onChange={() => setPwMode('none')} /> Sans mot de passe</label>
				</fieldset>
				{pwMode === 'set' && <Field id="share-edit-pw" label="Nouveau mot de passe" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" maxLength={200} />}
				<label className="check"><input type="checkbox" checked={useExp} onChange={(e) => setUseExp(e.target.checked)} /> Date d’expiration</label>
				{useExp && <input className="share-date" type="date" value={exp} min={dayInput(0)} onChange={(e) => setExp(e.target.value)} aria-label="Le lien fonctionne jusqu’au" />}
				{error && <p className="form-error" role="alert">{error}</p>}
				<div className="pw-actions">
					<button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
					<button type="submit" className="btn btn-primary" disabled={busy || (pwMode === 'set' && pw.length < 4)}>{busy ? '…' : 'Enregistrer'}</button>
				</div>
			</form>
		</Dialog>
	)
}

// --- Vue « Partages » ---------------------------------------------------------------------------
export function SharesView({ tick }: { tick: number }) {
	const toast = useToast()
	const navigate = useNavigate()
	const [shares, setShares] = useState<MyShare[] | null>(null)
	const [error, setError] = useState('')
	const [managing, setManaging] = useState<MyShare | null>(null)
	const [n, setN] = useState(0)
	useEffect(() => {
		api.myShares().then((r) => { setShares(r.shares); setError('') }).catch((e) => { setShares([]); setError(errorText(e, 'Chargement impossible.')) })
	}, [tick, n])
	const reload = () => setN((x) => x + 1)

	if (shares === null) return <p className="muted files-loading">Chargement…</p>
	if (error) return <p className="form-error files-loading" role="alert">{error}</p>
	if (!shares.length) return <Soon Icon={IconShare} title="Aucun partage" text="Pour partager un fichier ou un dossier, ouvrez son menu ⋯ puis « Partager » : vous obtenez un lien à envoyer à qui vous voulez." />

	const openLocation = (s: MyShare) => {
		if (!s.itemId) return
		navigate(s.itemType === 'folder' ? `/fichiers?dossier=${s.itemId}` : s.parentId ? `/fichiers?dossier=${s.parentId}` : '/fichiers')
	}

	return (
		<>
			<table className="files-table files-table--rows shares-table">
				<thead>
					<tr>
						<th>Nom</th>
						<th className="col-link">Lien</th>
						<th className="num">Vues</th>
						<th className="num">Téléchargements</th>
						<th className="num">Créé</th>
						<th className="col-actions"><span className="sr-only">Actions</span></th>
					</tr>
				</thead>
				<tbody>
					{shares.map((s) => {
						const actions: MenuAction[] = [
							...(s.token ? [
								{ label: 'Copier le lien', icon: <IconLink size={18} />, onSelect: async () => toast((await copyText(shareUrl(s.token!))) ? 'Lien copié dans le presse-papiers.' : 'Copie impossible.') },
								{ label: 'Ouvrir le lien', icon: <IconExport size={18} />, onSelect: () => window.open(shareUrl(s.token!), '_blank', 'noopener') },
							] : []),
							...(s.available ? [
								{ label: 'Gérer les liens', icon: <IconEdit size={18} />, onSelect: () => setManaging(s) },
								{ label: 'Afficher l’emplacement', icon: <IconFolder size={18} />, onSelect: () => openLocation(s) },
							] : []),
							'separator',
							{
								label: 'Supprimer le lien', icon: <IconTrash size={18} />, danger: true, onSelect: async () => {
									try { await api.deleteShare(s.id); toast('Lien supprimé : il ne fonctionne plus.'); reload() } catch (e) { toast(errorText(e, 'Suppression impossible.'), 'critical') }
								},
							},
						]
						return (
							<tr key={s.id}>
								<td className="col-name">
									<button type="button" className="file-link" onClick={() => (s.available ? setManaging(s) : undefined)} title={s.itemName}>
										<span className={`ficon${s.itemType === 'folder' ? ' ficon--folder' : ''}`}>{s.itemType === 'folder' ? <IconFolder size={22} /> : <IconFile size={22} />}</span>
										<span className="file-text">
											<span className="file-name">{s.itemName}</span>
											<span className="file-meta">{s.views} vue{s.views > 1 ? 's' : ''} · {s.downloads} téléch. · {ago(s.createdAt)}</span>
										</span>
									</button>
									<span className="share-path muted">{s.itemPath ? `Tous les fichiers / ${s.itemPath.replaceAll('/', ' / ')}` : 'Tous les fichiers'}</span>
								</td>
								<td className="col-link"><ShareBadges s={s} /></td>
								<td className="num">{s.views}</td>
								<td className="num">{s.downloads}</td>
								<td className="num" title={dateTime(s.createdAt)}>{ago(s.createdAt)}</td>
								<td className="col-actions"><ActionMenu label={`Actions pour ${s.itemName}`} trigger={<IconMore />} actions={actions} /></td>
							</tr>
						)
					})}
				</tbody>
			</table>
			<p className="muted files-note">Un lien fonctionne pour toute personne qui le connaît. Supprimez-le dès qu’il ne sert plus.</p>
			<ShareDialog item={managing && managing.itemId ? { id: managing.itemId, name: managing.itemName, kind: managing.itemType } : null}
				onClose={() => setManaging(null)} onChanged={reload} />
		</>
	)
}

// --- Étiquettes ---------------------------------------------------------------------------------
function ColorPicker({ value, onChange }: { value: string; onChange: (c: string) => void }) {
	return (
		<div className="tag-colors" role="radiogroup" aria-label="Couleur">
			{TAG_COLORS.map((c) => (
				<button key={c} type="button" role="radio" aria-checked={value === c} aria-label={c} className={`tag-color${value === c ? ' is-active' : ''}`}
					style={{ background: c }} onClick={() => onChange(c)}>{value === c && <IconCheck size={14} />}</button>
			))}
		</div>
	)
}

export function TagChip({ tag, onClick }: { tag: Tag; onClick?: () => void }) {
	const content = <><span className="tag-dot" style={{ background: tag.color }} />{tag.name}</>
	return onClick
		? <button type="button" className="tag-chip" onClick={onClick}>{content}</button>
		: <span className="tag-chip">{content}</span>
}

/** Créer ou modifier une étiquette. */
function TagEditDialog({ open, tag, onClose, onSaved }: { open: boolean; tag: Tag | null; onClose: () => void; onSaved: (t: Tag) => void }) {
	const [name, setName] = useState('')
	const [color, setColor] = useState(TAG_COLORS[0])
	const [error, setError] = useState('')
	const [busy, setBusy] = useState(false)
	useEffect(() => { if (open) { setName(tag?.name ?? ''); setColor(tag?.color ?? TAG_COLORS[0]); setError('') } }, [open, tag])
	const submit = async (e: FormEvent) => {
		e.preventDefault()
		setBusy(true)
		setError('')
		try {
			const t = tag ? await api.updateTag(tag.id, name, color) : await api.createTag(name, color)
			onSaved(t)
			onClose()
		} catch (err) {
			setError(err instanceof ApiError ? (err.fields.name ?? err.message) : 'Enregistrement impossible.')
		} finally {
			setBusy(false)
		}
	}
	return (
		<Dialog open={open} onClose={onClose} title={tag ? 'Modifier l’étiquette' : 'Nouvelle étiquette'}>
			<form className="name-form" onSubmit={submit} noValidate>
				<Field id="tag-name" label="Nom de l’étiquette" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} error={error || undefined} autoFocus />
				<ColorPicker value={color} onChange={setColor} />
				<div className="pw-actions">
					<button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
					<button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? '…' : tag ? 'Enregistrer' : 'Créer'}</button>
				</div>
			</form>
		</Dialog>
	)
}

/** Fenêtre « Étiquettes » d'un fichier ou dossier : cocher / décocher, en créer une. */
export function TagsDialog({ item, onClose, onSaved }: { item: FileItem | null; onClose: () => void; onSaved: () => void }) {
	const toast = useToast()
	const [all, setAll] = useState<Tag[] | null>(null)
	const [picked, setPicked] = useState<Set<string>>(new Set())
	const [creating, setCreating] = useState(false)
	const [busy, setBusy] = useState(false)
	useEffect(() => {
		if (!item) return
		setAll(null)
		setPicked(new Set((item.tags ?? []).map((t) => t.id)))
		api.tags().then((r) => setAll(r.tags)).catch(() => setAll([]))
	}, [item])
	const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n })
	const save = async () => {
		if (!item) return
		setBusy(true)
		try {
			await api.setFileTags(item.id, [...picked])
			toast('Étiquettes enregistrées.')
			onSaved()
			onClose()
		} catch (e) { toast(errorText(e, 'Enregistrement impossible.'), 'critical') } finally { setBusy(false) }
	}
	return (
		<Dialog open={!!item} onClose={onClose} title={item ? `Étiquettes de « ${item.name} »` : 'Étiquettes'}
			footer={<>
				<button type="button" className="btn btn-ghost" onClick={onClose}>Annuler</button>
				<button type="button" className="btn btn-primary" onClick={save} disabled={busy || all === null}>{busy ? '…' : 'Enregistrer'}</button>
			</>}>
			{all === null ? <p className="muted">Chargement…</p> : (
				<>
					{all.length === 0 && <p className="muted">Vous n’avez pas encore d’étiquette. Créez-en une, par exemple « Factures », « Projet X » ou « Important ».</p>}
					<div className="tag-pick">
						{all.map((t) => (
							<label key={t.id} className={`tag-chip tag-chip--pick${picked.has(t.id) ? ' is-active' : ''}`}>
								<input type="checkbox" checked={picked.has(t.id)} onChange={() => toggle(t.id)} />
								<span className="tag-dot" style={{ background: t.color }} />{t.name}
								{picked.has(t.id) && <IconCheck size={14} />}
							</label>
						))}
						<button type="button" className="tag-chip tag-chip--new" onClick={() => setCreating(true)}><IconPlus size={14} /> Nouvelle étiquette</button>
					</div>
				</>
			)}
			<TagEditDialog open={creating} tag={null} onClose={() => setCreating(false)}
				onSaved={(t) => { setAll((a) => [...(a ?? []), t].sort((x, y) => x.name.localeCompare(y.name))); setPicked((p) => new Set(p).add(t.id)) }} />
		</Dialog>
	)
}

/** Vue « Étiquettes » : toutes les étiquettes du compte ; un clic montre leurs fichiers. */
export function TagsView({ tick }: { tick: number }) {
	const toast = useToast()
	const navigate = useNavigate()
	const [tags, setTags] = useState<(Tag & { count: number })[] | null>(null)
	const [editing, setEditing] = useState<Tag | null | 'new'>(null)
	const [n, setN] = useState(0)
	useEffect(() => { api.tags().then((r) => setTags(r.tags)).catch(() => setTags([])) }, [tick, n])
	const reload = () => setN((x) => x + 1)
	const dialog = <TagEditDialog open={editing !== null} tag={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={reload} />

	if (tags === null) return <p className="muted files-loading">Chargement…</p>
	if (!tags.length) {
		return (
			<>
				<div className="empty">
					<span className="empty-icon"><IconTag size={48} /></span>
					<h2>Aucune étiquette</h2>
					<p>Les étiquettes regroupent des fichiers rangés dans des dossiers différents (« Factures », « À relire »…). Créez-en une ici, ou depuis le menu ⋯ d’un fichier.</p>
					<button type="button" className="btn btn-primary empty-cta" onClick={() => setEditing('new')}><IconPlus size={18} /> Nouvelle étiquette</button>
				</div>
				{dialog}
			</>
		)
	}
	return (
		<>
			<div className="tags-head">
				<button type="button" className="btn btn-secondary" onClick={() => setEditing('new')}><IconPlus size={18} /> Nouvelle étiquette</button>
			</div>
			<ul className="tag-grid">
				{tags.map((t) => (
					<li key={t.id} className="tag-card">
						<button type="button" className="tag-card-main" onClick={() => navigate(`/fichiers/etiquettes?etiquette=${t.id}`)}>
							<span className="tag-card-icon" style={{ color: t.color }}><IconTag size={26} /></span>
							<span className="tag-card-text">
								<strong>{t.name}</strong>
								<span className="muted">{t.count} élément{t.count > 1 ? 's' : ''}</span>
							</span>
						</button>
						<ActionMenu label={`Actions pour ${t.name}`} trigger={<IconMore />} actions={[
							{ label: 'Modifier', icon: <IconEdit size={18} />, onSelect: () => setEditing(t) },
							'separator',
							{
								label: 'Supprimer l’étiquette', icon: <IconTrash size={18} />, danger: true, onSelect: async () => {
									try { await api.deleteTag(t.id); toast(`Étiquette « ${t.name} » supprimée (les fichiers sont conservés).`); reload() } catch (e) { toast(errorText(e, 'Suppression impossible.'), 'critical') }
								},
							},
						]} />
					</li>
				))}
			</ul>
			{dialog}
		</>
	)
}

// --- Arborescence des dossiers ------------------------------------------------------------------
function TreeBranch({ parent, depth, tick }: { parent: string | null; depth: number; tick: number }) {
	const [folders, setFolders] = useState<TreeFolder[] | null>(null)
	const [open, setOpen] = useState<Set<string>>(new Set())
	const navigate = useNavigate()
	useEffect(() => { api.folderTree(parent).then((r) => setFolders(r.items)).catch(() => setFolders([])) }, [parent, tick])
	if (folders === null) return <li className="tree-loading muted" style={{ paddingLeft: 12 + depth * 22 }}>Chargement…</li>
	if (!folders.length && depth === 0) return <li className="tree-loading muted">Aucun dossier. Créez-en avec « Nouveau » dans « Tous les fichiers ».</li>
	return (
		<>
			{folders.map((f) => {
				const isOpen = open.has(f.id)
				return (
					<li key={f.id} role="treeitem" aria-expanded={f.folders ? isOpen : undefined}>
						<div className="tree-row" style={{ paddingLeft: 8 + depth * 22 }}>
							{f.folders > 0 ? (
								<button type="button" className={`tree-toggle${isOpen ? ' is-open' : ''}`} aria-label={isOpen ? `Replier ${f.name}` : `Déplier ${f.name}`}
									onClick={() => setOpen((o) => { const n = new Set(o); if (n.has(f.id)) n.delete(f.id); else n.add(f.id); return n })}>
									<IconChevronRight size={16} />
								</button>
							) : <span className="tree-toggle tree-toggle--leaf" />}
							<button type="button" className="tree-name" onClick={() => navigate(`/fichiers?dossier=${f.id}`)} title={`Ouvrir ${f.name}`}>
								<span className="ficon ficon--folder"><IconFolder size={20} /></span>
								<span className="tree-label">{f.name}</span>
							</button>
							<span className="tree-count muted">
								{f.folders > 0 && `${f.folders} dossier${f.folders > 1 ? 's' : ''}`}{f.folders > 0 && f.files > 0 && ' · '}
								{f.files > 0 && `${f.files} fichier${f.files > 1 ? 's' : ''}`}{!f.folders && !f.files && 'vide'}
							</span>
						</div>
						{isOpen && <ul role="group" className="tree-list"><TreeBranch parent={f.id} depth={depth + 1} tick={tick} /></ul>}
					</li>
				)
			})}
		</>
	)
}

export function TreeView({ tick }: { tick: number }) {
	const navigate = useNavigate()
	return (
		<div className="tree">
			<button type="button" className="tree-row tree-root" onClick={() => navigate('/fichiers')}>
				<IconTree size={20} /> <strong>Tous les fichiers</strong>
			</button>
			<ul role="tree" aria-label="Arborescence des dossiers" className="tree-list">
				<TreeBranch parent={null} depth={0} tick={tick} />
			</ul>
		</div>
	)
}
