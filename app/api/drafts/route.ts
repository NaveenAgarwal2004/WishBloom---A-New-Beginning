import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/lib/auth'
import dbConnect from '@/lib/mongodb'
import Draft from '@/models/Draft'
import { z } from 'zod'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import {
  buildVerifiedDraftOwnerFilter,
  resolveSessionOwnershipState,
  verifyExpectedAccountContext,
} from '@/lib/ownership'

const DraftPayloadSchema = z.object({
  step: z.number().min(1).max(6).optional(),
  progress: z.number().min(0).max(100).optional(),
  payload: z.record(z.unknown()),
})

function buildExpirationDate(): Date {
  const expiresAt = new Date()
  expiresAt.setDate(expiresAt.getDate() + 30)
  return expiresAt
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

    const { step, progress, payload } = validation.data
    const ownerFilter = buildVerifiedDraftOwnerFilter(owner)
    const verifiedOwnership = {
      type: 'authenticated' as const,
      ownerKey: owner.ownerKey,
      provider: owner.provider,
      accountId: owner.accountId,
      verifiedAt: new Date(),
    }
    const expiresAt = buildExpirationDate()

    const existingDraft = await Draft.findOne(ownerFilter).sort({ updatedAt: -1 }).lean()

    let savedDraft
    if (existingDraft) {
      savedDraft = await Draft.findOneAndUpdate(
        { _id: existingDraft._id, ...ownerFilter },
        {
          $set: {
            userId: owner.ownerKey,
            ownership: verifiedOwnership,
            step: step ?? existingDraft.step,
            progress: progress ?? existingDraft.progress,
            payload: payload ?? existingDraft.payload,
            lastUpdated: new Date(),
            expiresAt,
          },
        },
        { new: true }
      ).lean()
    }

    if (!savedDraft) {
      savedDraft = await Draft.create({
        userId: owner.ownerKey,
        ownership: verifiedOwnership,
        step: step ?? 1,
        progress: progress ?? 0,
        payload: payload ?? {},
        expiresAt,
      })
    }

    return jsonNoStore(
      {
        success: true,
        draft: {
          id: String(savedDraft._id),
          step: savedDraft.step,
          progress: savedDraft.progress,
          lastUpdated: savedDraft.lastUpdated,
          expiresAt: savedDraft.expiresAt,
        },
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
