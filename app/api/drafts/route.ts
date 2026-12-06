import { nanoid } from 'nanoid'
import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/lib/auth'
import dbConnect from '@/lib/mongodb'
import Draft, { type IDraftOwnership } from '@/models/Draft'
import { z } from 'zod'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import {
  buildVerifiedDraftOwnerFilter,
  isValidObjectId,
  resolveSessionOwnershipState,
  verifyExpectedAccountContext,
} from '@/lib/ownership'
import { DRAFT_CREATION_ID_REGEX } from '@/lib/local-draft-storage'

const DraftPayloadSchema = z.object({
  draftId: z.string().trim().min(1).nullable().optional(),
  creationId: z
    .string()
    .trim()
    .regex(DRAFT_CREATION_ID_REGEX, 'Invalid creation identifier')
    .optional(),
  expectedRevision: z.number().int().min(0).optional(),
  step: z.number().min(1).max(6).optional(),
  progress: z.number().min(0).max(100).optional(),
  payload: z.record(z.unknown()),
})

function buildExpirationDate(): Date {
  const expiresAt = new Date()
  expiresAt.setDate(expiresAt.getDate() + 30)
  return expiresAt
}

function isMongoDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const directCode = (error as { code?: unknown }).code
  if (directCode === 11000) return true
  const cause = (error as { cause?: { code?: unknown } }).cause
  return cause?.code === 11000
}

function canonicalizeForComparison(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForComparison(item))
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry !== undefined) {
        sorted[key] = canonicalizeForComparison(entry)
      }
    }
    return sorted
  }
  return value
}

function areDraftSnapshotsEquivalent(
  existingDraft: {
    step?: number
    progress?: number
    payload?: Record<string, unknown>
  },
  incoming: {
    step?: number
    progress?: number
    payload: Record<string, unknown>
  }
): boolean {
  const existingStep = typeof existingDraft.step === 'number' ? existingDraft.step : 1
  const incomingStep = typeof incoming.step === 'number' ? incoming.step : 1
  const existingProgress =
    typeof existingDraft.progress === 'number' ? existingDraft.progress : 0
  const incomingProgress =
    typeof incoming.progress === 'number' ? incoming.progress : 0

  if (existingStep !== incomingStep || existingProgress !== incomingProgress) {
    return false
  }

  return (
    JSON.stringify(canonicalizeForComparison(existingDraft.payload ?? {})) ===
    JSON.stringify(canonicalizeForComparison(incoming.payload ?? {}))
  )
}

function serializeDraftMeta(draft: {
  _id: unknown
  creationId?: string
  revision?: number
  step?: number
  progress?: number
  lastUpdated?: Date
  expiresAt?: Date
}) {
  return {
    id: String(draft._id),
    creationId: draft.creationId ?? null,
    revision: typeof draft.revision === 'number' ? draft.revision : 1,
    step: draft.step,
    progress: draft.progress,
    lastUpdated: draft.lastUpdated,
    expiresAt: draft.expiresAt,
  }
}

async function applyVerifiedDraftUpdate(params: {
  existingDraft: {
    _id: unknown
    creationId?: string
    revision?: number
    step?: number
    progress?: number
    payload?: Record<string, unknown>
    lastUpdated?: Date
  }
  viaExplicitDraftId: boolean
  ownerKey: string
  ownerFilter: Record<string, unknown>
  verifiedOwnership: IDraftOwnership
  creationId?: string
  expectedRevision?: number
  step?: number
  progress?: number
  payload: Record<string, unknown>
  expiresAt: Date
}): Promise<
  | {
      ok: true
      draft: NonNullable<Awaited<ReturnType<typeof Draft.findOneAndUpdate>>>
      idempotentReplay?: boolean
    }
  | { ok: false; response: Response }
> {
  const {
    existingDraft,
    viaExplicitDraftId,
    ownerKey,
    ownerFilter,
    verifiedOwnership,
    creationId,
    expectedRevision,
    step,
    progress,
    payload,
    expiresAt,
  } = params

  if (creationId && existingDraft.creationId && existingDraft.creationId !== creationId) {
    return {
      ok: false,
      response: jsonNoStore(
        {
          success: false,
          code: 'DRAFT_IDENTITY_MISMATCH',
          error: 'Draft creation identity mismatch. Your local draft edits remain preserved.',
        },
        { status: 409, varyAuth: true }
      ),
    }
  }

  const hasNumericRevision =
    typeof existingDraft.revision === 'number' && Number.isFinite(existingDraft.revision)
  const currentRevision = hasNumericRevision ? (existingDraft.revision as number) : 1

  // Protect existing documents against stale initial creation retries (expectedRevision === 0 / omitted creation replay):
  // - Only return 200 idempotently when the existing draft is still at revision 1 AND snapshot matches identically.
  // - Any edited draft (revision > 1) or divergent initial creation payload MUST fail closed with 409 DRAFT_CONFLICT.
  if (!viaExplicitDraftId && (expectedRevision === undefined || expectedRevision === 0)) {
    if (
      hasNumericRevision &&
      currentRevision === 1 &&
      areDraftSnapshotsEquivalent(existingDraft, { step, progress, payload })
    ) {
      return {
        ok: true,
        idempotentReplay: true,
        draft: existingDraft as unknown as NonNullable<
          Awaited<ReturnType<typeof Draft.findOneAndUpdate>>
        >,
      }
    }

    return {
      ok: false,
      response: jsonNoStore(
        {
          success: false,
          code: 'DRAFT_CONFLICT',
          error: 'This draft already exists with newer or divergent content. Your local edits remain preserved.',
          currentDraft: {
            id: String(existingDraft._id),
            creationId: existingDraft.creationId ?? null,
            revision: currentRevision,
            lastUpdated: existingDraft.lastUpdated,
          },
        },
        { status: 409, varyAuth: true }
      ),
    }
  }

  if (typeof expectedRevision === 'number' && expectedRevision !== currentRevision) {
    return {
      ok: false,
      response: jsonNoStore(
        {
          success: false,
          code: 'DRAFT_CONFLICT',
          error: 'A newer version of this draft exists on the server. Your local edits remain preserved.',
          currentDraft: {
            id: String(existingDraft._id),
            creationId: existingDraft.creationId ?? null,
            revision: currentRevision,
            lastUpdated: existingDraft.lastUpdated,
          },
        },
        { status: 409, varyAuth: true }
      ),
    }
  }

  const nextRevision = currentRevision + 1
  const nextCreationId = existingDraft.creationId ?? creationId
  const updateFilter: Record<string, unknown> = {
    _id: existingDraft._id,
    ...ownerFilter,
    ...(hasNumericRevision
      ? { revision: currentRevision }
      : { $or: [{ revision: { $exists: false } }, { revision: null }] }),
  }

  const updated = await Draft.findOneAndUpdate(
    updateFilter,
    {
      $set: {
        userId: ownerKey,
        ownership: verifiedOwnership,
        ...(nextCreationId ? { creationId: nextCreationId } : {}),
        revision: nextRevision,
        step: step ?? existingDraft.step,
        progress: progress ?? existingDraft.progress,
        payload: payload ?? existingDraft.payload,
        lastUpdated: new Date(),
        expiresAt,
      },
    },
    { new: true }
  ).lean()

  if (!updated) {
    const refetched = await Draft.findOne({
      _id: existingDraft._id,
      ...ownerFilter,
    }).lean()

    if (!refetched) {
      return {
        ok: false,
        response: jsonNoStore(
          {
            success: false,
            code: 'DRAFT_NOT_FOUND',
            error: 'Draft no longer exists. Your unsaved local changes have been preserved.',
          },
          { status: 404, varyAuth: true }
        ),
      }
    }

    return {
      ok: false,
      response: jsonNoStore(
        {
          success: false,
          code: 'DRAFT_CONFLICT',
          error: 'This draft was updated concurrently. Your local edits remain preserved.',
          currentDraft: {
            id: String(refetched._id),
            creationId: refetched.creationId ?? null,
            revision: typeof refetched.revision === 'number' ? refetched.revision : 1,
            lastUpdated: refetched.lastUpdated,
          },
        },
        { status: 409, varyAuth: true }
      ),
    }
  }

  return { ok: true, draft: updated }
}

export async function POST(request: Request) {
  const originCheck = verifySameOrigin(request)
  if (!originCheck.ok) {
    return jsonNoStore({ success: false, error: 'Forbidden' }, { status: 403 })
  }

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

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return jsonNoStore(
        { success: false, error: 'Invalid JSON request body' },
        { status: 400, varyAuth: true }
      )
    }

    const validation = DraftPayloadSchema.safeParse(body)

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

    await dbConnect()

    const { draftId, creationId, expectedRevision, step, progress, payload } = validation.data
    const ownerFilter = buildVerifiedDraftOwnerFilter(owner)
    const verifiedOwnership: IDraftOwnership = {
      type: 'authenticated' as const,
      ownerKey: owner.ownerKey,
      provider: owner.provider,
      accountId: owner.accountId,
      verifiedAt: new Date(),
    }
    const expiresAt = buildExpirationDate()

    if (typeof draftId === 'string' && draftId.length > 0) {
      if (!isValidObjectId(draftId)) {
        return jsonNoStore(
          {
            success: false,
            code: 'INVALID_DRAFT_ID',
            error: 'Invalid draft ID',
          },
          { status: 400, varyAuth: true }
        )
      }

      const existingDraft = await Draft.findOne({
        _id: draftId,
        ...ownerFilter,
      }).lean()

      if (!existingDraft) {
        return jsonNoStore(
          {
            success: false,
            code: 'DRAFT_NOT_FOUND',
            error: 'Draft not found or no longer accessible. Your local changes are preserved.',
          },
          { status: 404, varyAuth: true }
        )
      }

      const updateResult = await applyVerifiedDraftUpdate({
        existingDraft: existingDraft as {
          _id: unknown
          creationId?: string
          revision?: number
          step?: number
          progress?: number
          payload?: Record<string, unknown>
          lastUpdated?: Date
        },
        viaExplicitDraftId: true,
        ownerKey: owner.ownerKey,
        ownerFilter,
        verifiedOwnership,
        creationId,
        expectedRevision,
        step,
        progress,
        payload,
        expiresAt,
      })

      if (!updateResult.ok) {
        return updateResult.response
      }

      return jsonNoStore(
        {
          success: true,
          draft: serializeDraftMeta(
            updateResult.draft as unknown as {
              _id: unknown
              creationId?: string
              revision?: number
              step?: number
              progress?: number
              lastUpdated?: Date
              expiresAt?: Date
            }
          ),
        },
        { status: 200, varyAuth: true }
      )
    }

    // No explicit draftId supplied: resolve idempotently via (ownerKey, creationId) when provided,
    // NEVER via arbitrary latest updatedAt lookup.
    if (creationId) {
      const existingByCreation = await Draft.findOne({
        creationId,
        ...ownerFilter,
      }).lean()

      if (existingByCreation) {
        const updateResult = await applyVerifiedDraftUpdate({
          existingDraft: existingByCreation as {
            _id: unknown
            creationId?: string
            revision?: number
            step?: number
            progress?: number
            payload?: Record<string, unknown>
            lastUpdated?: Date
          },
          viaExplicitDraftId: false,
          ownerKey: owner.ownerKey,
          ownerFilter,
          verifiedOwnership,
          creationId,
          expectedRevision,
          step,
          progress,
          payload,
          expiresAt,
        })

        if (!updateResult.ok) {
          return updateResult.response
        }

        return jsonNoStore(
          {
            success: true,
            ...(updateResult.idempotentReplay ? { idempotentReplay: true } : {}),
            draft: serializeDraftMeta(
              updateResult.draft as unknown as {
                _id: unknown
                creationId?: string
                revision?: number
                step?: number
                progress?: number
                lastUpdated?: Date
                expiresAt?: Date
              }
            ),
          },
          { status: 200, varyAuth: true }
        )
      }
    }

    if (typeof expectedRevision === 'number' && expectedRevision > 0) {
      return jsonNoStore(
        {
          success: false,
          code: 'DRAFT_CONFLICT',
          error: 'Expected draft revision could not be matched. Your local edits remain preserved.',
        },
        { status: 409, varyAuth: true }
      )
    }

    const effectiveCreationId = creationId || `cr_${nanoid(16)}`
    let savedDraft
    try {
      savedDraft = await Draft.create({
        userId: owner.ownerKey,
        ownership: verifiedOwnership,
        creationId: effectiveCreationId,
        revision: 1,
        step: step ?? 1,
        progress: progress ?? 0,
        payload: payload ?? {},
        expiresAt,
      })
    } catch (createErr) {
      if (isMongoDuplicateKeyError(createErr) && creationId) {
        const winningDraft = await Draft.findOne({
          creationId,
          ...ownerFilter,
        }).lean()

        if (winningDraft) {
          const raceUpdate = await applyVerifiedDraftUpdate({
            existingDraft: winningDraft as {
              _id: unknown
              creationId?: string
              revision?: number
              step?: number
              progress?: number
              payload?: Record<string, unknown>
              lastUpdated?: Date
            },
            viaExplicitDraftId: false,
            ownerKey: owner.ownerKey,
            ownerFilter,
            verifiedOwnership,
            creationId,
            expectedRevision,
            step,
            progress,
            payload,
            expiresAt,
          })

          if (!raceUpdate.ok) {
            return raceUpdate.response
          }

          return jsonNoStore(
            {
              success: true,
              ...(raceUpdate.idempotentReplay ? { idempotentReplay: true } : {}),
              draft: serializeDraftMeta(
                raceUpdate.draft as unknown as {
                  _id: unknown
                  creationId?: string
                  revision?: number
                  step?: number
                  progress?: number
                  lastUpdated?: Date
                  expiresAt?: Date
                }
              ),
            },
            { status: 200, varyAuth: true }
          )
        }
      }
      throw createErr
    }

    return jsonNoStore(
      {
        success: true,
        draft: serializeDraftMeta(
          savedDraft as unknown as {
            _id: unknown
            creationId?: string
            revision?: number
            step?: number
            progress?: number
            lastUpdated?: Date
            expiresAt?: Date
          }
        ),
      },
      { status: 200, varyAuth: true }
    )
  } catch (error) {
    console.error('❌ Error saving draft:', error)
    return jsonNoStore(
      {
        success: false,
        error: 'Failed to save draft',
      },
      { status: 500, varyAuth: true }
    )
  }
}

export async function GET(request: Request) {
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

    await dbConnect()

    const drafts = await Draft.find(buildVerifiedDraftOwnerFilter(authState.owner))
      .sort({ updatedAt: -1 })
      .limit(10)
      .lean()

    return jsonNoStore(
      {
        success: true,
        drafts: drafts.map((draft) => ({
          id: String(draft._id),
          creationId: draft.creationId ?? null,
          revision: typeof draft.revision === 'number' ? draft.revision : 1,
          step: draft.step,
          progress: draft.progress,
          payload: draft.payload,
          lastUpdated: draft.lastUpdated,
          expiresAt: draft.expiresAt,
          createdAt: draft.createdAt,
        })),
      },
      { status: 200, varyAuth: true }
    )
  } catch (error) {
    console.error('❌ Error fetching drafts:', error)
    return jsonNoStore(
      { success: false, error: 'Failed to fetch drafts' },
      { status: 500, varyAuth: true }
    )
  }
}
