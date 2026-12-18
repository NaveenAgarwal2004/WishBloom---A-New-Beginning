import { getServerSession } from 'next-auth/next'
import type { Session } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { isTrustedAdminSession } from '@/lib/admin-identity'
import { resolveSessionOwnershipState, type VerifiedOwner } from '@/lib/ownership'

export { isTrustedAdminSession, parseTrustedAdminOwnerKeys } from '@/lib/admin-identity'

export type AdminAuthResult =
  | { authorized: true; status: 200; session: Session; owner: VerifiedOwner }
  | { authorized: false; status: 401 | 403 | 503; session: null }

/**
 * Authorize the current request as a verified site/blog administrator.
 * Fail-closed across unauthenticated, revoked, datastore-unavailable,
 * provider-ambiguous, credentials-only, and non-allowlisted sessions.
 */
export async function authorizeBlogAdmin(): Promise<AdminAuthResult> {
  const session = await getServerSession(authOptions)
  const authState = resolveSessionOwnershipState(session)

  if (authState.status === 'unavailable') {
    return { authorized: false, status: 503, session: null }
  }

  if (authState.status !== 'authenticated') {
    return { authorized: false, status: 401, session: null }
  }

  if (!isTrustedAdminSession(session)) {
    return { authorized: false, status: 403, session: null }
  }

  return {
    authorized: true,
    status: 200,
    session: session!,
    owner: authState.owner,
  }
}

/**
 * Backward-compatible helper returning the verified admin session or null.
 */
export async function requireBlogAdmin(): Promise<Session | null> {
  const result = await authorizeBlogAdmin()
  return result.authorized ? result.session : null
}
