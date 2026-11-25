import { test } from 'node:test'
import assert from 'node:assert/strict'

// Le module lit la configuration au chargement : valeurs minimales pour les tests
process.env.DATABASE_URL ??= 'postgres://test@localhost/test'
const { fits, formatBytes, QuotaExceededError } = await import('./quota.js')

const GB = 1024 ** 3

test('quota : un fichier qui tient est accepté', () => {
	assert.equal(fits(1 * GB, 5 * GB, 2 * GB), true)
})

test('quota : remplir exactement le quota est accepté', () => {
	assert.equal(fits(3 * GB, 5 * GB, 2 * GB), true)
})

test('quota : un octet de trop est refusé', () => {
	assert.equal(fits(3 * GB, 5 * GB, 2 * GB + 1), false)
})

test('quota : déjà au-dessus du quota (quota réduit) -> tout est refusé', () => {
	assert.equal(fits(6 * GB, 5 * GB, 1), false)
	assert.equal(fits(6 * GB, 5 * GB, 0), false)
})

test('quota : illimité accepte tout', () => {
	assert.equal(fits(900 * GB, null, 500 * GB), true)
})

test('quota : taille négative ou invalide refusée', () => {
	assert.equal(fits(0, 5 * GB, -1), false)
	assert.equal(fits(0, null, Number.NaN), false)
})

test('quota : message d’erreur lisible, code HTTP 413', () => {
	const e = new QuotaExceededError(4.5 * GB, 5 * GB, 1 * GB)
	assert.equal(e.statusCode, 413)
	assert.match(e.message, /512 Mo restants/)
})

test('formatage des tailles', () => {
	assert.equal(formatBytes(0), '0 o')
	assert.equal(formatBytes(5 * GB), '5 Go')
	assert.equal(formatBytes(1.25 * GB), '1,3 Go')
})
