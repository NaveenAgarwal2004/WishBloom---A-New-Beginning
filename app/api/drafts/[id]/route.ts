import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/lib/auth'
import dbConnect from '@/lib/mongodb'
import Draft from '@/models/Draft'
import {
  buildVerifiedDraftOwnerFilter,
  isValidObjectId,
  resolveSessionOwnershipState,
  verifyExpectedAccountContext,
} from '@/lib/ownership'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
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

    const { id: draftId } = await params
    if (!isValidObjectId(draftId)) {
      return jsonNoStore(
        { success: false, error: 'Invalid draft ID' },
        { status: 400, varyAuth: true }
      )
    }

    await dbConnect()

    const draft = await Draft.findOne({
      _id: draftId,
      ...buildVerifiedDraftOwnerFilter(authState.owner),
    }).lean()

    if (!draft) {
      return jsonNoStore(
        { success: false, error: 'Draft not found' },
        { status: 404, varyAuth: true }
      )
    }

    return jsonNoStore(
      {
        success: true,
        draft: {
          id: String(draft._id),
          creationId: draft.creationId ?? null,
          revision: typeof draft.revision === 'number' ? draft.revision : 1,
          step: draft.step,
          progress: draft.progress,
          payload: draft.payload,
          lastUpdated: draft.lastUpdated,
          expiresAt: draft.expiresAt,
          createdAt: draft.createdAt,
        },
      },
      { status: 200, varyAuth: true }
    )
  } catch (error) {
    console.error('❌ Error fetching draft:', error)
    return jsonNoStore(
      { success: false, error: 'Failed to fetch draft' },
      { status: 500, varyAuth: true }
    )
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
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

    const { id: draftId } = await params
    if (!isValidObjectId(draftId)) {
      return jsonNoStore(
        { success: false, error: 'Invalid draft ID' },
        { status: 400, varyAuth: true }
      )
    }

    await dbConnect()

    const deletedDraft = await Draft.findOneAndDelete({
      _id: draftId,
      ...buildVerifiedDraftOwnerFilter(authState.owner),
    }).lean()

    if (!deletedDraft) {
      return jsonNoStore(
        { success: false, error: 'Draft not found' },
        { status: 404, varyAuth: true }
      )
    }

    return jsonNoStore(
      {
        success: true,
        message: 'Draft deleted successfully',
      },
      { status: 200, varyAuth: true }
    )
  } catch (error) {
    console.error('❌ Error deleting draft:', error)
    return jsonNoStore(
      { success: false, error: 'Failed to delete draft' },
      { status: 500, varyAuth: true }
    )
  }
}
