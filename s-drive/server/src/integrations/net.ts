import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'

// =============================================================================
//  Appel sortant d'un webhook, protégé contre les détournements (SSRF) :
//   - https obligatoire, pas d'identifiants dans l'adresse ;
//   - les adresses privées, locales ou réservées sont refusées AU MOMENT de la connexion
//     (c'est l'adresse réellement jointe qui est contrôlée : un nom de domaine qui
//     changerait d'adresse entre-temps ne contourne pas le contrôle) ;
//   - aucune redirection suivie, délai et taille de réponse limités.
//  INTEGRATIONS_ALLOW_LOCAL=1 (développement uniquement) autorise http et localhost.
// =============================================================================

const allowLocal = () => process.env.INTEGRATIONS_ALLOW_LOCAL === '1'

const blocked = new BlockList()
for (const [net, bits] of [
	['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
	['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
	['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, bits, 'ipv4')
// IPv6 : seul l'espace public 2000::/3 est admis, moins les plages réservées ou qui
// encapsulent de l'IPv4 (Teredo, documentation, 6to4)
const publicV6 = new BlockList()
publicV6.addSubnet('2000::', 3, 'ipv6')
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16]] as const) blocked.addSubnet(net, bits, 'ipv6')

export function isPublicAddress(ip: string): boolean {
	const v = isIP(ip)
	if (v === 4) return !blocked.check(ip, 'ipv4')
	if (v === 6) return publicV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6')
	return false
}

/** Adresse de webhook normalisée, ou message d'erreur. */
export function checkWebhookUrl(raw: string): { url: string } | { error: string } {
	let u: URL
	try { u = new URL(raw) } catch { return { error: 'Adresse de webhook invalide.' } }
	if (u.protocol !== 'https:' && !(allowLocal() && u.protocol === 'http:')) return { error: 'L’adresse de webhook doit commencer par https://.' }
	if (u.username || u.password) return { error: 'L’adresse de webhook ne doit pas contenir d’identifiants.' }
	if (!allowLocal()) {
		const host = u.hostname.replace(/^\[|\]$/g, '')
		const privateName = /(^|\.)(localhost|local|internal|lan)$/i.test(host) || (!isIP(host) && !host.includes('.'))
		if (privateName || (isIP(host) && !isPublicAddress(host))) return { error: 'Adresse de webhook privée ou locale : refusée.' }
	}
	u.hash = ''
	return { url: u.toString() }
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void

/** Résolution DNS qui refuse toute adresse non publique. */
function guardedLookup(hostname: string, options: LookupOptions, cb: LookupCallback): void {
	dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
		if (err) return cb(err, '', 0)
		const ok = allowLocal() ? addresses : addresses.filter((a) => isPublicAddress(a.address))
		if (!ok.length) return cb(Object.assign(new Error('adresse privée ou locale refusée'), { code: 'EBLOCKED' }), '', 0)
		if (options.all) return cb(null, ok)
		cb(null, ok[0].address, ok[0].family)
	})
}

export type PostResult = { status: number }

export function postJson(url: string, body: string, headers: Record<string, string>, timeoutMs = 10_000): Promise<PostResult> {
	const checked = checkWebhookUrl(url) // (une adresse IP littérale ne passe pas par la résolution DNS)
	if ('error' in checked) return Promise.reject(new Error(checked.error))
	const u = new URL(checked.url)
	const request = u.protocol === 'https:' ? httpsRequest : httpRequest
	return new Promise((resolve, reject) => {
		const req = request(u, {
			method: 'POST',
			lookup: guardedLookup as never,
			agent: false,
			headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) },
		})
		// Délai TOTAL (et non d'inactivité) : un destinataire lent ne bloque pas la file
		const timer = setTimeout(() => req.destroy(new Error('délai dépassé')), timeoutMs)
		const done = () => clearTimeout(timer)
		req.on('error', (e) => { done(); reject(e) })
		req.on('response', (res) => {
			let size = 0
			res.on('data', (c: Buffer) => { size += c.length; if (size > 64 * 1024) res.destroy() })
			// « close » arrive toujours, même si la réponse est coupée
			res.on('close', () => { done(); resolve({ status: res.statusCode ?? 0 }) })
			res.on('error', () => { /* statut déjà reçu : il suffit */ })
		})
		req.end(body)
	})
}
