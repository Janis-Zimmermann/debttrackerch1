const invitationTokenPattern = /^[a-f0-9]{64}$/

export const pendingInvitationStorageKey = 'debttracker-pending-invitation'
export const invitationFlowMigration = '20261212000000_link_based_friend_invitations.sql'

export function formatInvitationError(error: { code?: string | null; message: string }): string {
  const message = error.message.toLowerCase()
  if (error.code === 'PGRST202' || error.code === '42703' || error.code === '42883'
      || message.includes('schema cache')) {
    return `Die Supabase-Einladungsdatenbank ist nicht aktuell. Führe ${invitationFlowMigration} im SQL Editor aus.`
  }
  if (error.code === 'PGRST301' || message.includes('authentication') || message.includes('not authenticated')
      || message.includes('invalid jwt') || message.includes('jwt expired')) {
    return 'Bitte melde dich erneut an, um diese Einladung zu prüfen.'
  }
  if (message.includes('expired')) return 'Diese Einladung ist abgelaufen. Bitte lass dir einen neuen Link senden.'
  if (message.includes('already used') || message.includes('already accepted')
      || message.includes('no longer pending') || message.includes('no longer active')) {
    return 'Dieser Einladungslink wurde bereits verwendet oder widerrufen.'
  }
  if (message.includes('invalid') || message.includes('belongs to another account')) {
    return 'Der Einladungslink ist ungültig oder gehört zu einem anderen Konto.'
  }
  return `Datenbankfehler bei der Einladung: ${error.message}`
}

export function isInvitationToken(value: string | null | undefined): value is string {
  return typeof value === 'string' && invitationTokenPattern.test(value)
}

export function createInvitationToken(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function hashInvitationToken(token: string): Promise<string> {
  if (!isInvitationToken(token)) throw new Error('Invalid invitation token.')
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function createAuthRedirectUrl(origin: string, invitationToken?: string | null): string {
  const url = new URL('/', origin)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported authentication redirect URL.')
  if (invitationToken) {
    if (!isInvitationToken(invitationToken)) throw new Error('Invalid invitation token.')
    url.searchParams.set('invite', invitationToken)
  }
  return url.toString()
}

export function resolvePublicAppOrigin(currentOrigin: string, configuredOrigin?: string): string | null {
  const source = configuredOrigin?.trim() || currentOrigin
  let url: URL
  try {
    url = new URL(source)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || isLocalHostname(url.hostname)) return null
  return url.origin
}

function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
      || host.endsWith('.internal') || host.endsWith('.test') || host.endsWith('.example')
      || host.endsWith('.invalid')) return true
  if (host.includes(':') && (
    host === '::1' || host.startsWith('fc') || host.startsWith('fd')
      || /^fe[89ab]/.test(host) || host.startsWith('::ffff:')
  )) return true
  const octets = host.split('.').map(Number)
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false
  }
  return octets[0] === 0 || octets[0] === 10 || octets[0] === 127
    || (octets[0] === 169 && octets[1] === 254)
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 192 && octets[1] === 168)
}
