import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createAuthRedirectUrl,
  createInvitationToken,
  formatInvitationError,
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

test('invitation errors explain migration, expiry, reuse, invalid links, and database failures', () => {
  assert.match(formatInvitationError({ code: 'PGRST202', message: 'function missing' }), /20261212000000_link_based_friend_invitations\.sql/)
  assert.match(formatInvitationError({ code: '42703', message: 'column declined_at does not exist' }), /Supabase-Einladungsdatenbank ist nicht aktuell/)
  assert.match(formatInvitationError({ message: 'Invitation expired' }), /abgelaufen/)
  assert.match(formatInvitationError({ message: 'Invitation link was already used' }), /bereits verwendet/)
  assert.match(formatInvitationError({ message: 'Invitation link is invalid' }), /ungültig/)
  assert.match(formatInvitationError({ message: 'JWT expired' }), /erneut an/)
  assert.match(formatInvitationError({ code: 'XX000', message: 'connection failed' }), /Datenbankfehler/)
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
