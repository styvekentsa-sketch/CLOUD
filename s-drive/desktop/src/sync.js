'use strict'
// =============================================================================
//  Moteur de synchronisation bidirectionnelle « dossier local <-> S-Drive ».
//
//  Principe (comme les clients pros) : on compare trois états pour chaque chemin
//    L = le fichier sur le PC, R = le fichier dans S-Drive, S = l'état lors de la
//    dernière synchronisation réussie (enregistré dans state.json).
//  - changé d'un seul côté            -> on recopie vers l'autre côté ;
//  - changé des deux côtés (conflit)  -> rien n'est écrasé : la version du PC est
//    renommée « nom (copie en conflit NOMPC AAAA-MM-JJ HHhMM).ext » et envoyée,
//    la version de S-Drive reprend le nom d'origine ;
//  - supprimé d'un côté, inchangé de l'autre -> supprimé de l'autre côté
//    (corbeille S-Drive / corbeille Windows : toujours récupérable) ;
//  - supprimé d'un côté, modifié de l'autre  -> la modification gagne (recopiée).
//  Garde-fous : dossier local absent -> arrêt ; suppressions massives -> pause et
//  demande de confirmation ; fichiers en cours d'écriture -> repoussés au passage suivant.
// =============================================================================

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { EventEmitter } = require('node:events')

const IGNORE = [
	/^desktop\.ini$/i, /^thumbs\.db$/i, /^\.ds_store$/i, /^~\$/, /^\.~lock\./, /\.tmp$/i, /\.part$/i, /^\.~sdrive-/,
	/^\.sdrive/, /\.crdownload$/i, /^\$recycle\.bin$/i, /^system volume information$/i,
]
// Noms refusés par S-Drive (communs Windows / macOS / Linux) : ignorés et signalés
const INVALID = /[\\:*?"<>|\u0000-\u001f]|\.$|^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i
const MTIME_TOLERANCE = 2000          // ms (systèmes de fichiers FAT/exFAT : précision 2 s)
const SETTLE_MS = 3000                 // un fichier modifié il y a moins de 3 s est peut-être encore en écriture
const MASS_DELETE_MIN = 20
const MASS_DELETE_RATIO = 0.5

const keyOf = (p) => p.normalize('NFC').toLowerCase()
const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const ignored = (name) => IGNORE.some((re) => re.test(name))

function conflictName(p, device) {
	const d = new Date()
	const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}h${String(d.getMinutes()).padStart(2, '0')}`
	const dir = parentOf(p)
	const base = p.slice(dir ? dir.length + 1 : 0)
	const dot = base.lastIndexOf('.')
	const [stem, ext] = dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, '']
	const name = `${stem} (copie en conflit ${device} ${stamp})${ext}`
	return dir ? `${dir}/${name}` : name
}

class SyncEngine extends EventEmitter {
	/**
	 * @param {object} o
	 * @param {import('./remote').Remote} o.remote
	 * @param {string} o.root           dossier local synchronisé
	 * @param {string} o.statePath      fichier d'état (state.json)
	 * @param {(abs: string) => Promise<void>} [o.trashLocal]  mise à la corbeille locale (Electron : shell.trashItem)
	 * @param {string} [o.device]
	 */
	constructor({ remote, root, statePath, trashLocal, device }) {
		super()
		this.remote = remote
		this.root = root
		this.statePath = statePath
		this.trashLocal = trashLocal || ((abs) => fsp.rm(abs, { recursive: true, force: true }))
		this.device = (device || os.hostname()).replace(/[\\/:*?"<>|]/g, '').slice(0, 30) || 'PC'
		this.state = { version: 1, entries: {} }
		this.running = false
		this.allowMassDelete = false
	}

	async loadState() {
		try {
			const s = JSON.parse(await fsp.readFile(this.statePath, 'utf8'))
			if (s && s.version === 1 && s.entries) this.state = s
		} catch { /* première synchronisation */ }
	}

	async saveState() {
		const tmp = this.statePath + '.tmp'
		await fsp.mkdir(path.dirname(this.statePath), { recursive: true })
		await fsp.writeFile(tmp, JSON.stringify(this.state))
		await fsp.rename(tmp, this.statePath)
	}

	abs(p) { return path.join(this.root, ...p.split('/')) }

	/** Inventaire local : Map(clé -> { path, kind, size, mtime }) ; noms invalides signalés à part. */
	async scanLocal() {
		const out = new Map()
		const invalid = []
		const walk = async (dirAbs, rel) => {
			let list
			try { list = await fsp.readdir(dirAbs, { withFileTypes: true }) } catch { return }
			for (const d of list) {
				if (ignored(d.name)) continue
				if (d.isSymbolicLink()) continue
				const p = rel ? `${rel}/${d.name}` : d.name
				if (INVALID.test(d.name)) { invalid.push(p); continue }
				const full = path.join(dirAbs, d.name)
				if (d.isDirectory()) {
					out.set(keyOf(p), { path: p, kind: 'folder', size: 0, mtime: 0 })
					await walk(full, p)
				} else if (d.isFile()) {
					try {
						const st = await fsp.stat(full)
						out.set(keyOf(p), { path: p, kind: 'file', size: st.size, mtime: st.mtimeMs })
					} catch { /* supprimé entre-temps */ }
				}
			}
		}
		await walk(this.root, '')
		return { local: out, invalid }
	}

	async scanRemote() {
		const t = await this.remote.tree()
		const out = new Map()
		for (const i of t.items) out.set(keyOf(i.path), { path: i.path, kind: i.kind, size: i.size, mtime: Date.parse(i.updatedAt), updatedAt: i.updatedAt })
		return { remote: out, usage: t.usage }
	}

	/** Une passe complète. Retourne un compte rendu. */
	async run() {
		if (this.running) return { skipped: true }
		this.running = true
		const report = { uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0, conflicts: 0, errors: [], invalid: [], deferred: 0 }
		const act = (type, p, extra = {}) => this.emit('activity', { type, path: p, at: new Date().toISOString(), ...extra })
		try {
			if (!fs.existsSync(this.root)) {
				// Dossier absent (disque débranché, renommé…) : surtout ne rien supprimer côté cloud
				throw Object.assign(new Error(`Dossier introuvable : ${this.root}`), { code: 'root_missing' })
			}
			await this.loadState()
			this.emit('phase', 'scan')
			const [{ local, invalid }, { remote, usage }] = await Promise.all([this.scanLocal(), this.scanRemote()])
			report.invalid = invalid
			report.usage = usage
			const S = this.state.entries
			const now = Date.now()

			const lChanged = (L, s) => !s || L.size !== s.lsize || Math.abs(L.mtime - s.lmtime) > MTIME_TOLERANCE
			const rChanged = (R, s) => !s || R.size !== s.rsize || R.updatedAt !== s.rtime

			// --- Plan ---
			const keys = new Set([...local.keys(), ...remote.keys(), ...Object.keys(S)])
			const plan = { mkRemote: [], mkLocal: [], up: [], down: [], conflict: [], delRemote: [], delLocal: [], forget: [], adopt: [] }
			for (const k of keys) {
				const L = local.get(k), R = remote.get(k), s = S[k]
				const kind = (L || R || s).kind
				if (kind === 'folder' || L?.kind === 'folder' || R?.kind === 'folder') {
					if (L && R) { if (L.kind === R.kind) plan.adopt.push({ k, L, R }) ; continue }
					if (L && !R) { (s ? plan.delLocal : plan.mkRemote).push({ k, L, R, s }); continue }
					if (!L && R) { (s ? plan.delRemote : plan.mkLocal).push({ k, L, R, s }); continue }
					plan.forget.push(k)
					continue
				}
				// Fichier modifié SUR LE PC il y a moins de 3 s : peut-être encore en cours d'écriture -> passage suivant.
				// (Un fichier tout juste téléchargé, identique à l'état enregistré, n'est pas concerné.)
				if (L && lChanged(L, s) && now - L.mtime < SETTLE_MS) { report.deferred++; continue }
				if (L && R) {
					const lc = lChanged(L, s), rc = rChanged(R, s)
					if (!s && L.size === R.size) plan.adopt.push({ k, L, R })
					else if (lc && rc) plan.conflict.push({ k, L, R })
					else if (lc) plan.up.push({ k, L, R })
					else if (rc) plan.down.push({ k, L, R })
				} else if (L && !R) {
					if (s && !lChanged(L, s)) plan.delLocal.push({ k, L, s })
					else plan.up.push({ k, L })
				} else if (!L && R) {
					if (s && !rChanged(R, s)) plan.delRemote.push({ k, R, s })
					else plan.down.push({ k, R })
				} else plan.forget.push(k)
			}

			// --- Garde-fou : suppressions massives ---
			const known = Object.keys(S).length
			const dels = plan.delLocal.length + plan.delRemote.length
			if (!this.allowMassDelete && known >= MASS_DELETE_MIN && dels >= MASS_DELETE_MIN && dels / known >= MASS_DELETE_RATIO) {
				this.emit('confirm', { deleteLocal: plan.delLocal.length, deleteRemote: plan.delRemote.length, total: known })
				throw Object.assign(new Error(`Synchronisation en pause : ${dels} suppressions demandées sur ${known} éléments. Confirmez dans l’application.`), { code: 'mass_delete' })
			}
			this.allowMassDelete = false

			const total = plan.mkRemote.length + plan.mkLocal.length + plan.up.length + plan.down.length + plan.conflict.length + dels
			let done = 0
			const step = (label) => { done++; this.emit('progress', { done, total, label }) }
			const record = (k, L, R) => { S[k] = { path: (R || L).path, kind: (R || L).kind, lsize: L?.size ?? 0, lmtime: L?.mtime ?? 0, rsize: R?.size ?? 0, rtime: R?.updatedAt ?? '' } }
			const guard = async (p, fn) => {
				try { await fn() } catch (e) {
					report.errors.push({ path: p, message: e.message })
					if (['auth', 'network', 'maintenance', 'throttled'].includes(e.code)) throw e // inutile de continuer
				}
			}
			for (const { k, L, R } of plan.adopt) record(k, L, R)
			for (const k of plan.forget) delete S[k]

			// Dossiers d'abord (parents avant enfants)
			this.emit('phase', 'transfer')
			for (const { k, L } of plan.mkRemote.sort((a, b) => a.L.path.length - b.L.path.length)) {
				await guard(L.path, async () => { await this.remote.mkdir(L.path); S[k] = { path: L.path, kind: 'folder' }; step(L.path) })
			}
			for (const { k, R } of plan.mkLocal.sort((a, b) => a.R.path.length - b.R.path.length)) {
				await guard(R.path, async () => { await fsp.mkdir(this.abs(R.path), { recursive: true }); S[k] = { path: R.path, kind: 'folder' }; step(R.path) })
			}

			// Envois : les parents distants existent-ils ? (dossier local nouveau = créé ci-dessus)
			for (const { k, L } of plan.up) {
				await guard(L.path, async () => {
					await this.remote.upload(this.abs(L.path), L.path)
					report.uploaded++
					S[k] = { path: L.path, kind: 'file', lsize: L.size, lmtime: L.mtime, rsize: L.size, rtime: '__pending__' }
					act('upload', L.path, { size: L.size })
					step(L.path)
				})
			}
			for (const { k, R } of plan.down) {
				await guard(R.path, async () => {
					const dest = this.abs(R.path)
					await this.remote.download(R.path, dest, R.mtime)
					const st = await fsp.stat(dest)
					report.downloaded++
					S[k] = { path: R.path, kind: 'file', lsize: st.size, lmtime: st.mtimeMs, rsize: R.size, rtime: R.updatedAt }
					act('download', R.path, { size: R.size })
					step(R.path)
				})
			}
			for (const { k, L, R } of plan.conflict) {
				await guard(L.path, async () => {
					// La version du PC est gardée sous un autre nom (envoyée au prochain passage), celle du cloud reprend le nom
					const cname = conflictName(L.path, this.device)
					await fsp.rename(this.abs(L.path), this.abs(cname))
					await this.remote.download(R.path, this.abs(R.path), R.mtime)
					const st = await fsp.stat(this.abs(R.path))
					S[k] = { path: R.path, kind: 'file', lsize: st.size, lmtime: st.mtimeMs, rsize: R.size, rtime: R.updatedAt }
					report.conflicts++
					act('conflict', L.path, { copy: cname })
					step(L.path)
				})
			}

			// Suppressions en dernier (fichiers, puis dossiers des plus profonds aux moins profonds)
			this.emit('phase', 'delete')
			const byDepth = (a, b) => (b.L || b.R).path.split('/').length - (a.L || a.R).path.split('/').length
			for (const { k, R } of plan.delRemote.sort(byDepth)) {
				await guard(R.path, async () => {
					if (R.kind === 'folder' && [...remote.values()].some((x) => x.path.toLowerCase().startsWith(R.path.toLowerCase() + '/') && rChanged(x, S[keyOf(x.path)]))) return
					await this.remote.remove(R.path)
					delete S[k]
					report.deletedRemote++
					act('delete-remote', R.path)
					step(R.path)
				})
			}
			for (const { k, L } of plan.delLocal.sort(byDepth)) {
				await guard(L.path, async () => {
					const full = this.abs(L.path)
					if (L.kind === 'folder') {
						// Un dossier local n'est retiré que s'il ne contient plus rien de non synchronisé
						const left = await fsp.readdir(full).catch(() => [])
						if (left.some((n) => !ignored(n))) return
					}
					await this.trashLocal(full)
					delete S[k]
					report.deletedLocal++
					act('delete-local', L.path)
					step(L.path)
				})
			}

			// Horodatages distants des fichiers envoyés : relus en une requête
			if (Object.values(S).some((e) => e.rtime === '__pending__')) {
				const { remote: fresh, usage: u2 } = await this.scanRemote()
				report.usage = u2
				for (const [k, e] of Object.entries(S)) {
					if (e.rtime !== '__pending__') continue
					const R = fresh.get(k)
					if (R) { e.rtime = R.updatedAt; e.rsize = R.size } else delete S[k]
				}
			}
			await this.saveState()
			report.ok = true
			return report
		} catch (e) {
			report.ok = false
			report.fatal = e.message
			report.code = e.code
			await this.saveState().catch(() => {})
			return report
		} finally {
			this.running = false
			this.emit('phase', 'idle')
		}
	}
}

module.exports = { SyncEngine, conflictName, keyOf }
