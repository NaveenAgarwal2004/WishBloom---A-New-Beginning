import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/lib/auth'
import { withRateLimit, rateLimiters } from '@/lib/rate-limit'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import { resolveSessionOwnershipState } from '@/lib/ownership'
import { logger } from '@/lib/logger'

const SUPPORT_DELETION_EMAIL = 'agarwalnaveen9001@gmail.com'

/**
 * DELETE /api/user/delete
 *
 * WB-001 Temporary Safeguard:
 * Self-serve destructive account deletion is temporarily gated server-side pending WB-002.
 * Reason: NextAuth OAuth adapter records and credentials records may span separate
 * databases (e.g., `test.accounts` / `test.users` vs `wishbloom.users`), historical
 * WishBlooms lack server-verified ownership, and Cloudinary asset / active-session
 * revocation require cross-service coordination.
 *
 * Never performs partial deletions or returns misleading success responses.
 */
export async function DELETE(request: Request) {
  const originCheck = verifySameOrigin(request)
  if (!originCheck.ok) {
    return jsonNoStore({ success: false, error: 'Forbidden' }, { status: 403 })
  }

  return withRateLimit(
    request,
    async () => {
      const session = await getServerSession(authOptions)
      const authState = resolveSessionOwnershipState(session)

      if (authState.status !== 'authenticated') {
        return jsonNoStore(
          {
            success: false,
            ...(authState.status === 'ambiguous' ? { code: 'SESSION_RENEWAL_REQUIRED' } : {}),
            error: 'Authentication required',
          },
          { status: 401, varyAuth: true }
        )
      }

      const owner = authState.owner

      logger.info('Self-serve account deletion request hit WB-001 safety gate', {
        provider: owner.provider || 'session',
      })

      return jsonNoStore(
        {
          success: false,
          code: 'ACCOUNT_DELETION_TEMPORARILY_GATED',
          error: 'Automated self-serve account deletion is temporarily unavailable.',
          message:
            'Self-serve account deletion is temporarily paused while we complete cross-database and media cleanup safeguards. No data was modified. To request manual account and data deletion right away, please email support.',
          supportEmail: SUPPORT_DELETION_EMAIL,
        },
        { status: 503, varyAuth: true }
      )
    },
    rateLimiters.authenticated
  )
}
