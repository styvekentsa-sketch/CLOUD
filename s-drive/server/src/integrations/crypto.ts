import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../storage/layout.js'

// =============================================================================
//  Secrets des intégrations (applications reliées à S-Drive par API / webhooks).
//   - clé d'API « sdk_… » : présentée par l'application à chaque appel ; seule son
//     empreinte SHA-256 est conservée (aléatoire sur 256 bits : hachage rapide suffisant) ;
//   - secret des webhooks « whsec_… » : S-Drive doit pouvoir signer, donc le relire.
//     Il est chiffré (AES-256-GCM) ; la clé de chiffrement est un fichier hors base :
//     une copie de la base seule ne permet pas de forger un webhook.
// =============================================================================

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

export const newApiKey = () => `sdk_${randomBytes(32).toString('base64url')}`
export const newWebhookSecret = () => `whsec_${randomBytes(32).toString('base64url')}`
export const hashApiKey = (key: string) => sha256(`sdrive-api:${key}`)
export const API_KEY_RE = /^sdk_[A-Za-z0-9_-]{43}$/
/** Début de la clé, pour la reconnaître dans la console (ne permet pas de s'en servir). */
export const keyHint = (key: string) => key.slice(0, 10)

// --- Chiffrement des secrets au repos --------------------------------------------------
const KEY_FILE = join(ROOT, '.keys', 'integrations.key')
let master: Buffer | null = null

function readKey(): Buffer {
	const k = Buffer.from(readFileSync(KEY_FILE, 'utf8').trim(), 'base64')
	if (k.length !== 32) throw new Error(`Clé des intégrations illisible : ${KEY_FILE}`)
	return k
}

function masterKey(): Buffer {
	if (master) return master
	if (!existsSync(KEY_FILE)) {
		mkdirSync(join(ROOT, '.keys'), { recursive: true, mode: 0o700 })
		// « wx » : si deux processus démarrent ensemble, un seul crée le fichier
		try {
			writeFileSync(KEY_FILE, randomBytes(32).toString('base64'), { flag: 'wx', mode: 0o600 })
			chmodSync(KEY_FILE, 0o600)
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
		}
	}
	return (master = readKey())
}

export function seal(plain: string, key = masterKey()): string {
	const iv = randomBytes(12)
	const c = createCipheriv('aes-256-gcm', key, iv)
	const body = Buffer.concat([c.update(plain, 'utf8'), c.final()])
	return `v1:${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')}`
}

export function unseal(stored: string, key = masterKey()): string {
	if (!stored.startsWith('v1:')) throw new Error('Secret illisible.')
	const raw = Buffer.from(stored.slice(3), 'base64')
	const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
	d.setAuthTag(raw.subarray(12, 28))
	return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')
}

// --- Signature des webhooks ---------------------------------------------------------------
/** En-tête « X-SDrive-Signature: t=<secondes>,v1=<hmac-sha256 hex de "t.corps"> ». */
export function sign(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
	return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`
}

/** Vérification (tests, et modèle pour toute application écrite en Node.js). */
export function verifySignature(secret: string, body: string, header: string, toleranceSec = 300, now = Math.floor(Date.now() / 1000)): boolean {
	const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header)
	if (!m || Math.abs(now - Number(m[1])) > toleranceSec) return false
	const expected = createHmac('sha256', secret).update(`${m[1]}.${body}`).digest()
	return timingSafeEqual(expected, Buffer.from(m[2], 'hex'))
}

/** Signature HMAC avec la clé locale (jetons d'accès temporaires : liens protégés par mot de passe). */
export function mac(data: string): string {
	return createHmac('sha256', masterKey()).update(data).digest('base64url')
}
