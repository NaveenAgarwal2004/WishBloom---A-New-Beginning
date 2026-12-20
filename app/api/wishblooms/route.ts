import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/lib/auth'
import dbConnect from '@/lib/mongodb'
import WishBloom from '@/models/WishBloom'
import { CreateWishBloomSchema } from '@/schemas/wishbloom.schema'
import type { CreateWishBloomInput } from '@/schemas/wishbloom.schema'
import { withRateLimit, rateLimiters } from '@/lib/rate-limit'
import { moderateWishBloomContent } from '@/lib/moderation'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import {
  buildAuthFailureResponse,
  buildVerifiedOwnerFilter,
  resolveSessionOwnershipState,
  verifyExpectedAccountContext,
} from '@/lib/ownership'
import { publishWishBloomIdempotently } from '@/lib/publication-service'
import { logger } from '@/lib/logger'

const DEFAULT_PAGE_LIMIT = 20
const MAX_PAGE_LIMIT = 20

// POST - Create new WishBloom (supports both authenticated & anonymous creators)
export async function POST(request: Request) {
  const originCheck = verifySameOrigin(request)
  if (!originCheck.ok) {
    return jsonNoStore({ success: false, error: 'Forbidden' }, { status: 403 })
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

  const owner = authState.status === 'authenticated' ? authState.owner : null

  const rateLimiter = owner
    ? rateLimiters.wishbloomCreationAuthenticated
    : rateLimiters.wishbloomCreationAnonymous

  return withRateLimit(
    request,
    async () => {
      try {
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return jsonNoStore({ success: false, error: 'Invalid JSON request body' }, { status: 400 })
        }

        const validation = CreateWishBloomSchema.safeParse(body)

        if (!validation.success) {
          return jsonNoStore(
            {
              success: false,
              error: 'Validation failed',
              details: validation.error.flatten().fieldErrors,
            },
            { status: 422 }
          )
        }

        const data: CreateWishBloomInput = validation.data

        const moderationResult = moderateWishBloomContent({
          recipientName: data.recipientName,
          introMessage: data.introMessage,
          memories: data.memories,
          messages: data.messages,
          celebrationWishPhrases: data.celebrationWishPhrases,
        })

        if (!moderationResult.approved) {
          logger.warn('Content moderation flagged WishBloom creation', {
            issueCount: moderationResult.issues.length,
          })

          return jsonNoStore(
            {
              success: false,
              error: 'Content moderation failed',
              message:
                'Your content contains inappropriate material. Please review and update before submitting.',
              details: moderationResult.issues.map((issue) => ({
                field: issue.field,
                message: issue.reason,
              })),
            },
            { status: 400 }
          )
        }

        await dbConnect()

        if (!data.creationId) {
          return jsonNoStore(
            {
              success: false,
              code: 'INVALID_CREATION_ID',
              error:
                'A valid publication identifier is required before publishing. Your draft remains saved — please refresh the page and try again.',
            },
            { status: 400, varyAuth: true }
          )
        }

        const result = await publishWishBloomIdempotently({
          data,
          owner,
          createdVia: 'direct',
          creationId: data.creationId,
          creationCapability: data.creationCapability,
        })

        if (!result.ok) {
          return jsonNoStore(
            {
              success: false,
              code: result.code,
              error: result.error,
            },
            { status: result.status, varyAuth: true }
          )
        }

        return jsonNoStore(
          {
            success: true,
            replayed: result.replayed,
            wishbloom: result.wishbloom,
          },
          { status: result.status, varyAuth: true }
        )
      } catch (error) {
        logger.error('Error creating WishBloom', error)

        const message = error instanceof Error ? error.message : 'Failed to create WishBloom'

        return jsonNoStore(
          {
            success: false,
            error: process.env.NODE_ENV === 'development' ? message : 'Internal server error',
          },
          { status: 500 }
        )
      }
    },
    rateLimiter
  )
}

// GET - Authenticated owner-scoped WishBloom listing (prevents public enumeration)
export async function GET(request: Request) {
  const session = await getServerSession(authOptions)
  const authState = resolveSessionOwnershipState(session)

  if (authState.status !== 'authenticated') {
    return buildAuthFailureResponse(authState)
  }

  const owner = authState.owner

  const contextCheck = verifyExpectedAccountContext(request, authState)
  if (!contextCheck.ok) {
    return contextCheck.response
  }

  return withRateLimit(
    request,
    async () => {
      try {
        const { searchParams } = new URL(request.url)
        const parsedPage = Number.parseInt(searchParams.get('page') || '1', 10)
        const parsedLimit = Number.parseInt(
          searchParams.get('limit') || String(DEFAULT_PAGE_LIMIT),
          10
        )

        const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1
        const limit =
          Number.isFinite(parsedLimit) && parsedLimit > 0
            ? Math.min(parsedLimit, MAX_PAGE_LIMIT)
            : DEFAULT_PAGE_LIMIT
        const skip = (page - 1) * limit

        await dbConnect()

        const ownerFilter = {
          ...buildVerifiedOwnerFilter(owner),
          isArchived: { $ne: true },
        }

        const [wishblooms, total] = await Promise.all([
          WishBloom.find(ownerFilter)
            .select('recipientName uniqueUrl createdDate viewCount -_id')
            .sort({ createdDate: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
          WishBloom.countDocuments(ownerFilter),
        ])

        return jsonNoStore(
          {
            success: true,
            wishblooms,
            pagination: {
              page,
              limit,
              total,
              totalPages: Math.ceil(total / limit),
            },
          },
          { status: 200, varyAuth: true }
        )
      } catch (error) {
        logger.error('Error fetching owner WishBlooms', error)
        return jsonNoStore(
          { success: false, error: 'Failed to fetch WishBlooms' },
          { status: 500, varyAuth: true }
        )
      }
    },
    rateLimiters.authenticated
  )
}
