import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

process.env.DATABASE_URL ??= 'postgres://test@127.0.0.1:1/test' // jamais joint par ces tests
const { API_KEY_RE, hashApiKey, newApiKey, newWebhookSecret, seal, sign, unseal, verifySignature } = await import('./crypto.js')
const { checkWebhookUrl, isPublicAddress, postJson } = await import('./net.js')
const { relativePath, RETRY_DELAYS } = await import('./webhooks.js')

test('clé d’API : format reconnu, unique, empreinte stable', () => {
	const k = newApiKey()
	assert.match(k, API_KEY_RE)
	assert.notEqual(k, newApiKey())
	assert.equal(hashApiKey(k), hashApiKey(k))
	assert.ok(!hashApiKey(k).includes(k))
})

test('secret : chiffré puis relu ; illisible avec une autre clé ou s’il est modifié', () => {
	const key = randomBytes(32)
	const s = newWebhookSecret()
	const sealed = seal(s, key)
	assert.ok(!sealed.includes(s))
	assert.equal(unseal(sealed, key), s)
	assert.throws(() => unseal(sealed, randomBytes(32)))
	assert.throws(() => unseal(sealed.slice(0, -6) + 'AAAAA=', key))
})

test('signature : corps modifié, mauvais secret, message trop ancien ou en-tête invalide refusés', () => {
	const body = '{"a":1}'
	const h = sign('secret', body, 1000)
	assert.equal(verifySignature('secret', body, h, 300, 1100), true)
	assert.equal(verifySignature('secret', '{"a":2}', h, 300, 1100), false)
	assert.equal(verifySignature('autre', body, h, 300, 1100), false)
	assert.equal(verifySignature('secret', body, h, 300, 1400), false)
	assert.equal(verifySignature('secret', body, 'v1=abc', 300, 1100), false)
})

test('webhook : adresses privées, locales ou non chiffrées refusées', () => {
	for (const ip of ['127.0.0.1', '10.1.2.3', '172.18.0.2', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '2002:7f00:1::', '64:ff9b::7f00:1']) {
		assert.equal(isPublicAddress(ip), false, ip)
	}
	for (const ip of ['8.8.8.8', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip)
	for (const u of ['http://exemple.com/x', 'https://localhost/x', 'https://127.0.0.1/', 'https://2130706433/', 'https://[::1]/', 'https://[::ffff:10.0.0.1]/', 'https://db/', 'https://a:b@exemple.com/', 'ftp://exemple.com', 'n/importe']) {
		assert.ok('error' in checkWebhookUrl(u), u)
	}
	assert.deepEqual(checkWebhookUrl('https://exemple.com/api#x'), { url: 'https://exemple.com/api' })
})

test('webhook : un nom de domaine qui pointe vers une adresse locale est refusé à la connexion', async () => {
	// « localtest.me » et assimilés : on simule avec un nom local accepté par la forme mais résolu en 127.0.0.1
	await assert.rejects(postJson('https://127-0-0-1.sslip.io/', '{}', {}, 4000))
})

test('chemin relatif au dossier de l’intégration', () => {
	const p = [{ id: 'a', name: 'GTC' }, { id: 'b', name: 'Reçus' }, { id: 'c', name: 'x.pdf' }]
	assert.equal(relativePath('a', p), 'Reçus/x.pdf')
	assert.equal(relativePath('z', p), null)
	assert.equal(relativePath(null, p), null)
})

test('réessais de plus en plus espacés', () => {
	assert.deepEqual([...RETRY_DELAYS].sort((x, y) => x - y), RETRY_DELAYS)
})
