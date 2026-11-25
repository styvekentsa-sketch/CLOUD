import type { ReactNode } from 'react'
import { api } from '../../api'
import { IconRefresh } from '../../components/Icons'
import { Badge, useData, type Tone } from '../../components/ui'
import { bytes, dateTime, duration } from '../../format'
import { AdminLayout, PageHeader } from './AdminLayout'

const level = (ratio: number): Tone => (ratio > 0.9 ? 'critical' : ratio > 0.75 ? 'warning' : 'good')
const levelLabel = (ratio: number) => (ratio > 0.9 ? 'Presque plein' : ratio > 0.75 ? 'À surveiller' : 'Confortable')

/** Carte d'une ressource : chiffre « restant » en grand, barre d'occupation, détail en dessous. */
function ResourceCard({ title, total, used, free, freeLabel, children }: {
	title: string; total: number; used: number; free: number; freeLabel: string; children?: ReactNode
}) {
	const ratio = total > 0 ? used / total : 0
	const pct = Math.round(ratio * 100)
	return (
		<section className="sys-card res-card">
			<div className="res-head">
				<h2>{title}</h2>
				<Badge tone={level(ratio)}>{levelLabel(ratio)}</Badge>
			</div>
			<p className="res-free"><strong>{bytes(free)}</strong> <span className="muted">{freeLabel}</span></p>
			<div className="meter-row">
				<div className="meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={`${title} utilisé`}>
					<span className={ratio > 0.9 ? 'meter--critical' : ratio > 0.75 ? 'meter--warning' : ''} style={{ width: `${pct}%` }} />
				</div>
				<span>{pct} %</span>
			</div>
			<dl className="w-kv res-kv">
				<dt>Capacité totale</dt><dd>{bytes(total)}</dd>
				<dt>Utilisé</dt><dd>{bytes(used)}</dd>
				<dt>Restant</dt><dd>{bytes(free)}</dd>
				{children}
			</dl>
		</section>
	)
}

/** « Serveur VPS » : ressources totales et restantes du serveur qui héberge S-Drive. */
export function Server() {
	const { data: r, reload, loading } = useData(() => api.resources(), [], 30_000)

	return (
		<AdminLayout>
			<PageHeader title="Serveur VPS"
				subtitle="Espace disque, mémoire vive et processeur du serveur qui héberge S-Drive. Actualisé toutes les 30 secondes."
				actions={<button type="button" className="btn btn-ghost" onClick={reload} disabled={loading}>
					<IconRefresh size={18} className={loading ? 'spin' : undefined} /> Actualiser
				</button>} />
			{!r ? <p className="muted">Chargement…</p> : (
				<>
					<div className="sys-grid">
						{r.disk ? (
							<ResourceCard title="Stockage (disque)" total={r.disk.total} used={r.disk.used} free={r.disk.free} freeLabel="d’espace disque restant">
								<dt>Fichiers S-Drive</dt><dd>{bytes(r.sdrive.files)}</dd>
								<dt>Base de données</dt><dd>{bytes(r.sdrive.database)}</dd>
								<dt>Système et autres</dt><dd>{bytes(Math.max(0, r.disk.used - r.sdrive.files - r.sdrive.database))}</dd>
							</ResourceCard>
						) : (
							<section className="sys-card"><h2>Stockage (disque)</h2><p className="muted">Capacité du disque indisponible.</p></section>
						)}
						<ResourceCard title="Mémoire vive (RAM)" total={r.memory.total} used={r.memory.used} free={r.memory.available} freeLabel="de mémoire disponible">
							{r.memory.swapTotal > 0 && <><dt>Mémoire d’échange</dt><dd>{bytes(r.memory.swapTotal - r.memory.swapFree)} sur {bytes(r.memory.swapTotal)}</dd></>}
						</ResourceCard>
						<section className="sys-card res-card">
							<div className="res-head">
								<h2>Processeur</h2>
								<Badge tone={level(r.cpu.load[0] / Math.max(1, r.cpu.cores))}>{levelLabel(r.cpu.load[0] / Math.max(1, r.cpu.cores))}</Badge>
							</div>
							<p className="res-free"><strong>{r.cpu.cores} cœur{r.cpu.cores > 1 ? 's' : ''}</strong> <span className="muted">virtuel{r.cpu.cores > 1 ? 's' : ''}</span></p>
							<dl className="w-kv res-kv">
								{r.cpu.model && <><dt>Modèle</dt><dd>{r.cpu.model}</dd></>}
								<dt>Charge moyenne</dt><dd>{r.cpu.load.map((l) => l.toFixed(2)).join(' / ')} <span className="muted">(1, 5, 15 min)</span></dd>
								<dt>Système</dt><dd>{r.host.platform}</dd>
								<dt>Allumé depuis</dt><dd>{duration(r.host.uptimeSeconds)}</dd>
							</dl>
						</section>
					</div>
					<p className="muted sys-note">Mesuré le {dateTime(r.measuredAt)}. « Restant » pour la mémoire inclut le cache que le système libère à la demande. Quand le disque approche 90 %, pensez à vider les corbeilles (Système) ou à agrandir l’offre VPS chez Hostinger.</p>
				</>
			)}
		</AdminLayout>
	)
}
