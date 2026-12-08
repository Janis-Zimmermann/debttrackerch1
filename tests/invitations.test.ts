import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createAuthRedirectUrl,
  createInvitationToken,
  hashInvitationToken,
  isInvitationToken,
  resolvePublicAppOrigin,
} from '../src/lib/invitations.ts'

test('auth redirects use the current origin and carry pending invitation tokens', () => {
  const token = 'a'.repeat(64)
  assert.equal(createAuthRedirectUrl('http://localhost:5173', token), `http://localhost:5173/?invite=${token}`)
  assert.equal(createAuthRedirectUrl('https://debttracker.pages.dev', null), 'https://debttracker.pages.dev/')
})

test('invitation links use the configured public origin and never fall back to localhost', () => {
  assert.equal(resolvePublicAppOrigin('http://localhost:5173'), null)
  assert.equal(resolvePublicAppOrigin('https://192.168.1.12'), null)
  assert.equal(resolvePublicAppOrigin('https://[fd00::1]'), null)
  assert.equal(resolvePublicAppOrigin('http://debttracker.pages.dev'), null)
  assert.equal(resolvePublicAppOrigin('http://localhost:5173', 'https://debttracker.pages.dev'), 'https://debttracker.pages.dev')
  assert.equal(resolvePublicAppOrigin('https://debttracker.pages.dev'), 'https://debttracker.pages.dev')
})

test('invitation tokens are secure random 256-bit hex strings and hash consistently', async () => {
  const token = createInvitationToken()
  assert.equal(isInvitationToken(token), true)
  assert.equal(token.length, 64)
  const hash = await hashInvitationToken(token)
  assert.match(hash, /^[a-f0-9]{64}$/)
  assert.equal(await hashInvitationToken(token), hash)
  assert.equal(isInvitationToken('not-a-token'), false)
  await assert.rejects(() => hashInvitationToken('not-a-token'))
})
