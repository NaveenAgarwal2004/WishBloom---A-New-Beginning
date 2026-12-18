import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/lib/auth'
import dbConnect from '@/lib/mongodb'
import WishBloom from '@/models/WishBloom'
import { brevoEmailService } from '@/lib/email/brevo'
import { SendEmailSchema } from '@/schemas/wishbloom.schema'
import { withRateLimit, rateLimiters } from '@/lib/rate-limit'
import { moderateText } from '@/lib/moderation'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import {
  buildVerifiedOwnerFilter,
  resolveSessionOwnershipState,
  verifyExpectedAccountContext,
} from '@/lib/ownership'
import {
  extractTrustedWishBloomSlug,
  verifyEmailShareToken,
} from '@/lib/email-capability'
import { logger } from '@/lib/logger'

export async function POST(request: Request) {
  const originCheck = verifySameOrigin(request)
  if (!originCheck.ok) {
    return jsonNoStore({ success: false, error: 'Forbidden' }, { status: 403 })
  }

  return withRateLimit(
    request,
    async () => {
      try {
        let rawBody: unknown
        try {
          rawBody = await request.json()
        } catch {
          return jsonNoStore(
            { success: false, error: 'Invalid JSON request body' },
            { status: 400, varyAuth: true }
          )
        }

        const validation = SendEmailSchema.safeParse(rawBody)
        if (!validation.success) {
          return jsonNoStore(
            {
              success: false,
              error: 'Validation failed',
              details: validation.error.flatten().fieldErrors,
            },
            { status: 422, varyAuth: true }
          )
        }

        const session = await getServerSession(authOptions)
        const authState = resolveSessionOwnershipState(session)

        if (authState.status === 'ambiguous') {
          return jsonNoStore(
            {
              success: false,
              code: 'SESSION_RENEWAL_REQUIRED',
              error: 'Session verification required',
              message: authState.reason,
            },
            { status: 401, varyAuth: true }
          )
        }

        const contextCheck = verifyExpectedAccountContext(request, authState)
        if (!contextCheck.ok) {
          return contextCheck.response
        }

        const {
          recipientEmail,
          recipientName,
          wishbloomUrl,
          senderName,
          customMessage,
          shareToken,
        } = validation.data

        const target = extractTrustedWishBloomSlug(wishbloomUrl, request)
        if (!target) {
          return jsonNoStore(
            {
              success: false,
              error: 'Invalid or untrusted WishBloom URL',
            },
            { status: 400, varyAuth: true }
          )
        }

        const moderationChecks = [
          moderateText(recipientName),
          moderateText(senderName),
          ...(customMessage ? [moderateText(customMessage)] : []),
        ]
        if (moderationChecks.some((m) => !m.safe)) {
          return jsonNoStore(
            {
              success: false,
              error: 'Content moderation failed',
              message: 'Please review names and personal note before sending.',
            },
            { status: 400, varyAuth: true }
          )
        }

        await dbConnect()

        if (shareToken) {
          const validToken = verifyEmailShareToken({
            token: shareToken,
            uniqueUrl: target.slug,
            authState,
          })

          if (!validToken) {
            return jsonNoStore(
              {
                success: false,
                error: 'Invalid or expired sharing capability token',
              },
              { status: 403, varyAuth: true }
            )
          }

          const activeExists = await WishBloom.exists({
            uniqueUrl: target.slug,
            isArchived: { $ne: true },
          })

          if (!activeExists) {
            return jsonNoStore(
              { success: false, error: 'WishBloom not found' },
              { status: 404, varyAuth: true }
            )
          }
        } else {
          if (authState.status !== 'authenticated') {
            return jsonNoStore(
              {
                success: false,
                error: 'Creator authorization or publication share token required',
              },
              { status: 401, varyAuth: true }
            )
          }

          const ownedActiveExists = await WishBloom.exists({
            uniqueUrl: target.slug,
            isArchived: { $ne: true },
            ...buildVerifiedOwnerFilter(authState.owner),
          })

          if (!ownedActiveExists) {
            return jsonNoStore(
              { success: false, error: 'WishBloom not found' },
              { status: 404, varyAuth: true }
            )
          }
        }

        const result = await brevoEmailService.sendWishBloomNotification({
          recipientEmail,
          recipientName,
          wishbloomUrl: target.canonicalUrl,
          senderName,
          customMessage,
        })

        return jsonNoStore(
          {
            success: true,
            messageId: result.messageId,
          },
          { status: 200, varyAuth: true }
        )
      } catch (error) {
        logger.error('Error sending email', error)

        const message =
          error instanceof Error && process.env.NODE_ENV === 'development'
            ? error.message
            : 'Failed to send email'

        return jsonNoStore(
          { success: false, error: message },
          { status: 500, varyAuth: true }
        )
      }
    },
    rateLimiters.email
  )
}
