import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/lib/auth'
import dbConnect from '@/lib/mongodb'
import WishBloom from '@/models/WishBloom'
import { PatchWishBloomSchema } from '@/schemas/wishbloom.schema'
import { withRateLimit, rateLimiters } from '@/lib/rate-limit'
import { moderatePartialWishBloomContent } from '@/lib/moderation'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import {
  buildIdentifierFilter,
  buildVerifiedOwnerFilter,
  resolveSessionOwnershipState,
} from '@/lib/ownership'
import { serializePublicWishBloom } from '@/lib/wishbloom-serializer'
import { logger } from '@/lib/logger'

interface RouteParams {
  params: Promise<{
    id: string
  }>
}

// GET - Fetch sanitized public WishBloom by uniqueUrl or valid ObjectId
export async function GET(_request: Request, { params }: RouteParams) {
  try {
    const { id } = await params
    const idFilter = buildIdentifierFilter(id)
    if (!idFilter) {
      return jsonNoStore(
        { success: false, error: 'Invalid WishBloom identifier' },
        { status: 400 }
      )
    }

    await dbConnect()

    const wishbloom = await WishBloom.findOne({
      ...idFilter,
      isArchived: { $ne: true },
    }).lean()

    if (!wishbloom) {
      return jsonNoStore({ success: false, error: 'WishBloom not found' }, { status: 404 })
    }

    // Increment view count safely without blocking response
    WishBloom.updateOne(
      { _id: wishbloom._id, isArchived: { $ne: true } },
      { $inc: { viewCount: 1 } }
    )
      .exec()
      .catch((err) => {
        logger.warn('Failed to increment WishBloom view count', {
          error: err instanceof Error ? err.message : String(err),
        })
      })

    return jsonNoStore({
      success: true,
      wishbloom: serializePublicWishBloom(wishbloom),
    })
  } catch (error) {
    logger.error('Error fetching WishBloom', error)
    return jsonNoStore(
      { success: false, error: 'Failed to fetch WishBloom' },
      { status: 500 }
    )
  }
}

// PATCH - Update strictly allowlisted top-level metadata on an owned WishBloom
// Preserves createdBy, contributors, memories, and messages attribution untouched.
export async function PATCH(request: Request, { params }: RouteParams) {
  const originCheck = verifySameOrigin(request)
  if (!originCheck.ok) {
    return jsonNoStore({ success: false, error: 'Forbidden' }, { status: 403 })
  }

  return withRateLimit(
    request,
    async () => {
      try {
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
        const { id } = await params
        const idFilter = buildIdentifierFilter(id)
        if (!idFilter) {
          return jsonNoStore(
            { success: false, error: 'Invalid WishBloom identifier' },
            { status: 400, varyAuth: true }
          )
        }

        let rawBody: unknown
        try {
          rawBody = await request.json()
        } catch {
          return jsonNoStore(
            { success: false, error: 'Invalid JSON request body' },
            { status: 400, varyAuth: true }
          )
        }

        const validation = PatchWishBloomSchema.safeParse(rawBody)
        if (!validation.success) {
          const hasUnrecognizedKeys = validation.error.issues.some(
            (issue) => issue.code === 'unrecognized_keys'
          )
          return jsonNoStore(
            {
              success: false,
              error: hasUnrecognizedKeys
                ? 'Request contains protected or unsupported fields'
                : 'Validation failed',
              details: validation.error.flatten().fieldErrors,
            },
            { status: hasUnrecognizedKeys ? 400 : 422, varyAuth: true }
          )
        }

        const patch = validation.data

        const moderationResult = moderatePartialWishBloomContent({
          recipientName: patch.recipientName,
          introMessage: patch.introMessage,
          celebrationWishPhrases: patch.celebrationWishPhrases,
        })

        if (!moderationResult.approved) {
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
            { status: 400, varyAuth: true }
          )
        }

        // Build explicit $set allowlist — never pass raw client objects or partial item arrays into $set
        const safeUpdates: Record<string, unknown> = {}

        if (patch.recipientName !== undefined) {
          safeUpdates.recipientName = patch.recipientName
        }
        if (patch.age !== undefined) {
          safeUpdates.age = patch.age
        }
        if (patch.creativeAgeDescription !== undefined) {
          safeUpdates.creativeAgeDescription = patch.creativeAgeDescription
        }
        if (patch.introMessage !== undefined) {
          safeUpdates.introMessage = patch.introMessage
        }
        if (patch.celebrationWishPhrases !== undefined) {
          safeUpdates.celebrationWishPhrases = patch.celebrationWishPhrases
        }

        await dbConnect()

        // Atomic ownership-constrained mutation (prevents TOCTOU races & existence oracles)
        const updated = await WishBloom.findOneAndUpdate(
          {
            ...idFilter,
            isArchived: { $ne: true },
            ...buildVerifiedOwnerFilter(owner),
          },
          { $set: safeUpdates },
          { new: true, runValidators: true }
        ).lean()

        if (!updated) {
          return jsonNoStore(
            { success: false, error: 'WishBloom not found' },
            { status: 404, varyAuth: true }
          )
        }

        return jsonNoStore(
          {
            success: true,
            wishbloom: serializePublicWishBloom(updated),
          },
          { status: 200, varyAuth: true }
        )
      } catch (error) {
        logger.error('Error updating WishBloom', error)
        const message =
          error instanceof Error && process.env.NODE_ENV === 'development'
            ? error.message
            : 'Failed to update WishBloom'

        return jsonNoStore({ success: false, error: message }, { status: 500, varyAuth: true })
      }
    },
    rateLimiters.authenticated
  )
}

// DELETE - Soft-archive an owned WishBloom atomically
export async function DELETE(request: Request, { params }: RouteParams) {
  const originCheck = verifySameOrigin(request)
  if (!originCheck.ok) {
    return jsonNoStore({ success: false, error: 'Forbidden' }, { status: 403 })
  }

  return withRateLimit(
    request,
    async () => {
      try {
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
        const { id } = await params
        const idFilter = buildIdentifierFilter(id)
        if (!idFilter) {
          return jsonNoStore(
            { success: false, error: 'Invalid WishBloom identifier' },
            { status: 400, varyAuth: true }
          )
        }

        await dbConnect()

        const archived = await WishBloom.findOneAndUpdate(
          {
            ...idFilter,
            isArchived: { $ne: true },
            ...buildVerifiedOwnerFilter(owner),
          },
          { $set: { isArchived: true } },
          { new: true, projection: { _id: 1 } }
        ).lean()

        if (!archived) {
          return jsonNoStore(
            { success: false, error: 'WishBloom not found' },
            { status: 404, varyAuth: true }
          )
        }

        return jsonNoStore(
          {
            success: true,
            message: 'WishBloom archived successfully',
          },
          { status: 200, varyAuth: true }
        )
      } catch (error) {
        logger.error('Error archiving WishBloom', error)
        return jsonNoStore(
          { success: false, error: 'Failed to archive WishBloom' },
          { status: 500, varyAuth: true }
        )
      }
    },
    rateLimiters.authenticated
  )
}
