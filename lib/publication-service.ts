import crypto from 'node:crypto'
import { nanoid } from 'nanoid'
import WishBloom, { type IWishBloom } from '@/models/WishBloom'
import type { CreateWishBloomInput } from '@/schemas/wishbloom.schema'
import { DEFAULT_VALUES } from '@/config/constants'
import { ANONYMOUS_PUBLISH_CAPABILITY_REGEX, DRAFT_CREATION_ID_REGEX } from './local-draft-storage'
import {
  type VerifiedOwner,
  buildServerPublicationData,
  buildVerifiedOwnerFilter,
} from './ownership'
import { issueEmailShareToken } from './email-capability'
import { logger } from './logger'

export const PUBLICATION_IDEMPOTENCY_INDEX_NAME = 'wishbloom_idempotency_owner_creation_unique'
export const PUBLICATION_UNIQUE_URL_INDEX_NAME = 'uniqueUrl_1'
export const PUBLICATION_SOURCE_DRAFT_INDEX_NAME = 'wishbloom_owner_source_draft'

/**
 * Retained strictly as a no-op export for test compatibility; index checks always
 * query MongoDB live so missing or altered indexes fail closed on warm servers too.
 */
export function resetPublicationIndexCheckCacheForTesting(): void {
  // Intentionally no cached state
}

export interface PublicationIndexSpec {
  name?: string
  unique?: boolean
  sparse?: boolean
  hidden?: boolean
  expireAfterSeconds?: number
  key?: Record<string, unknown>
  partialFilterExpression?: Record<string, unknown>
  collation?: Record<string, unknown>
}

export type PublicationIdempotencyIndexSpec = PublicationIndexSpec

function hasCompatibleBinaryCollation(collation?: Record<string, unknown>): boolean {
  if (collation === undefined) return true
  if (!collation || typeof collation !== 'object') return false
  const keys = Object.keys(collation)
  if (keys.length === 0) return true
  return keys.length === 1 && collation.locale === 'simple'
}

function isStrictlyTypeStringFilter(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const keys = Object.keys(entry as Record<string, unknown>)
  return keys.length === 1 && (entry as { $type?: unknown }).$type === 'string'
}

/**
 * Strictly validate the partial unique index backing publication idempotency:
 * - exact index name (`wishbloom_idempotency_owner_creation_unique`)
 * - unique: true, non-sparse, non-hidden, non-TTL, simple/default collation
 * - exact ordered key `{ 'idempotency.ownerScope': 1, 'idempotency.creationId': 1 }`
 * - exact 2-key `partialFilterExpression` requiring strictly `{ $type: 'string' }`
 *   on both fields (rejects restrictive filters like `isArchived: false`).
 */
export function isValidPublicationIdempotencyIndex(idx: PublicationIndexSpec): boolean {
  if (idx.name !== PUBLICATION_IDEMPOTENCY_INDEX_NAME) return false
  if (idx.unique !== true) return false
  if (idx.sparse === true || idx.hidden === true) return false
  if (idx.expireAfterSeconds !== undefined) return false
  if (!hasCompatibleBinaryCollation(idx.collation)) return false

  const key = idx.key
  if (!key || typeof key !== 'object') return false
  const keyNames = Object.keys(key)
  if (
    keyNames.length !== 2 ||
    keyNames[0] !== 'idempotency.ownerScope' ||
    keyNames[1] !== 'idempotency.creationId' ||
    key['idempotency.ownerScope'] !== 1 ||
    key['idempotency.creationId'] !== 1
  ) {
    return false
  }

  const partial = idx.partialFilterExpression
  if (!partial || typeof partial !== 'object') return false
  const partialKeys = Object.keys(partial)
  if (partialKeys.length !== 2) return false
  if (
    !isStrictlyTypeStringFilter(partial['idempotency.ownerScope']) ||
    !isStrictlyTypeStringFilter(partial['idempotency.creationId'])
  ) {
    return false
  }
  return true
}

/**
 * Strictly validate the unique slug index backing `uniqueUrl`:
 * - exact index name (`uniqueUrl_1`)
 * - unique: true, non-sparse, non-hidden, non-TTL, simple/default collation
 * - no partialFilterExpression
 * - exact key `{ uniqueUrl: 1 }`.
 */
export function isValidUniqueUrlIndex(idx: PublicationIndexSpec): boolean {
  if (idx.name !== PUBLICATION_UNIQUE_URL_INDEX_NAME) return false
  if (idx.unique !== true) return false
  if (idx.sparse === true || idx.hidden === true) return false
  if (idx.expireAfterSeconds !== undefined) return false
  if (!hasCompatibleBinaryCollation(idx.collation)) return false
  if (idx.partialFilterExpression && Object.keys(idx.partialFilterExpression).length > 0) {
    return false
  }
  const key = idx.key
  if (!key || typeof key !== 'object') return false
  const keyNames = Object.keys(key)
  return keyNames.length === 1 && keyNames[0] === 'uniqueUrl' && key.uniqueUrl === 1
}

/**
 * Verify live against MongoDB (no stale success cache) that BOTH the partial
 * unique idempotency index AND the unique `uniqueUrl` index exist with exact
 * safe specifications before permitting any publication write.
 */
export async function assertPublicationIdempotencyIndex(): Promise<
  { ok: true } | { ok: false; code: 'PUBLICATION_IDEMPOTENCY_UNAVAILABLE'; error: string }
> {
  try {
    const indexes = (await WishBloom.collection.indexes()) as PublicationIndexSpec[]
    const hasIdempotencyIndex =
      Array.isArray(indexes) && indexes.some((idx) => isValidPublicationIdempotencyIndex(idx))
    const hasUniqueUrlIndex =
      Array.isArray(indexes) && indexes.some((idx) => isValidUniqueUrlIndex(idx))
    if (!hasIdempotencyIndex || !hasUniqueUrlIndex) {
      logger.error(
        `Required publication unique index is missing or misconfigured (idempotency=${hasIdempotencyIndex}, uniqueUrl=${hasUniqueUrlIndex})`
      )
      return {
        ok: false,
        code: 'PUBLICATION_IDEMPOTENCY_UNAVAILABLE',
        error:
          'Publishing is temporarily unavailable while uniqueness protections are verified. Your draft remains safely saved.',
      }
    }
    return { ok: true }
  } catch (error) {
    logger.error(
      'Unable to verify publication unique indexes',
      error instanceof Error ? error.message : 'Unknown error'
    )
    return {
      ok: false,
      code: 'PUBLICATION_IDEMPOTENCY_UNAVAILABLE',
      error:
        'Publishing is temporarily unavailable while uniqueness protections are verified. Your draft remains safely saved.',
    }
  }
}

export type DerivedOwnerScopeResult =
  | { ok: true; ownerScope: string; capabilityScope: string }
  | { ok: false; status: 400; code: 'PUBLICATION_CAPABILITY_REQUIRED'; error: string }

/**
 * Derive canonical publication idempotency owner scope:
 * - Authenticated: verified server `ownerKey` (survives NEXTAUTH_SECRET rotation).
 * - Anonymous: SHA-256 of a validated 256-bit CSPRNG creation capability token
 *   (never IP, email, client user ID, or predictable token).
 */
export function derivePublicationOwnerScope(params: {
  owner: VerifiedOwner | null
  creationCapability?: string
}): DerivedOwnerScopeResult {
  if (params.owner) {
    return {
      ok: true,
      ownerScope: `auth:${params.owner.ownerKey}`,
      capabilityScope: params.owner.ownerKey,
    }
  }

  const cap = typeof params.creationCapability === 'string' ? params.creationCapability.trim() : ''
  if (!cap || !ANONYMOUS_PUBLISH_CAPABILITY_REGEX.test(cap)) {
    return {
      ok: false,
      status: 400,
      code: 'PUBLICATION_CAPABILITY_REQUIRED',
      error:
        'A valid anonymous publication capability is required for idempotent guest publishing. Please refresh the page and try again.',
    }
  }

  const capDigest = crypto
    .createHash('sha256')
    .update(`wishbloom:pub-anon-cap:v1\0${cap}`, 'utf8')
    .digest('hex')

  return {
    ok: true,
    ownerScope: `anon:${capDigest}`,
    capabilityScope: 'anonymous',
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item))
  }
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(src).sort()) {
      const entry = src[key]
      if (entry !== undefined) {
        out[key] = canonicalizeValue(entry)
      }
    }
    return out
  }
  return value
}

/**
 * Compute a canonical SHA-256 fingerprint over semantic user-authored
 * publication content (excluding volatile metadata, emails, creationId, and
 * anonymous capabilities) so direct and draft publishes produce matching digests.
 */
export function computePublicationPayloadFingerprint(data: CreateWishBloomInput): string {
  const celebrationWishPhrases =
    data.celebrationWishPhrases && data.celebrationWishPhrases.length > 0
      ? [...data.celebrationWishPhrases]
      : [...DEFAULT_VALUES.CELEBRATION_PHRASES]

  const canonicalPayload = canonicalizeValue({
    recipientName: data.recipientName.trim(),
    age: data.age ?? null,
    creativeAgeDescription: (data.creativeAgeDescription ?? '').trim(),
    introMessage: data.introMessage.trim(),
    createdBy: {
      id: (data.createdBy.id ?? '').trim(),
      name: data.createdBy.name.trim(),
    },
    memories: data.memories.map((m) => ({
      id: (m.id ?? '').trim(),
      title: m.title,
      description: m.description,
      date: m.date,
      type: m.type || DEFAULT_VALUES.MEMORY_TYPE,
      imageUrl: m.imageUrl || '',
      tags: Array.isArray(m.tags) ? [...m.tags] : [],
      rotation: m.rotation ?? DEFAULT_VALUES.MEMORY_ROTATION,
      contributor: {
        id: (m.contributor.id ?? '').trim(),
        name: m.contributor.name.trim(),
      },
    })),
    messages: data.messages.map((m) => ({
      id: (m.id ?? '').trim(),
      type: m.type,
      date: m.date,
      greeting: m.greeting || '',
      content: m.content,
      closing: m.closing || '',
      signature: m.signature || '',
      title: m.title || '',
      postscript: m.postscript || '',
      audioUrl: m.audioUrl || '',
      contributor: {
        id: (m.contributor.id ?? '').trim(),
        name: m.contributor.name.trim(),
      },
    })),
    celebrationWishPhrases,
  })

  return crypto
    .createHash('sha256')
    .update(`wishbloom:pub-fingerprint:v1\0${JSON.stringify(canonicalPayload)}`, 'utf8')
    .digest('hex')
}

export type DuplicateKeyKind = 'idempotency' | 'uniqueUrl' | 'other' | null

export function classifyMongoDuplicateKeyError(error: unknown): DuplicateKeyKind {
  if (!error || typeof error !== 'object') return null
  const errObj = error as {
    code?: unknown
    cause?: { code?: unknown; keyPattern?: Record<string, unknown>; message?: unknown }
    keyPattern?: Record<string, unknown>
    keyValue?: Record<string, unknown>
    message?: unknown
  }
  const code = errObj.code ?? errObj.cause?.code
  const message = String(errObj.message ?? errObj.cause?.message ?? '')
  const isDup = code === 11000 || message.includes('E11000')
  if (!isDup) return null

  const keyPattern = errObj.keyPattern ?? errObj.cause?.keyPattern
  const keyValue = errObj.keyValue
  const keyNames = new Set<string>([
    ...Object.keys(keyPattern ?? {}),
    ...Object.keys(keyValue ?? {}),
  ])

  if (
    keyNames.has('idempotency.ownerScope') ||
    keyNames.has('idempotency.creationId') ||
    message.includes(PUBLICATION_IDEMPOTENCY_INDEX_NAME) ||
    message.includes('idempotency.ownerScope') ||
    message.includes('idempotency.creationId')
  ) {
    return 'idempotency'
  }

  if (keyNames.has('uniqueUrl') || message.includes('uniqueUrl')) {
    return 'uniqueUrl'
  }

  return 'other'
}

export interface PublishedWishBloomResultDTO {
  id: string
  uniqueUrl: string
  createdDate: Date | string
  ownershipType: 'authenticated' | 'anonymous'
  emailCapabilityToken: string
}

export type PublishWishBloomResult =
  | {
      ok: true
      status: 200 | 201
      replayed: boolean
      wishbloom: PublishedWishBloomResultDTO
    }
  | {
      ok: false
      status: 400 | 409 | 500 | 503
      code:
        | 'PUBLICATION_CAPABILITY_REQUIRED'
        | 'PUBLICATION_IDEMPOTENCY_UNAVAILABLE'
        | 'PUBLICATION_IDEMPOTENCY_CONFLICT'
        | 'PUBLICATION_ARCHIVED'
        | 'PUBLICATION_UNAVAILABLE'
        | 'UNIQUE_URL_EXHAUSTED'
        | 'INVALID_CREATION_ID'
      error: string
    }

function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date || Object.prototype.toString.call(value) === '[object Date]') {
    const ms = (value as Date).getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  return null
}

function buildResultFromDocument(params: {
  doc: {
    _id: unknown
    uniqueUrl: string
    createdDate?: Date | string
    ownership?: { type?: 'authenticated' | 'anonymous' }
    idempotency?: { emailCapabilityJti?: string; finalizedAt?: Date | string }
  }
  capabilityScope: string
  replayed: boolean
  fallbackCreatedDate?: Date
}): PublishWishBloomResult {
  const { doc, capabilityScope, replayed, fallbackCreatedDate } = params
  const finalizedMs =
    toEpochMs(doc.idempotency?.finalizedAt) ??
    toEpochMs(doc.createdDate) ??
    toEpochMs(fallbackCreatedDate) ??
    Date.now()

  const emailCapabilityToken = issueEmailShareToken({
    uniqueUrl: doc.uniqueUrl,
    scope: capabilityScope,
    jti: doc.idempotency?.emailCapabilityJti,
    nowMs: finalizedMs,
  })

  return {
    ok: true,
    status: replayed ? 200 : 201,
    replayed,
    wishbloom: {
      id: String(doc._id),
      uniqueUrl: doc.uniqueUrl,
      createdDate: doc.createdDate ?? fallbackCreatedDate ?? new Date(),
      ownershipType: doc.ownership?.type === 'authenticated' ? 'authenticated' : 'anonymous',
      emailCapabilityToken,
    },
  }
}

function resolveExistingPublicationConflictOrReplay(params: {
  existing: Pick<IWishBloom, '_id' | 'uniqueUrl' | 'createdDate' | 'ownership' | 'isArchived' | 'idempotency'> | null
  payloadFingerprint: string
  capabilityScope: string
}): PublishWishBloomResult {
  const { existing, payloadFingerprint, capabilityScope } = params
  if (!existing) {
    return {
      ok: false,
      status: 409,
      code: 'PUBLICATION_UNAVAILABLE',
      error: 'This publication is no longer available. Start a new creation to publish again.',
    }
  }

  if (existing.isArchived) {
    // Do not resurrect archived books or disclose slug/capability tokens on replay
    return {
      ok: false,
      status: 409,
      code: 'PUBLICATION_ARCHIVED',
      error: 'This WishBloom was already published and archived.',
    }
  }

  if (existing.idempotency?.payloadFingerprint !== payloadFingerprint) {
    return {
      ok: false,
      status: 409,
      code: 'PUBLICATION_IDEMPOTENCY_CONFLICT',
      error:
        'This publication identifier was already used with different content. Save as a new creation to publish your updated edits.',
    }
  }

  return buildResultFromDocument({
    doc: existing,
    capabilityScope,
    replayed: true,
  })
}

/**
 * Durably record the owner-scoped `idempotency.sourceDraftId` association on the
 * authoritative WishBloom BEFORE deleting a published draft, so retries after
 * draft deletion always resolve the same publication even when direct publish won
 * the cross-endpoint race.
 */
export async function persistDraftAssociationOnWishBloom(params: {
  owner: VerifiedOwner
  wishbloomId: string
  draftId: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const ownerFilter = buildVerifiedOwnerFilter(params.owner)
  const updateRes = await WishBloom.updateOne(
    {
      _id: params.wishbloomId,
      ...ownerFilter,
      $or: [
        { 'idempotency.sourceDraftId': { $exists: false } },
        { 'idempotency.sourceDraftId': null },
        { 'idempotency.sourceDraftId': params.draftId },
      ],
    },
    { $set: { 'idempotency.sourceDraftId': params.draftId } }
  )

  if ((updateRes?.matchedCount ?? 0) >= 1) {
    return { ok: true }
  }

  const existing = (await WishBloom.findOne({
    _id: params.wishbloomId,
    ...ownerFilter,
  })
    .select('idempotency.sourceDraftId')
    .lean()) as { idempotency?: { sourceDraftId?: string } } | null

  if (existing?.idempotency?.sourceDraftId === params.draftId) {
    return { ok: true }
  }

  return {
    ok: false,
    error: 'Unable to link published WishBloom to this draft before cleanup.',
  }
}

/**
 * Look up an already-published WishBloom originating from a specific draft ID
 * (scoped strictly to the verified authenticated owner) so retries after draft
 * finalization/removal return the original publication without duplicating or
 * issuing fresh email quota.
 */
export async function findPublishedWishBloomByDraftId(params: {
  owner: VerifiedOwner
  draftId: string
  payloadFingerprint?: string
}): Promise<PublishWishBloomResult | null> {
  const existing = (await WishBloom.findOne({
    ...buildVerifiedOwnerFilter(params.owner),
    'idempotency.sourceDraftId': params.draftId,
  })
    .select('_id uniqueUrl createdDate ownership isArchived idempotency')
    .lean()) as Pick<
    IWishBloom,
    '_id' | 'uniqueUrl' | 'createdDate' | 'ownership' | 'isArchived' | 'idempotency'
  > | null

  if (!existing) {
    return null
  }

  if (params.payloadFingerprint !== undefined) {
    return resolveExistingPublicationConflictOrReplay({
      existing,
      payloadFingerprint: params.payloadFingerprint,
      capabilityScope: params.owner.ownerKey,
    })
  }

  if (existing.isArchived) {
    return {
      ok: false,
      status: 409,
      code: 'PUBLICATION_ARCHIVED',
      error: 'This WishBloom was already published and archived.',
    }
  }

  return buildResultFromDocument({
    doc: existing,
    capabilityScope: params.owner.ownerKey,
    replayed: true,
  })
}

/**
 * Look up an existing publication by canonical (ownerScope, creationId) strictly
 * for lease recovery or fast-path conflict/replay checks.
 */
export async function inspectExistingIdempotentPublication(params: {
  ownerScope: string
  creationId: string
  payloadFingerprint: string
  capabilityScope: string
}): Promise<PublishWishBloomResult | null> {
  const existing = (await WishBloom.findOne({
    'idempotency.ownerScope': params.ownerScope,
    'idempotency.creationId': params.creationId,
  })
    .select('_id uniqueUrl createdDate ownership isArchived idempotency')
    .lean()) as Pick<
    IWishBloom,
    '_id' | 'uniqueUrl' | 'createdDate' | 'ownership' | 'isArchived' | 'idempotency'
  > | null

  if (!existing) {
    return null
  }

  return resolveExistingPublicationConflictOrReplay({
    existing,
    payloadFingerprint: params.payloadFingerprint,
    capabilityScope: params.capabilityScope,
  })
}

/**
 * Shared atomic publication service used by BOTH POST /api/wishblooms (direct)
 * and POST /api/drafts/[id]/publish (draft-based). Enforces:
 * - Database-level partial unique index verification (fail closed with 503 if absent/invalid).
 * - Canonical payload fingerprinting (409 on conflicting reuse).
 * - Atomic E11000 handling distinguishing idempotency vs uniqueUrl collisions.
 * - Persisted `emailCapabilityJti` + original `finalizedAt` so replays never grant fresh email quota.
 * - Archived non-resurrection (409 without exposing slug or capability token).
 */
export async function publishWishBloomIdempotently(params: {
  data: CreateWishBloomInput
  owner: VerifiedOwner | null
  createdVia: 'direct' | 'draft'
  creationId: string
  creationCapability?: string
  sourceDraftId?: string
}): Promise<PublishWishBloomResult> {
  const normalizedCreationId = params.creationId.trim()
  if (!DRAFT_CREATION_ID_REGEX.test(normalizedCreationId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CREATION_ID',
      error: 'Invalid publication identifier.',
    }
  }

  const scopeResult = derivePublicationOwnerScope({
    owner: params.owner,
    creationCapability: params.creationCapability,
  })
  if (!scopeResult.ok) {
    return scopeResult
  }

  const indexCheck = await assertPublicationIdempotencyIndex()
  if (!indexCheck.ok) {
    return {
      ok: false,
      status: 503,
      code: indexCheck.code,
      error: indexCheck.error,
    }
  }

  const payloadFingerprint = computePublicationPayloadFingerprint(params.data)

  const preExisting = await inspectExistingIdempotentPublication({
    ownerScope: scopeResult.ownerScope,
    creationId: normalizedCreationId,
    payloadFingerprint,
    capabilityScope: scopeResult.capabilityScope,
  })
  if (preExisting) {
    return preExisting
  }

  const emailCapabilityJti = crypto.randomBytes(12).toString('base64url')
  const finalizedAt = new Date()

  let attempts = 0
  while (attempts < 5) {
    const uniqueUrl = nanoid(10)
    const publicationData = buildServerPublicationData({
      data: params.data,
      owner: params.owner,
      createdVia: params.createdVia,
      uniqueUrl,
    })

    publicationData.createdDate = finalizedAt
    publicationData.idempotency = {
      ownerScope: scopeResult.ownerScope,
      creationId: normalizedCreationId,
      payloadFingerprint,
      ...(params.sourceDraftId ? { sourceDraftId: params.sourceDraftId } : {}),
      emailCapabilityJti,
      finalizedAt,
    }

    try {
      const created = await WishBloom.create(publicationData)
      return buildResultFromDocument({
        doc: {
          _id: created._id,
          uniqueUrl: created.uniqueUrl,
          createdDate: created.createdDate,
          ownership: created.ownership,
          idempotency: created.idempotency ?? {
            emailCapabilityJti,
            finalizedAt,
          },
        },
        capabilityScope: scopeResult.capabilityScope,
        replayed: false,
        fallbackCreatedDate: finalizedAt,
      })
    } catch (error) {
      const dupKind = classifyMongoDuplicateKeyError(error)
      if (dupKind === 'idempotency') {
        const winner = (await WishBloom.findOne({
          'idempotency.ownerScope': scopeResult.ownerScope,
          'idempotency.creationId': normalizedCreationId,
        })
          .select('_id uniqueUrl createdDate ownership isArchived idempotency')
          .lean()) as Pick<
          IWishBloom,
          '_id' | 'uniqueUrl' | 'createdDate' | 'ownership' | 'isArchived' | 'idempotency'
        > | null

        return resolveExistingPublicationConflictOrReplay({
          existing: winner,
          payloadFingerprint,
          capabilityScope: scopeResult.capabilityScope,
        })
      }

      if (dupKind === 'uniqueUrl') {
        attempts += 1
        continue
      }

      throw error
    }
  }

  return {
    ok: false,
    status: 500,
    code: 'UNIQUE_URL_EXHAUSTED',
    error: 'Failed to generate unique URL',
  }
}
