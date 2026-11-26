'use strict'
// Client du serveur S-Drive : API /api/sync (arborescence, compte) + WebDAV /dav (contenus).
// Aucune dépendance : fetch (Node 18+) et https pour les envois en flux.

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')
const { pipeline } = require('node:stream/promises')
const { Readable } = require('node:stream')

class RemoteError extends Error {
	constructor(message, status = 0, code = 'error') {
		super(message)
		this.status = status
		this.code = code
	}
}

/** « https://exemple.net » ou « exemple.net/dav/ » -> « https://exemple.net » */
function normalizeServer(input) {
	let s = String(input || '').trim()
	if (!s) throw new RemoteError('Indiquez l’adresse de votre S-Drive.')
	if (!/^https?:\/\//i.test(s)) s = 'https://' + s
	const u = new URL(s)
	const local = ['localhost', '127.0.0.1'].includes(u.hostname)
	if (u.protocol !== 'https:' && !local) throw new RemoteError('L’adresse doit être en https:// (connexion chiffrée).')
	return `${u.protocol}//${u.host}`
}

const encodePath = (p) => p.split('/').filter(Boolean).map(encodeURIComponent).join('/')

class Remote {
	constructor({ server, username, password }) {
		this.server = normalizeServer(server)
		this.auth = 'Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
		this.ua = 'S-Drive-Windows/1.0'
	}

	async request(method, url, { headers = {}, body, expect = [200] } = {}) {
		let res
		try {
			res = await fetch(this.server + url, {
				method,
				headers: { Authorization: this.auth, 'User-Agent': this.ua, ...headers },
				body,
				redirect: 'manual',
				signal: AbortSignal.timeout(120000),
			})
		} catch (e) {
			throw new RemoteError(`S-Drive injoignable (${e.cause?.code || e.message}).`, 0, 'network')
		}
		if (res.status === 401) throw new RemoteError('Identifiant ou mot de passe refusé par S-Drive.', 401, 'auth')
		if (res.status === 429) throw new RemoteError('Trop de tentatives : S-Drive bloque temporairement la connexion.', 429, 'throttled')
		if (res.status === 503) throw new RemoteError('S-Drive est en maintenance.', 503, 'maintenance')
		if (res.status === 507) throw new RemoteError('Espace insuffisant dans S-Drive (quota atteint).', 507, 'quota')
		if (!expect.includes(res.status)) {
			const text = await res.text().catch(() => '')
			let msg = text
			try { msg = JSON.parse(text).message || text } catch { /* texte brut */ }
			throw new RemoteError(msg ? `${msg}` : `Erreur S-Drive (HTTP ${res.status}).`, res.status)
		}
		return res
	}

	/** Première connexion : mot de passe du compte -> mot de passe d'application propre à l'appareil. */
	static async register(server, username, accountPassword, device) {
		const r = new Remote({ server, username, password: accountPassword })
		const res = await r.request('POST', '/api/sync/register', {
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ device }),
			expect: [201],
		})
		return { server: r.server, ...(await res.json()) }
	}

	async me() {
		return (await this.request('GET', '/api/sync/me')).json()
	}

	/** Arborescence complète : [{ path, kind, size, updatedAt }] */
	async tree() {
		return (await this.request('GET', '/api/sync/tree')).json()
	}

	async mkdir(p) {
		await this.request('MKCOL', `/dav/${encodePath(p)}`, { expect: [201, 405] })
	}

	async remove(p) {
		await this.request('DELETE', `/dav/${encodePath(p)}`, { expect: [204, 404] })
	}

	async move(from, to) {
		await this.request('MOVE', `/dav/${encodePath(from)}`, {
			headers: { Destination: `${this.server}/dav/${encodePath(to)}`, Overwrite: 'F' },
			expect: [201, 204],
		})
	}

	/** Télécharge dans un fichier temporaire puis le met en place (jamais de fichier à moitié écrit). */
	async download(p, dest, mtime) {
		const res = await this.request('GET', `/dav/${encodePath(p)}`)
		await fsp.mkdir(path.dirname(dest), { recursive: true })
		const tmp = path.join(path.dirname(dest), `.~sdrive-${process.pid}-${Date.now()}.part`)
		try {
			await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp))
			if (mtime) await fsp.utimes(tmp, new Date(), new Date(mtime))
			await fsp.rename(tmp, dest)
		} catch (e) {
			await fsp.rm(tmp, { force: true }).catch(() => {})
			throw e
		}
	}

	/** Envoi en flux (taille annoncée : le quota est vérifié avant l'écriture côté serveur). */
	upload(local, p) {
		return new Promise((resolve, reject) => {
			let size
			try { size = fs.statSync(local).size } catch (e) { return reject(e) }
			const url = new URL(`${this.server}/dav/${encodePath(p)}`)
			const lib = url.protocol === 'https:' ? https : http
			const req = lib.request(url, {
				method: 'PUT',
				headers: { Authorization: this.auth, 'User-Agent': this.ua, 'Content-Type': 'application/octet-stream', 'Content-Length': size },
				timeout: 600000,
			}, (res) => {
				let text = ''
				res.setEncoding('utf8')
				res.on('data', (c) => { text += c })
				res.on('end', () => {
					if ([200, 201, 204].includes(res.statusCode)) return resolve()
					if (res.statusCode === 507 || res.statusCode === 413) return reject(new RemoteError(text || 'Espace insuffisant dans S-Drive.', res.statusCode, 'quota'))
					if (res.statusCode === 401) return reject(new RemoteError('Identifiant ou mot de passe refusé par S-Drive.', 401, 'auth'))
					reject(new RemoteError(text || `Envoi refusé (HTTP ${res.statusCode}).`, res.statusCode))
				})
			})
			req.on('timeout', () => req.destroy(new RemoteError('Envoi interrompu (délai dépassé).', 0, 'network')))
			req.on('error', (e) => reject(e instanceof RemoteError ? e : new RemoteError(`Envoi interrompu (${e.code || e.message}).`, 0, 'network')))
			fs.createReadStream(local).on('error', (e) => req.destroy(e)).pipe(req)
		})
	}
}

module.exports = { Remote, RemoteError, normalizeServer }
