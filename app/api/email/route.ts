import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/lib/auth'
import dbConnect from '@/lib/mongodb'
import WishBloom from '@/models/WishBloom'
import { brevoEmailService } from '@/lib/email/brevo'
import { SendEmailSchema } from '@/schemas/wishbloom.schema'
import { checkRateLimit, rateLimiters, withRateLimit } from '@/lib/rate-limit'
import { moderateText } from '@/lib/moderation'
import { AUTH_NO_CACHE_HEADERS, jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import {
  buildAuthFailureResponse,
  buildVerifiedOwnerFilter,
  resolveSessionOwnershipState,
  verifyExpectedAccountContext,
} from '@/lib/ownership'
import {
  extractTrustedWishBloomSlug,
  inspectEmailShareToken,
} from '@/lib/email-capability'
import { consumeEmailQuotas } from '@/lib/email-quota'
import { computeKeyedEmailIdentifier } from '@/lib/email-privacy'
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

        if (authState.status !== 'authenticated' && authState.status !== 'anonymous') {
          return buildAuthFailureResponse(authState)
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

        let capabilityId: string | undefined
        let creatorScope: string

        if (shareToken) {
          const inspection = inspectEmailShareToken({
            token: shareToken,
            uniqueUrl: target.slug,
            authState,
          })

          if (!inspection.valid) {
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

          capabilityId = inspection.payload.jti
          creatorScope =
            inspection.payload.scope === 'anonymous'
              ? `anon:${target.slug}`
              : inspection.payload.scope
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

          creatorScope = authState.owner.ownerKey
        }

        // Fail-closed burst limits keyed beyond IP using domain-separated HMAC-SHA256
        // digests so raw publication slugs, creator IDs, and capability IDs never enter Redis.
        let pubDigest: string
        let creatorDigest: string
        let capDigest: string | undefined
        try {
          pubDigest = computeKeyedEmailIdentifier({
            store: 'redis-ratelimit',
            namespace: 'pub',
            value: target.slug,
          })
          creatorDigest = computeKeyedEmailIdentifier({
            store: 'redis-ratelimit',
            namespace: 'creator',
            value: creatorScope,
          })
          capDigest = capabilityId
            ? computeKeyedEmailIdentifier({
                store: 'redis-ratelimit',
                namespace: 'cap',
                value: capabilityId,
              })
            : undefined
        } catch (keyError) {
          logger.error(
            'Email identifier hashing key unavailable (failing closed)',
            keyError instanceof Error ? keyError.message : 'Unknown error'
          )
          return jsonNoStore(
            {
              success: false,
              code: 'RATE_LIMITER_UNAVAILABLE',
              error: 'Email rate limiting is temporarily unavailable. Please try again shortly.',
            },
            { status: 503, varyAuth: true }
          )
        }

        const scopedChecks: Array<{
          limiter: (typeof rateLimiters)[keyof typeof rateLimiters]
          identifier: string
          error: string
        }> = [
          {
            limiter: rateLimiters.emailPerPublication,
            identifier: `email:pub:${pubDigest}`,
            error: 'Too many email invites sent for this WishBloom recently. Please try again later.',
          },
          {
            limiter: rateLimiters.emailPerCreator,
            identifier: `email:creator:${creatorDigest}`,
            error: 'Too many email invites sent from this account recently. Please try again later.',
          },
        ]

        if (capDigest) {
          scopedChecks.push({
            limiter: rateLimiters.emailPerCapability,
            identifier: `email:cap:${capDigest}`,
            error: 'Too many email retries for this sharing token. Please try again later.',
          })
        }

        for (const check of scopedChecks) {
          if (!check.limiter) {
            return jsonNoStore(
              {
                success: false,
                code: 'RATE_LIMITER_UNAVAILABLE',
                error: 'Email rate limiting is temporarily unavailable. Please try again shortly.',
              },
              { status: 503, varyAuth: true }
            )
          }
          const burst = await checkRateLimit(request, check.limiter, {
            failClosed: true,
            identifier: check.identifier,
          })
          if (burst.unavailable) {
            return jsonNoStore(
              {
                success: false,
                code: 'RATE_LIMITER_UNAVAILABLE',
                error: 'Email rate limiting is temporarily unavailable. Please try again shortly.',
              },
              { status: 503, varyAuth: true }
            )
          }
          if (!burst.success) {
            const retryAfter = Math.max(1, Math.ceil((burst.reset - Date.now()) / 1000))
            return new Response(
              JSON.stringify({
                success: false,
                error: check.error,
              }),
              {
                status: 429,
                headers: {
                  ...AUTH_NO_CACHE_HEADERS,
                  'Content-Type': 'application/json',
                  'Retry-After': String(retryAfter),
                },
              }
            )
          }
        }

        // Durable MongoDB-backed quotas + global budget guard (fail-closed)
        const quota = await consumeEmailQuotas({
          uniqueUrl: target.slug,
          creatorScope,
          capabilityId,
        })

        if (!quota.allowed) {
          return new Response(
            JSON.stringify({
              success: false,
              code: quota.code,
              error: quota.error,
            }),
            {
              status: quota.status,
              headers: {
                ...AUTH_NO_CACHE_HEADERS,
                'Content-Type': 'application/json',
                'Retry-After': String(quota.retryAfterSeconds),
              },
            }
          )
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
    rateLimiters.email,
    {
      failClosed: true,
      unavailableMessage: 'Email rate limiting is temporarily unavailable. Please try again shortly.',
    }
  )
}
