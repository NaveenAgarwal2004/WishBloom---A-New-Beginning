import crypto from 'node:crypto'
import type { Session } from 'next-auth'
import { resolveSessionOwnershipState } from './ownership'

const TRUSTED_GOOGLE_ADMIN_KEY_REGEX = /^google:[A-Za-z0-9._-]{3,128}$/

/**
 * Parse comma-separated server-configured admin owner keys (`google:<verifiedId>`).
 * Fails closed when unset, blank, malformed, or credentials-namespaced.
 */
export function parseTrustedAdminOwnerKeys(
  rawConfiguredKeys: string | undefined = process.env.ADMIN_OWNER_KEYS
): Set<string> {
  const trusted = new Set<string>()
  if (!rawConfiguredKeys || typeof rawConfiguredKeys !== 'string') {
    return trusted
  }

  for (const part of rawConfiguredKeys.split(',')) {
    const candidate = part.trim()
    if (TRUSTED_GOOGLE_ADMIN_KEY_REGEX.test(candidate)) {
      trusted.add(candidate)
    }
  }

  return trusted
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) {
    return false
  }
  return crypto.timingSafeEqual(bufA, bufB)
}

/**
 * Fail-closed administrative authorization check:
 * - Requires verified Google OAuth provider namespace (`owner.provider === 'google'`)
 * - Rejects credentials accounts (even with matching email), provider-less sessions, and unset config
 * - Uses constant-time comparison against configured server-side owner keys
 */
export function isTrustedAdminSession(
  session: Session | null | undefined,
  rawConfiguredKeys: string | undefined = process.env.ADMIN_OWNER_KEYS
): boolean {
  const authState = resolveSessionOwnershipState(session)
  if (authState.status !== 'authenticated') {
    return false
  }

  if (authState.owner.provider !== 'google') {
    return false
  }

  const trustedKeys = parseTrustedAdminOwnerKeys(rawConfiguredKeys)
  if (trustedKeys.size === 0) {
    return false
  }

  let matched = false
  for (const trustedKey of trustedKeys) {
    if (timingSafeEquals(trustedKey, authState.owner.ownerKey)) {
      matched = true
    }
  }
  return matched
}
