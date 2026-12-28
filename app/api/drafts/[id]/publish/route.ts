import crypto from 'node:crypto'
import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/lib/auth'
import dbConnect from '@/lib/mongodb'
import Draft from '@/models/Draft'
import { CreateWishBloomSchema } from '@/schemas/wishbloom.schema'
import { moderateWishBloomContent } from '@/lib/moderation'
import { withRateLimit, rateLimiters } from '@/lib/rate-limit'
import { AUTH_NO_CACHE_HEADERS, jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import {
  buildAuthFailureResponse,
  buildVerifiedDraftOwnerFilter,
  isValidObjectId,
  resolveSessionOwnershipState,
  verifyExpectedAccountContext,
} from '@/lib/ownership'
import { DRAFT_CREATION_ID_REGEX } from '@/lib/local-draft-storage'
import {
  assertPublicationIdempotencyIndex,
  computePublicationPayloadFingerprint,
  derivePublicationOwnerScope,
  findPublishedWishBloomByDraftId,
  inspectExistingIdempotentPublication,
  persistDraftAssociationOnWishBloom,
  publishWishBloomIdempotently,
} from '@/lib/publication-service'
import type { VerifiedOwner } from '@/lib/ownership'
import { logger } from '@/lib/logger'

const PUBLISH_LEASE_TIMEOUT_MS = 60_000

async function releaseDraftPublishLease(params: {
  draftId: string
  ownerFilter: Record<string, unknown>
  attemptId: string
}): Promise<void> {
  try {
    await Draft.updateOne(
      {
        _id: params.draftId,
        ...params.ownerFilter,
        publishAttemptId: params.attemptId,
      },
      {
        $set: { publishState: 'idle' },
        $unset: { publishAttemptId: 1, publishAttemptAt: 1 },
      }
    )
  } catch (error) {
    logger.warn('Failed to release draft publish lease', {
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

async function finalizeDraftAfterPublication(params: {
  owner: VerifiedOwner
  draftId: string
  ownerFilter: Record<string, unknown>
  capturedRevision: number
  hasNumericRevision: boolean
  attemptId?: string
  staleLeaseCutoff?: Date
  wishbloomId: string
}): Promise<void> {
  // Always persist the owner-scoped draft association on the authoritative WishBloom
  // BEFORE deleting the draft, so retries after draft deletion converge even when
  // direct POST /api/wishblooms won a cross-endpoint race.
  const linked = await persistDraftAssociationOnWishBloom({
    owner: params.owner,
    wishbloomId: params.wishbloomId,
    draftId: params.draftId,
  })
  if (!linked.ok) {
    throw new Error(linked.error)
  }

  // Fence deletion strictly on BOTH the exact published revision AND lease ownership
  // (when claimed via attemptId) or non-active/stale lease (crash recovery fast-path)
  // so a newer edit or newer publish attempt can NEVER be silently deleted.
  const revisionFilter = params.hasNumericRevision
    ? { revision: params.capturedRevision }
    : {
        $or: [
          { revision: { $exists: false } },
          { revision: null },
          { revision: params.capturedRevision },
        ],
      }

  const leaseCutoff = params.staleLeaseCutoff ?? new Date(Date.now() - PUBLISH_LEASE_TIMEOUT_MS)
  const leaseFilter = params.attemptId
    ? { publishAttemptId: params.attemptId }
    : {
        $or: [
          { publishState: { $exists: false } },
          { publishState: null },
          { publishState: { $ne: 'publishing' as const } },
          { publishState: 'publishing' as const, publishAttemptAt: { $lt: leaseCutoff } },
        ],
      }

  const deleted = await Draft.findOneAndDelete({
    _id: params.draftId,
    ...params.ownerFilter,
    $and: [revisionFilter, leaseFilter],
  })

  if (deleted) {
    return
  }

  // A newer draft revision exists (or draft already removed / reclaimed by a newer attempt):
  // preserve newer draft content and never regress publishedRevision or clear another
  // active attempt's lease.
  const monotonicPublishedRevisionFilter = {
    $or: [
      { publishedRevision: { $exists: false } },
      { publishedRevision: null },
      { publishedRevision: { $lte: params.capturedRevision } },
    ],
  }

  await Draft.updateOne(
    {
      _id: params.draftId,
      ...params.ownerFilter,
      $and: [leaseFilter, monotonicPublishedRevisionFilter],
    },
    {
      $set: {
        publishState: 'published',
        publishedWishBloomId: params.wishbloomId,
        publishedRevision: params.capturedRevision,
      },
      $unset: {
        publishAttemptId: 1,
        publishAttemptAt: 1,
      },
    }
  )
}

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
          return buildAuthFailureResponse(authState)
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
        let draft = await Draft.findOne({
          _id: draftId,
          ...ownerFilter,
        }).lean()

        if (!draft) {
          // Retry recovery: if this draft was already finalized and removed after
          // publication succeeded, return the original authorized WishBloom (or 409 if archived).
          const alreadyPublished = await findPublishedWishBloomByDraftId({
            owner,
            draftId,
          })
          if (alreadyPublished) {
            if (!alreadyPublished.ok) {
              return jsonNoStore(
                {
                  success: false,
                  code: alreadyPublished.code,
                  error: alreadyPublished.error,
                },
                { status: alreadyPublished.status, varyAuth: true }
              )
            }
            return jsonNoStore(
              {
                success: true,
                replayed: true,
                wishbloom: alreadyPublished.wishbloom,
              },
              { status: 200, varyAuth: true }
            )
          }

          return jsonNoStore(
            { success: false, error: 'Draft not found' },
            { status: 404, varyAuth: true }
          )
        }

        // Ensure even legacy drafts lacking creationId converge atomically on one stable identity
        let creationId =
          typeof draft.creationId === 'string' && DRAFT_CREATION_ID_REGEX.test(draft.creationId.trim())
            ? draft.creationId.trim()
            : ''
        if (!creationId) {
          const fallbackCreationId = `drf_${draftId}`
          await Draft.updateOne(
            {
              _id: draftId,
              ...ownerFilter,
              $or: [{ creationId: { $exists: false } }, { creationId: null }, { creationId: '' }],
            },
            { $set: { creationId: fallbackCreationId } }
          )
          const refreshed = await Draft.findOne({ _id: draftId, ...ownerFilter }).lean()
          if (!refreshed) {
            const alreadyPublished = await findPublishedWishBloomByDraftId({ owner, draftId })
            if (alreadyPublished) {
              if (!alreadyPublished.ok) {
                return jsonNoStore(
                  {
                    success: false,
                    code: alreadyPublished.code,
                    error: alreadyPublished.error,
                  },
                  { status: alreadyPublished.status, varyAuth: true }
                )
              }
              return jsonNoStore(
                {
                  success: true,
                  replayed: true,
                  wishbloom: alreadyPublished.wishbloom,
                },
                { status: 200, varyAuth: true }
              )
            }
            return jsonNoStore(
              { success: false, error: 'Draft not found' },
              { status: 404, varyAuth: true }
            )
          }
          draft = refreshed
          creationId =
            typeof draft.creationId === 'string' &&
            DRAFT_CREATION_ID_REGEX.test(draft.creationId.trim())
              ? draft.creationId.trim()
              : fallbackCreationId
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

        // Fail closed before claiming a publish lease if the unique index is absent/invalid
        const indexCheck = await assertPublicationIdempotencyIndex()
        if (!indexCheck.ok) {
          return jsonNoStore(
            {
              success: false,
              code: indexCheck.code,
              error: indexCheck.error,
            },
            { status: 503, varyAuth: true }
          )
        }

        const hasNumericRevision =
          typeof draft.revision === 'number' && Number.isFinite(draft.revision)
        const capturedRevision = hasNumericRevision ? (draft.revision as number) : 1
        const payloadFingerprint = computePublicationPayloadFingerprint(data)
        const scopeResult = derivePublicationOwnerScope({ owner })
        if (!scopeResult.ok) {
          return jsonNoStore(
            {
              success: false,
              code: scopeResult.code,
              error: scopeResult.error,
            },
            { status: scopeResult.status, varyAuth: true }
          )
        }

        // Fast-path recovery: if the WishBloom was already committed before a crash
        // or previous response loss (even if draft lease is still marked 'publishing'),
        // reconcile and finalize the draft cleanly without creating duplicates.
        const existingPublication = await inspectExistingIdempotentPublication({
          ownerScope: scopeResult.ownerScope,
          creationId,
          payloadFingerprint,
          capabilityScope: scopeResult.capabilityScope,
        })
        if (existingPublication) {
          if (!existingPublication.ok) {
            return jsonNoStore(
              {
                success: false,
                code: existingPublication.code,
                error: existingPublication.error,
              },
              { status: existingPublication.status, varyAuth: true }
            )
          }
          await finalizeDraftAfterPublication({
            owner,
            draftId,
            ownerFilter,
            capturedRevision,
            hasNumericRevision,
            staleLeaseCutoff: new Date(Date.now() - PUBLISH_LEASE_TIMEOUT_MS),
            wishbloomId: existingPublication.wishbloom.id,
          })
          return jsonNoStore(
            {
              success: true,
              replayed: true,
              wishbloom: existingPublication.wishbloom,
            },
            { status: 200, varyAuth: true }
          )
        }

        // Atomically acquire a fenced publish lease for this exact draft revision
        const now = new Date()
        const staleLeaseCutoff = new Date(now.getTime() - PUBLISH_LEASE_TIMEOUT_MS)
        const attemptId = crypto.randomBytes(12).toString('hex')
        const revisionMatch = hasNumericRevision
          ? { revision: capturedRevision }
          : { $or: [{ revision: { $exists: false } }, { revision: null }] }

        const claimed = await Draft.findOneAndUpdate(
          {
            _id: draftId,
            ...ownerFilter,
            $and: [
              revisionMatch,
              {
                $or: [
                  { publishState: { $exists: false } },
                  { publishState: null },
                  { publishState: 'idle' },
                  { publishState: 'published' },
                  { publishState: 'publishing', publishAttemptAt: { $lt: staleLeaseCutoff } },
                ],
              },
            ],
          },
          {
            $set: {
              publishState: 'publishing',
              publishAttemptId: attemptId,
              publishAttemptAt: now,
            },
          },
          { returnDocument: 'after' }
        ).lean()

        if (!claimed) {
          // Either a peer request holds an active publish lease, revision changed concurrently,
          // or the draft was already finalized right before our update.
          const postRaceByDraft = await findPublishedWishBloomByDraftId({
            owner,
            draftId,
            payloadFingerprint,
          })
          if (postRaceByDraft) {
            if (!postRaceByDraft.ok) {
              return jsonNoStore(
                {
                  success: false,
                  code: postRaceByDraft.code,
                  error: postRaceByDraft.error,
                },
                { status: postRaceByDraft.status, varyAuth: true }
              )
            }
            return jsonNoStore(
              {
                success: true,
                replayed: true,
                wishbloom: postRaceByDraft.wishbloom,
              },
              { status: 200, varyAuth: true }
            )
          }

          const postRaceByCreation = await inspectExistingIdempotentPublication({
            ownerScope: scopeResult.ownerScope,
            creationId,
            payloadFingerprint,
            capabilityScope: scopeResult.capabilityScope,
          })
          if (postRaceByCreation) {
            if (!postRaceByCreation.ok) {
              return jsonNoStore(
                {
                  success: false,
                  code: postRaceByCreation.code,
                  error: postRaceByCreation.error,
                },
                { status: postRaceByCreation.status, varyAuth: true }
              )
            }
            return jsonNoStore(
              {
                success: true,
                replayed: true,
                wishbloom: postRaceByCreation.wishbloom,
              },
              { status: 200, varyAuth: true }
            )
          }

          return new Response(
            JSON.stringify({
              success: false,
              code: 'PUBLICATION_IN_PROGRESS',
              error: 'This draft is currently being published. Please wait a moment and retry.',
            }),
            {
              status: 409,
              headers: {
                ...AUTH_NO_CACHE_HEADERS,
                'Content-Type': 'application/json',
                'Retry-After': '2',
              },
            }
          )
        }

        // Derive verified ownership strictly from server session — never from draft payload
        let result: Awaited<ReturnType<typeof publishWishBloomIdempotently>>
        try {
          result = await publishWishBloomIdempotently({
            data,
            owner,
            createdVia: 'draft',
            creationId,
            sourceDraftId: draftId,
          })
        } catch (error) {
          await releaseDraftPublishLease({ draftId, ownerFilter, attemptId })
          throw error
        }

        if (!result.ok) {
          await releaseDraftPublishLease({ draftId, ownerFilter, attemptId })
          return jsonNoStore(
            {
              success: false,
              code: result.code,
              error: result.error,
            },
            { status: result.status, varyAuth: true }
          )
        }

        await finalizeDraftAfterPublication({
          owner,
          draftId,
          ownerFilter,
          capturedRevision,
          hasNumericRevision,
          attemptId,
          wishbloomId: result.wishbloom.id,
        })

        return jsonNoStore(
          {
            success: true,
            replayed: result.replayed,
            wishbloom: result.wishbloom,
          },
          { status: result.status, varyAuth: true }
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
