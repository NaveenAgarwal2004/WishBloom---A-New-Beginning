import { nanoid } from 'nanoid'
import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/lib/auth'
import dbConnect from '@/lib/mongodb'
import Draft from '@/models/Draft'
import WishBloom from '@/models/WishBloom'
import { CreateWishBloomSchema } from '@/schemas/wishbloom.schema'
import { moderateWishBloomContent } from '@/lib/moderation'
import { withRateLimit, rateLimiters } from '@/lib/rate-limit'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import {
  buildServerPublicationData,
  buildVerifiedDraftOwnerFilter,
  isValidObjectId,
  resolveSessionOwnershipState,
  verifyExpectedAccountContext,
} from '@/lib/ownership'
import { issueEmailShareToken } from '@/lib/email-capability'
import { logger } from '@/lib/logger'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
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

        const contextCheck = verifyExpectedAccountContext(request, authState)
        if (!contextCheck.ok) {
          return contextCheck.response
        }

        const owner = authState.owner
        const { id: draftId } = await params
        if (!isValidObjectId(draftId)) {
          return jsonNoStore(
            { success: false, error: 'Invalid draft ID' },
            { status: 400, varyAuth: true }
          )
        }

        await dbConnect()

        const ownerFilter = buildVerifiedDraftOwnerFilter(owner)
        const draft = await Draft.findOne({
          _id: draftId,
          ...ownerFilter,
        }).lean()

        if (!draft) {
          return jsonNoStore(
            { success: false, error: 'Draft not found' },
            { status: 404, varyAuth: true }
          )
        }

        const validation = CreateWishBloomSchema.safeParse(draft.payload)

        if (!validation.success) {
          return jsonNoStore(
            {
              success: false,
              error: 'Draft is incomplete',
              message: 'Please complete all required fields before publishing',
              details: validation.error.flatten().fieldErrors,
            },
            { status: 422, varyAuth: true }
          )
        }

        const data = validation.data

        const moderationResult = moderateWishBloomContent({
          recipientName: data.recipientName,
          introMessage: data.introMessage,
          memories: data.memories,
          messages: data.messages,
          celebrationWishPhrases: data.celebrationWishPhrases,
        })

        if (!moderationResult.approved) {
          return jsonNoStore(
            {
              success: false,
              error: 'Content moderation failed',
              message:
                'Your content contains inappropriate material. Please review and update before publishing.',
              details: moderationResult.issues.map((issue) => ({
                field: issue.field,
                message: issue.reason,
              })),
            },
            { status: 400, varyAuth: true }
          )
        }

        let uniqueUrl = nanoid(10)
        let attempts = 0
        while (attempts < 5) {
          const existing = await WishBloom.exists({ uniqueUrl })
          if (!existing) break
          uniqueUrl = nanoid(10)
          attempts++
        }

        if (attempts >= 5) {
          return jsonNoStore(
            { success: false, error: 'Failed to generate unique URL' },
            { status: 500, varyAuth: true }
          )
        }

        // Derive verified ownership strictly from server session — never from draft payload
        const publicationData = buildServerPublicationData({
          data,
          owner,
          createdVia: 'draft',
          uniqueUrl,
        })

        const wishbloom = await WishBloom.create(publicationData)

        await Draft.findOneAndDelete({ _id: draftId, ...ownerFilter })

        const emailCapabilityToken = issueEmailShareToken({
          uniqueUrl: wishbloom.uniqueUrl,
          scope: owner.ownerKey,
        })

        return jsonNoStore(
          {
            success: true,
            wishbloom: {
              id: String(wishbloom._id),
              uniqueUrl: wishbloom.uniqueUrl,
              createdDate: wishbloom.createdDate,
              ownershipType: wishbloom.ownership?.type || 'authenticated',
              emailCapabilityToken,
            },
          },
          { status: 201, varyAuth: true }
        )
      } catch (error) {
        logger.error('Error publishing draft', error)

        const message = error instanceof Error ? error.message : 'Failed to publish draft'

        return jsonNoStore(
          {
            success: false,
            error: process.env.NODE_ENV === 'development' ? message : 'Internal server error',
          },
          { status: 500, varyAuth: true }
        )
      }
    },
    rateLimiters.wishbloomCreationAuthenticated
  )
}
