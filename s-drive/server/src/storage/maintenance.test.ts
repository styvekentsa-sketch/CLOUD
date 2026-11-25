import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL ??= 'postgres://test@localhost/test'
process.env.STORAGE_DIR ??= '/srv/storage'
const { diffStorage, GRACE_MS, TEMP_STALE_MS } = await import('./maintenance.js')
const { insideStorage, BLOBS_DIR, TMP_DIR } = await import('./layout.js')

const NOW = 1_800_000_000_000
const OLD = NOW - GRACE_MS - 1000
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const key = (n: number) => `cle${String(n).padStart(20, '0')}`

const disk = (owner: string, n: number, mtimeMs = OLD) => ({ owner, key: key(n), size: 100 * n, mtimeMs })
const row = (owner: string, n: number, createdMs = OLD) => ({ id: `id-${owner}-${n}`, owner, key: key(n), size: 100 * n, createdMs })

test('orphelins : fichier sur le disque sans entrée en base', () => {
	const r = diffStorage([disk(A, 1), disk(A, 2)], [row(A, 1)], [], NOW)
	assert.deepEqual(r.orphans.map((o) => o.key), [key(2)])
	assert.equal(r.missing.length, 0)
})

test('manquants : entrée en base sans fichier sur le disque', () => {
	const r = diffStorage([disk(A, 1)], [row(A, 1), row(B, 3)], [], NOW)
	assert.deepEqual(r.missing.map((m) => m.key), [key(3)])
})

test('même clé chez deux propriétaires différents : pas de confusion', () => {
	const r = diffStorage([disk(A, 1)], [row(B, 1)], [], NOW)
	assert.equal(r.orphans.length, 1)
	assert.equal(r.missing.length, 1)
})

test('envoi en cours : un fichier récent n’est jamais orphelin, une entrée récente jamais manquante', () => {
	const r = diffStorage([disk(A, 1, NOW - 60_000)], [row(B, 2, NOW - 60_000)], [], NOW)
	assert.equal(r.orphans.length, 0)
	assert.equal(r.missing.length, 0)
})

test('temporaires : seuls ceux de plus de 24 h sont abandonnés', () => {
	const r = diffStorage([], [], [
		{ name: 'envoi-recent', size: 10, mtimeMs: NOW - 3_600_000 },
		{ name: 'envoi-abandonne', size: 20, mtimeMs: NOW - TEMP_STALE_MS - 1 },
	], NOW)
	assert.deepEqual(r.staleTemp.map((t) => t.name), ['envoi-abandonne'])
})

test('garde-fou : stockage introuvable (la plupart des fichiers manquent) -> signalé', () => {
	const rows = Array.from({ length: 20 }, (_, i) => row(A, i + 1))
	const r = diffStorage([disk(A, 1)], rows, [], NOW)
	assert.equal(r.storageLooksMissing, true)
	const ok = diffStorage(rows.map((x) => disk(A, Number(x.key.slice(3)))).slice(0, 18), rows, [], NOW)
	assert.equal(ok.storageLooksMissing, false)
})

test('garde-fou : aucune suppression hors du dossier de stockage', () => {
	assert.equal(insideStorage(`${BLOBS_DIR}/${A}/${key(1)}`), true)
	assert.equal(insideStorage(`${TMP_DIR}/envoi`), true)
	assert.equal(insideStorage(`${BLOBS_DIR}/../../etc/passwd`), false)
	assert.equal(insideStorage('/etc/passwd'), false)
	assert.equal(insideStorage(BLOBS_DIR), false)
})
