import { nanoid } from 'nanoid'
import dbConnect from '@/lib/mongodb'
import WishBloom from '@/models/WishBloom'
import { GuestbookEntrySchema, GUESTBOOK_LIMITS } from '@/schemas/guestbook.schema'
import { withRateLimit, rateLimiters } from '@/lib/rate-limit'
import { moderateText, sanitizeText } from '@/lib/moderation'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import { buildIdentifierFilter } from '@/lib/ownership'
import { logger } from '@/lib/logger'

/**
 * POST /api/guestbook
 * Add a new guestbook entry to an active (non-archived) WishBloom atomically.
 */
export async function POST(request: Request) {
  const originCheck = verifySameOrigin(request)
  if (!originCheck.ok) {
    return jsonNoStore({ success: false, error: 'Forbidden' }, { status: 403 })
  }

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

        const validation = GuestbookEntrySchema.safeParse(body)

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

        const data = validation.data

        const idFilter = buildIdentifierFilter(data.wishbloomId)
        if (!idFilter) {
          return jsonNoStore(
            { success: false, error: 'Invalid WishBloom identifier' },
            { status: 400 }
          )
        }

        const nameModeration = moderateText(data.name)
        if (!nameModeration.safe) {
          return jsonNoStore(
            {
              success: false,
              error: 'Content moderation failed',
              message: 'Your name contains inappropriate content. Please update it.',
              details: nameModeration.reasons,
            },
            { status: 400 }
          )
        }

        const messageModeration = moderateText(data.message)
        if (!messageModeration.safe) {
          return jsonNoStore(
            {
              success: false,
              error: 'Content moderation failed',
              message: 'Your message contains inappropriate content. Please update it.',
              details: messageModeration.reasons,
            },
            { status: 400 }
          )
        }

        const sanitizedName = sanitizeText(data.name)
        const sanitizedMessage = sanitizeText(data.message)

        await dbConnect()

        const entry = {
          id: nanoid(8),
          name: sanitizedName,
          message: sanitizedMessage,
          color: data.color,
          createdAt: new Date(),
        }

        // Atomic update: enforces non-archived status and capacity in the same query filter
        const capacityGuardField = `guestbook.${GUESTBOOK_LIMITS.MAX_ENTRIES_PER_WISHBLOOM - 1}`
        const updated = await WishBloom.findOneAndUpdate(
          {
            ...idFilter,
            isArchived: { $ne: true },
            [capacityGuardField]: { $exists: false },
          },
          { $push: { guestbook: entry } },
          { returnDocument: 'after', projection: { _id: 1 } }
        ).lean()

        if (!updated) {
          const activeExists = await WishBloom.exists({
            ...idFilter,
            isArchived: { $ne: true },
          })

          if (!activeExists) {
            return jsonNoStore({ success: false, error: 'WishBloom not found' }, { status: 404 })
          }

          return jsonNoStore(
            {
              success: false,
              error: 'Guestbook is full',
              message: 'This WishBloom has reached its maximum number of guestbook entries.',
            },
            { status: 400 }
          )
        }

        return jsonNoStore(
          {
            success: true,
            entry: {
              id: entry.id,
              name: entry.name,
              message: entry.message,
              color: entry.color,
              createdAt: entry.createdAt,
            },
          },
          { status: 201 }
        )
      } catch (error) {
        logger.error('Error creating guestbook entry', error)

        const message =
          error instanceof Error ? error.message : 'Failed to create guestbook entry'

        return jsonNoStore(
          {
            success: false,
            error: process.env.NODE_ENV === 'development' ? message : 'Internal server error',
          },
          { status: 500 }
        )
      }
    },
    rateLimiters.public
  )
}

/**
 * GET /api/guestbook?wishbloomId=xxx
 * Fetch guestbook entries strictly for an active (non-archived) WishBloom.
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const wishbloomId = searchParams.get('wishbloomId')

    if (!wishbloomId) {
      return jsonNoStore({ success: false, error: 'WishBloom ID is required' }, { status: 400 })
    }

    const idFilter = buildIdentifierFilter(wishbloomId)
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
    })
      .select('guestbook -_id')
      .lean()

    if (!wishbloom) {
      return jsonNoStore({ success: false, error: 'WishBloom not found' }, { status: 404 })
    }

    const entries = (wishbloom.guestbook || [])
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        message: entry.message,
        color: entry.color,
        createdAt: entry.createdAt,
      }))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())

    return jsonNoStore({
      success: true,
      entries,
      count: entries.length,
    })
  } catch (error) {
    logger.error('Error fetching guestbook entries', error)
    return jsonNoStore(
      { success: false, error: 'Failed to fetch guestbook entries' },
      { status: 500 }
    )
  }
}
