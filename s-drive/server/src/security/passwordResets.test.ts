import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL ??= 'postgres://test@localhost/test'
const { effectiveStatus, TOKEN_RE } = await import('./passwordResets.js')

const now = new Date('2026-12-23T12:00:00Z')
const later = new Date('2026-12-24T12:00:00Z')
const earlier = new Date('2026-12-22T12:00:00Z')

test('mot de passe oublié : une demande ouverte expire après son délai', () => {
	assert.equal(effectiveStatus('pending', later, now), 'pending')
	assert.equal(effectiveStatus('approved', later, now), 'approved')
	assert.equal(effectiveStatus('pending', earlier, now), 'expired')
	assert.equal(effectiveStatus('approved', earlier, now), 'expired')
	// Une demande close garde son état, même après le délai
	assert.equal(effectiveStatus('used', earlier, now), 'used')
	assert.equal(effectiveStatus('rejected', earlier, now), 'rejected')
})

test('mot de passe oublié : format des secrets', () => {
	assert.ok(TOKEN_RE.test('a'.repeat(43)))
	assert.ok(!TOKEN_RE.test('a'.repeat(42)))
	assert.ok(!TOKEN_RE.test(`${'a'.repeat(42)}/`))
})
