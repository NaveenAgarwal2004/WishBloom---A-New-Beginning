import mongoose from 'mongoose'
import { nanoid } from 'nanoid'
import type { Session } from 'next-auth'
import type { IOwnership, IWishBloom } from '@/models/WishBloom'
import type { CreateWishBloomInput, Contributor, Memory, Message } from '@/schemas/wishbloom.schema'
import { DEFAULT_VALUES } from '@/config/constants'
import { ACCOUNT_SCOPE_HEADER, hashAccountScope } from './local-draft-storage'
import { jsonNoStore } from './http-security'

export type AuthProvider = 'google' | 'credentials'

export interface VerifiedOwner {
  ownerKey: string
  provider: AuthProvider
  accountId: string
  email?: string
  name?: string
}

export type SessionOwnershipState =
  | { status: 'anonymous' }
  | { status: 'ambiguous'; reason: string }
  | { status: 'revoked'; reason: string }
  | { status: 'unavailable'; reason: string }
  | { status: 'authenticated'; owner: VerifiedOwner }

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/
const SLUG_REGEX = /^[a-zA-Z0-9_-]{3,64}$/

export function isValidObjectId(id: string): boolean {
  return OBJECT_ID_REGEX.test(id) && mongoose.Types.ObjectId.isValid(id)
}

export function isValidSlug(slug: string): boolean {
  return SLUG_REGEX.test(slug)
}

/**
 * Build a Mongoose filter for public slug or 24-hex ObjectId without ever
 * triggering a Mongoose CastError on malformed inputs.
 */
export function buildIdentifierFilter(rawId: string): Record<string, unknown> | null {
  if (typeof rawId !== 'string') return null
  const id = rawId.trim()
  if (!id) return null

  if (isValidObjectId(id)) {
    return { $or: [{ uniqueUrl: id }, { _id: new mongoose.Types.ObjectId(id) }] }
  }

  if (isValidSlug(id)) {
    return { uniqueUrl: id }
  }

  return null
}

/**
 * Classify a NextAuth session into:
 * - `anonymous`: no authenticated session user exists and no server authError marker is attached
 * - `revoked`: server-side session record was revoked, expired, unknown, or mismatched
 * - `unavailable`: server-side revocation datastore failed/timed out (fail closed)
 * - `ambiguous`: session exists, but sid, account ID, or verified provider namespace is missing (fail closed)
 * - `authenticated`: canonical `${provider}:${accountId}` owner resolved cleanly
 */
export function resolveSessionOwnershipState(
  session: Session | null | undefined
): SessionOwnershipState {
  const authError = (session as { authError?: unknown } | null | undefined)?.authError
  if (authError === 'unavailable') {
    return {
      status: 'unavailable',
      reason: 'Session verification is temporarily unavailable. Please try again shortly.',
    }
  }
  if (authError === 'revoked') {
    return {
      status: 'revoked',
      reason: 'Your session is no longer active. Please sign in again.',
    }
  }
  if (authError === 'ambiguous') {
    return {
      status: 'ambiguous',
      reason: 'Session verification required. Please sign in again.',
    }
  }

  if (!session?.user) {
    return { status: 'anonymous' }
  }

  const user = session.user as {
    id?: unknown
    email?: unknown
    name?: unknown
    provider?: unknown
  }

  const accountId = typeof user.id === 'string' ? user.id.trim() : ''
  if (!accountId) {
    return {
      status: 'ambiguous',
      reason: 'Session is missing a verified account identifier. Please sign in again.',
    }
  }

  if (user.provider !== 'google' && user.provider !== 'credentials') {
    return {
      status: 'ambiguous',
      reason: 'Session is missing a verified authentication provider. Please sign in again.',
    }
  }

  const provider: AuthProvider = user.provider
  const ownerKey = `${provider}:${accountId}`

  const email =
    typeof user.email === 'string' && user.email.trim()
      ? user.email.trim().toLowerCase()
      : undefined

  const name =
    typeof user.name === 'string' && user.name.trim()
      ? user.name.trim()
      : undefined

  return {
    status: 'authenticated',
    owner: {
      ownerKey,
      provider,
      accountId,
      email,
      name,
    },
  }
}

/**
 * Derive verified server-side ownership purely from the NextAuth server session.
 * Returns null for both anonymous and ambiguous provider-less sessions (fail-closed).
 */
export function resolveAuthenticatedOwner(
  session: Session | null | undefined
): VerifiedOwner | null {
  const resolved = resolveSessionOwnershipState(session)
  return resolved.status === 'authenticated' ? resolved.owner : null
}

const VALID_EXPECTED_SCOPE_REGEX = /^(anonymous|acct_[a-f0-9]{32})$/

/**
 * Validate an optional client-declared expected account scope precondition against
 * the server-verified session ownership state. Never grants authorization on its own;
 * only rejects stale-tab or account-transition mismatches with 409 Conflict.
 */
export function verifyExpectedAccountContext(
  request: Request | undefined,
  authState: SessionOwnershipState
): { ok: true } | { ok: false; response: Response } {
  if (!request) return { ok: true }

  const rawExpected = request.headers.get(ACCOUNT_SCOPE_HEADER)
  if (!rawExpected) return { ok: true }

  const expectedScope = rawExpected.trim()
  if (!VALID_EXPECTED_SCOPE_REGEX.test(expectedScope)) {
    return {
      ok: false,
      response: jsonNoStore(
        {
          success: false,
          code: 'ACCOUNT_CONTEXT_MISMATCH',
          error: 'Invalid client account context. Please reload and try again.',
        },
        { status: 409, varyAuth: true }
      ),
    }
  }

  if (authState.status === 'unavailable') {
    return {
      ok: false,
      response: jsonNoStore(
        {
          success: false,
          code: 'SESSION_VERIFICATION_UNAVAILABLE',
          error: 'Session verification is temporarily unavailable. Please try again shortly.',
        },
        { status: 503, varyAuth: true }
      ),
    }
  }

  if (authState.status === 'revoked') {
    return {
      ok: false,
      response: jsonNoStore(
        {
          success: false,
          code: 'SESSION_REVOKED',
          error: 'Authentication required',
          message: authState.reason,
        },
        { status: 401, varyAuth: true }
      ),
    }
  }

  if (authState.status === 'ambiguous') {
    return {
      ok: false,
      response: jsonNoStore(
        {
          success: false,
          code: 'SESSION_RENEWAL_REQUIRED',
          error: 'Session verification required',
        },
        { status: 401, varyAuth: true }
      ),
    }
  }

  const serverScope =
    authState.status === 'authenticated'
      ? hashAccountScope(authState.owner.provider, authState.owner.accountId)
      : 'anonymous'

  if (expectedScope !== serverScope) {
    return {
      ok: false,
      response: jsonNoStore(
        {
          success: false,
          code: 'ACCOUNT_CONTEXT_MISMATCH',
          error:
            'Your active account session changed. Please reload before continuing so drafts and publications never cross accounts.',
        },
        { status: 409, varyAuth: true }
      ),
    }
  }

  return { ok: true }
}

/**
 * Build a standardized fail-closed HTTP response for unauthenticated, revoked,
 * ambiguous, or unavailable session states on protected routes (and non-anonymous
 * failures on mixed routes).
 */
export function buildAuthFailureResponse(
  authState: Exclude<SessionOwnershipState, { status: 'authenticated' }>
): Response {
  if (authState.status === 'unavailable') {
    return jsonNoStore(
      {
        success: false,
        code: 'SESSION_VERIFICATION_UNAVAILABLE',
        error: 'Session verification unavailable',
        message: authState.reason,
      },
      { status: 503, varyAuth: true }
    )
  }

  if (authState.status === 'revoked') {
    return jsonNoStore(
      {
        success: false,
        code: 'SESSION_REVOKED',
        error: 'Authentication required',
        message: authState.reason,
      },
      { status: 401, varyAuth: true }
    )
  }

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

  return jsonNoStore(
    { success: false, error: 'Authentication required' },
    { status: 401, varyAuth: true }
  )
}

/**
 * Atomic ownership filter used for verified WishBloom queries and mutations.
 * Historical docs without server-verified ownership are intentionally excluded
 * from destructive mutations.
 */
export function buildVerifiedOwnerFilter(owner: VerifiedOwner): Record<string, unknown> {
  return {
    'ownership.type': 'authenticated',
    'ownership.ownerKey': owner.ownerKey,
  }
}

/**
 * Atomic ownership filter used for verified Draft reads, updates, deletion,
 * and publication. Legacy email-only drafts without verified `ownership` are excluded.
 */
export function buildVerifiedDraftOwnerFilter(owner: VerifiedOwner): Record<string, unknown> {
  return {
    'ownership.type': 'authenticated',
    'ownership.ownerKey': owner.ownerKey,
  }
}

/**
 * Dashboard read query: includes verified owned docs plus pre-WB-001 historical
 * docs that carry display attribution matching accountId (read-only compatibility).
 */
export function buildDashboardOwnerFilter(owner: VerifiedOwner): Record<string, unknown> {
  return {
    $or: [
      buildVerifiedOwnerFilter(owner),
      {
        ownership: { $exists: false },
        'createdBy.id': owner.accountId,
      },
    ],
  }
}

/**
 * Map client-supplied contributor IDs to fresh opaque per-publication IDs so
 * contributors stay cleanly grouped within a book without letting clients
 * inject real user/account identifiers or store unnecessary personal emails.
 */
export function normalizeContributorsAndItems(params: {
  createdByRawId?: string
  createdByName: string
  memories: Memory[]
  messages: Message[]
}) {
  const idMap = new Map<string, string>()
  const creatorPresentationId = nanoid(10)

  if (params.createdByRawId?.trim()) {
    idMap.set(params.createdByRawId.trim(), creatorPresentationId)
  }

  const resolvePresentationId = (rawId?: string): string => {
    const key = rawId?.trim()
    if (!key) return nanoid(8)
    const existing = idMap.get(key)
    if (existing) return existing
    const fresh = nanoid(8)
    idMap.set(key, fresh)
    return fresh
  }

  const createdBy = {
    id: creatorPresentationId,
    name: params.createdByName.trim() || 'Anonymous',
    contributionCount: 1,
  }

  const contributorMap = new Map<
    string,
    { id: string; name: string; contributionCount: number }
  >()
  contributorMap.set(creatorPresentationId, createdBy)

  const recordContributor = (contrib: Contributor) => {
    const presentationId = resolvePresentationId(contrib.id)
    const displayName = contrib.name.trim() || 'Anonymous'
    const existing = contributorMap.get(presentationId)
    if (existing) {
      existing.contributionCount += 1
    } else {
      contributorMap.set(presentationId, {
        id: presentationId,
        name: displayName,
        contributionCount: 1,
      })
    }
    return {
      id: presentationId,
      name: presentationId === creatorPresentationId ? createdBy.name : displayName,
      contributionCount: 1,
    }
  }

  const normalizedMemories = params.memories.map((mem) => {
    const contributor = recordContributor(mem.contributor)
    return {
      id: nanoid(8),
      title: mem.title,
      description: mem.description,
      date: mem.date,
      imageUrl: mem.imageUrl || undefined,
      type: mem.type || DEFAULT_VALUES.MEMORY_TYPE,
      tags: mem.tags || [],
      rotation: mem.rotation ?? DEFAULT_VALUES.MEMORY_ROTATION,
      contributor,
      createdAt: new Date(),
    }
  })

  const normalizedMessages = params.messages.map((msg) => {
    const contributor = recordContributor(msg.contributor)
    return {
      id: nanoid(8),
      type: msg.type,
      date: msg.date,
      greeting: msg.greeting || undefined,
      content: msg.content,
      closing: msg.closing || undefined,
      signature: msg.signature || contributor.name || 'Anonymous',
      title: msg.title || undefined,
      postscript: msg.postscript || undefined,
      audioUrl: msg.audioUrl || undefined,
      contributor,
      createdAt: new Date(),
    }
  })

  return {
    createdBy,
    contributors: Array.from(contributorMap.values()),
    memories: normalizedMemories,
    messages: normalizedMessages,
  }
}

/**
 * Shared server-controlled WishBloom document builder for both direct and draft publications.
 */
export function buildServerPublicationData(params: {
  data: CreateWishBloomInput
  owner: VerifiedOwner | null
  createdVia: 'direct' | 'draft'
  uniqueUrl: string
}): Partial<IWishBloom> {
  const { data, owner, createdVia, uniqueUrl } = params

  const ownership: IOwnership = owner
    ? {
        type: 'authenticated',
        ownerKey: owner.ownerKey,
        provider: owner.provider,
        accountId: owner.accountId,
        createdVia,
        verifiedAt: new Date(),
      }
    : {
        type: 'anonymous',
        createdVia,
      }

  const creatorDisplayName = data.createdBy.name?.trim() || owner?.name || 'Anonymous'

  const normalized = normalizeContributorsAndItems({
    createdByRawId: data.createdBy.id,
    createdByName: creatorDisplayName,
    memories: data.memories,
    messages: data.messages,
  })

  const celebrationWishPhrases =
    data.celebrationWishPhrases && data.celebrationWishPhrases.length > 0
      ? data.celebrationWishPhrases
      : [...DEFAULT_VALUES.CELEBRATION_PHRASES]

  return {
    recipientName: data.recipientName,
    age: data.age,
    creativeAgeDescription: data.creativeAgeDescription,
    introMessage: data.introMessage,
    uniqueUrl,
    ownership,
    createdBy: normalized.createdBy,
    contributors: normalized.contributors,
    memories: normalized.memories,
    messages: normalized.messages,
    celebrationWishPhrases,
    viewCount: 0,
    isArchived: false,
  }
}
