import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'

const wishbloomDocs: Array<Record<string, unknown>> = []
const draftDocs: Array<Record<string, unknown>> = []
let mockIndexes: Array<Record<string, unknown>> = []
let throwIndexError = false
let injectDuplicateUniqueUrlOnce = false
let injectIdempotencyRaceWinner: Record<string, unknown> | null = null
let mockSession: Record<string, unknown> | null = null
let idCounter = 0

function nextHexId(): string {
  idCounter += 1
  return idCounter.toString(16).padStart(24, '0')
}

function getByPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object') {
      return (acc as Record<string, unknown>)[key]
    }
    return undefined
  }, obj)
}

function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$and' && Array.isArray(v)) {
      if (!v.every((sub) => matchesFilter(doc, sub as Record<string, unknown>))) return false
      continue
    }
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchesFilter(doc, sub as Record<string, unknown>))) return false
      continue
    }
    const val = getByPath(doc, k)
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      const cond = v as Record<string, unknown>
      if ('$exists' in cond && (val !== undefined) !== Boolean(cond.$exists)) return false
      if ('$lt' in cond && !(val instanceof Date && cond.$lt instanceof Date && val < cond.$lt)) return false
      if ('$ne' in cond && val === cond.$ne) return false
    } else if (val !== v) {
      return false
    }
  }
  return true
}

function applyUpdate(doc: Record<string, unknown>, update: Record<string, unknown>): void {
  if (update.$set && typeof update.$set === 'object') {
    for (const [k, v] of Object.entries(update.$set as Record<string, unknown>)) {
      const parts = k.split('.')
      let cur: Record<string, unknown> = doc
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {}
        cur = cur[parts[i]] as Record<string, unknown>
      }
      cur[parts[parts.length - 1]] = v
    }
  }
  if (update.$unset && typeof update.$unset === 'object') {
    for (const k of Object.keys(update.$unset as Record<string, unknown>)) {
      delete doc[k]
    }
  }
}

jest.mock('@/lib/mongodb', () => ({
  __esModule: true,
  default: jest.fn(async () => ({})),
}))

jest.mock('@/lib/auth', () => ({
  __esModule: true,
  authOptions: {},
}))

jest.mock('next-auth/next', () => ({
  __esModule: true,
  getServerSession: jest.fn(async () => mockSession),
}))

jest.mock('@/lib/rate-limit', () => ({
  __esModule: true,
  rateLimiters: {
    wishbloomCreationAuthenticated: { id: 'auth' },
    wishbloomCreationAnonymous: { id: 'anon' },
    authenticated: { id: 'get' },
  },
  withRateLimit: jest.fn(async (_req: Request, handler: () => Promise<Response>) => handler()),
}))

jest.mock('@/models/WishBloom', () => ({
  __esModule: true,
  default: {
    collection: {
      indexes: jest.fn(async () => {
        if (throwIndexError) {
          throw new Error('Mongo index metadata unavailable')
        }
        return mockIndexes
      }),
    },
    findOne: jest.fn((filter: Record<string, unknown>) => {
      const hit = wishbloomDocs.find((d) => matchesFilter(d, filter)) ?? null
      const chain = {
        select: () => chain,
        lean: async () => (hit ? structuredClone(hit) : null),
      }
      return chain
    }),
    create: jest.fn(async (data: Record<string, unknown>) => {
      if (injectDuplicateUniqueUrlOnce) {
        injectDuplicateUniqueUrlOnce = false
        const err = new Error('E11000 duplicate key error collection: wishblooms index: uniqueUrl_1') as Error & {
          code: number
          keyPattern: Record<string, number>
        }
        err.code = 11000
        err.keyPattern = { uniqueUrl: 1 }
        throw err
      }
      if (injectIdempotencyRaceWinner) {
        const winner = injectIdempotencyRaceWinner
        injectIdempotencyRaceWinner = null
        wishbloomDocs.push(structuredClone(winner))
        const err = new Error(
          'E11000 duplicate key error index: wishbloom_idempotency_owner_creation_unique'
        ) as Error & { code: number; keyPattern: Record<string, number> }
        err.code = 11000
        err.keyPattern = { 'idempotency.ownerScope': 1, 'idempotency.creationId': 1 }
        throw err
      }
      const doc = {
        ...structuredClone(data),
        _id: nextHexId(),
        createdDate: data.createdDate ?? new Date(),
      }
      wishbloomDocs.push(doc)
      return structuredClone(doc)
    }),
    updateOne: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      const hit = wishbloomDocs.find((d) => matchesFilter(d, filter))
      if (!hit) return { matchedCount: 0, modifiedCount: 0 }
      applyUpdate(hit, update)
      return { matchedCount: 1, modifiedCount: 1 }
    }),
  },
}))

jest.mock('@/models/Draft', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn((filter: Record<string, unknown>) => {
      const hit = draftDocs.find((d) => matchesFilter(d, filter)) ?? null
      return {
        lean: async () => (hit ? structuredClone(hit) : null),
      }
    }),
    findOneAndUpdate: jest.fn(
      (
        filter: Record<string, unknown>,
        update: Record<string, unknown>
      ) => {
        const hit = draftDocs.find((d) => matchesFilter(d, filter)) ?? null
        if (hit) {
          applyUpdate(hit, update)
        }
        return {
          lean: async () => (hit ? structuredClone(hit) : null),
        }
      }
    ),
    findOneAndDelete: jest.fn(async (filter: Record<string, unknown>) => {
      const idx = draftDocs.findIndex((d) => matchesFilter(d, filter))
      if (idx === -1) return null
      const [removed] = draftDocs.splice(idx, 1)
      return structuredClone(removed)
    }),
    updateOne: jest.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      const hit = draftDocs.find((d) => matchesFilter(d, filter))
      if (!hit) return { matchedCount: 0, modifiedCount: 0 }
      applyUpdate(hit, update)
      return { matchedCount: 1, modifiedCount: 1 }
    }),
  },
}))

import {
  PUBLICATION_IDEMPOTENCY_INDEX_NAME,
  PUBLICATION_UNIQUE_URL_INDEX_NAME,
  classifyMongoDuplicateKeyError,
  computePublicationPayloadFingerprint,
  derivePublicationOwnerScope,
  isValidPublicationIdempotencyIndex,
  isValidUniqueUrlIndex,
  persistDraftAssociationOnWishBloom,
  publishWishBloomIdempotently,
  resetPublicationIndexCheckCacheForTesting,
} from '@/lib/publication-service'
import { POST as createWishBloomRoute } from '@/app/api/wishblooms/route'
import { POST as publishDraftRoute } from '@/app/api/drafts/[id]/publish/route'
import {
  createAnonymousPublishCapability,
  createDraftCreationId,
  createDraftPresentationSalt,
  getScopedDraftKey,
  getScopedStorageKey,
  hashAccountScope,
  isClientSessionTagRevoked,
  resetClientDraftsForSignOut,
  resetStorageScopeCoordinatorForTesting,
  sanitizeDraftForLocalStorage,
  toOpaqueDraftContributorId,
} from '@/lib/local-draft-storage'
import {
  executeVerifiedSignOut,
  isSafeSameOriginNavigationPath,
} from '@/lib/client-signout'
import {
  serializeDashboardWishBloom,
  serializePublicWishBloom,
} from '@/lib/wishbloom-serializer'
import type { CreateWishBloomInput } from '@/schemas/wishbloom.schema'

const VALID_UNIQUE_URL_INDEX = {
  name: PUBLICATION_UNIQUE_URL_INDEX_NAME,
  unique: true,
  key: { uniqueUrl: 1 },
}

const VALID_INDEX = {
  name: PUBLICATION_IDEMPOTENCY_INDEX_NAME,
  unique: true,
  key: { 'idempotency.ownerScope': 1, 'idempotency.creationId': 1 },
  partialFilterExpression: {
    'idempotency.ownerScope': { $type: 'string' },
    'idempotency.creationId': { $type: 'string' },
  },
}

function makeSamplePayload(recipientName = 'Aria'): CreateWishBloomInput {
  return {
    recipientName,
    age: 26,
    creativeAgeDescription: 'Twenty-six golden seasons',
    introMessage: 'Wishing you a joyful birthday full of pressed flowers and laughter.',
    createdBy: { id: 'contrib_0123456789abcdef', name: 'Maya', contributionCount: 1 },
    memories: [
      {
        id: 'mem-1',
        title: 'Coffee Walk',
        description: 'Rainy morning coffee by the old bookshop.',
        date: '2024-05-12',
        type: 'standard',
        tags: [],
        rotation: 0,
        contributor: { id: 'contrib_0123456789abcdef', name: 'Maya', contributionCount: 1 },
      },
      {
        id: 'mem-2',
        title: 'Seaside Sunset',
        description: 'Golden waves and laughter after the train ride.',
        date: '2024-08-03',
        type: 'featured',
        tags: [],
        rotation: 1,
        contributor: { id: 'contrib_0123456789abcdef', name: 'Maya', contributionCount: 1 },
      },
      {
        id: 'mem-3',
        title: 'Midnight Cake',
        description: 'Improvised pancake cake with sparklers on the balcony.',
        date: '2025-01-19',
        type: 'quote',
        tags: [],
        rotation: -1,
        contributor: { id: 'contrib_fedcba9876543210', name: 'Riya', contributionCount: 1 },
      },
    ],
    messages: [
      {
        id: 'msg-1',
        type: 'letter',
        date: '2026-01-01',
        content: 'So grateful for every chapter we have shared together across the miles.',
        signature: 'Maya',
        contributor: { id: 'contrib_0123456789abcdef', name: 'Maya', contributionCount: 1 },
      },
    ],
    celebrationWishPhrases: ['Endless joy!', 'Best year yet!'],
  }
}

function decodeTokenPayload(token: string): { jti: string; iat: number; exp: number; scope: string; uniqueUrl: string } {
  const part = token.split('.')[1]
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

const OWNER_A = {
  ownerKey: 'google:user-a',
  provider: 'google' as const,
  accountId: 'user-a',
  name: 'Maya',
}
const OWNER_B = {
  ownerKey: 'google:user-b',
  provider: 'google' as const,
  accountId: 'user-b',
  name: 'Riya',
}

describe('Stage 1C: Atomic Publication Idempotency & Task 0 Hardening', () => {
  beforeEach(() => {
    wishbloomDocs.length = 0
    draftDocs.length = 0
    mockIndexes = [VALID_UNIQUE_URL_INDEX, VALID_INDEX]
    throwIndexError = false
    injectDuplicateUniqueUrlOnce = false
    injectIdempotencyRaceWinner = null
    mockSession = null
    idCounter = 0
    process.env.NEXTAUTH_SECRET = 'stage1c-test-secret-key-at-least-32-chars'
    resetPublicationIndexCheckCacheForTesting()
    resetStorageScopeCoordinatorForTesting('loading')
  })

  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  describe('Task 0 — Sign-out timeout body coverage, navigation guard & overlapping session wipe guard', () => {
    it('times out executeVerifiedSignOut when response headers arrive before body completes', async () => {
      const hangingResponse = {
        ok: true,
        status: 200,
        redirected: false,
        url: 'http://localhost:3000/api/auth/signout',
        text: () => new Promise<string>(() => {}),
      } as unknown as Response

      const res = await executeVerifiedSignOut({
        baseOrigin: 'http://localhost:3000',
        timeoutMs: 40,
        getCsrfToken: async () => 'csrf-ok',
        fetchImpl: jest.fn(async () => hangingResponse) as unknown as typeof fetch,
      })

      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.code).toBe('TIMEOUT')
      }
    })

    it('rejects protocol-relative, backslash, cross-origin, and auth-error redirect targets', () => {
      expect(isSafeSameOriginNavigationPath('/', 'http://localhost:3000')).toBe('/')
      expect(isSafeSameOriginNavigationPath('http://localhost:3000/dashboard', 'http://localhost:3000')).toBe('/dashboard')
      expect(isSafeSameOriginNavigationPath('//evil.example/path', 'http://localhost:3000')).toBeNull()
      expect(isSafeSameOriginNavigationPath('/\\evil.example', 'http://localhost:3000')).toBeNull()
      expect(isSafeSameOriginNavigationPath('https://evil.example/', 'http://localhost:3000')).toBeNull()
      expect(isSafeSameOriginNavigationPath('javascript:alert(1)', 'http://localhost:3000')).toBeNull()
      expect(isSafeSameOriginNavigationPath('http://localhost:3000/api/auth/signin?csrf=true', 'http://localhost:3000')).toBeNull()
      expect(isSafeSameOriginNavigationPath('/dashboard?error=SessionRequired', 'http://localhost:3000')).toBeNull()
    })

    it('preserves another account drafts when completing a stale sign-out with preserveOtherScopes', () => {
      const scopeA = hashAccountScope('google', 'user-a')
      const scopeB = hashAccountScope('google', 'user-b')
      const storeMap = new Map<string, string>([
        [getScopedStorageKey(scopeA)!, '{"a":1}'],
        [getScopedDraftKey(scopeA)!, '{"a":2}'],
        [getScopedStorageKey(scopeB)!, '{"b":"keep"}'],
        [getScopedDraftKey(scopeB)!, '{"b":"draft-keep"}'],
      ])
      const fakeStorage = {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storeMap.set(k, v) },
        removeItem: (k: string) => { storeMap.delete(k) },
        clear: () => { storeMap.clear() },
        key: (i: number) => Array.from(storeMap.keys())[i] ?? null,
        get length() { return storeMap.size },
      } as Storage
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: { localStorage: fakeStorage },
      })

      resetClientDraftsForSignOut(() => {
        throw new Error('Must not reset newer session in-memory store')
      }, 'tag_old_a', { preserveOtherScopes: true, targetScope: scopeA })

      expect(isClientSessionTagRevoked('tag_old_a')).toBe(true)
      expect(storeMap.get(getScopedStorageKey(scopeA)!)).toBeUndefined()
      expect(storeMap.get(getScopedDraftKey(scopeA)!)).toBeUndefined()
      expect(storeMap.get(getScopedStorageKey(scopeB)!)).toBe('{"b":"keep"}')
      expect(storeMap.get(getScopedDraftKey(scopeB)!)).toBe('{"b":"draft-keep"}')
    })
  })

  describe('Tasks 1, 2 & 4 — Publication identity, partial unique index, replay & email quota integrity', () => {
    it('generates strong CSPRNG identities, rejects missing crypto, and validates strict indexes', () => {
      expect(createDraftCreationId()).toMatch(/^cr_[a-f0-9]{48}$/)
      expect(createAnonymousPublishCapability()).toMatch(/^ap_[a-f0-9]{64}$/)
      expect(createDraftPresentationSalt()).toMatch(/^[a-f0-9]{24}$/)

      const origCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        writable: true,
        value: undefined,
      })
      try {
        expect(() => createDraftCreationId()).toThrow(/Secure random/)
        expect(() => createAnonymousPublishCapability()).toThrow(/Secure random/)
        expect(() => createDraftPresentationSalt()).toThrow(/Secure random/)
      } finally {
        if (origCrypto) {
          Object.defineProperty(globalThis, 'crypto', origCrypto)
        }
      }

      expect(isValidPublicationIdempotencyIndex(VALID_INDEX)).toBe(true)
      expect(isValidPublicationIdempotencyIndex({ ...VALID_INDEX, name: 'wrong_name' })).toBe(false)
      expect(isValidPublicationIdempotencyIndex({ ...VALID_INDEX, unique: false })).toBe(false)
      expect(isValidPublicationIdempotencyIndex({ ...VALID_INDEX, sparse: true })).toBe(false)
      expect(isValidPublicationIdempotencyIndex({ ...VALID_INDEX, hidden: true })).toBe(false)
      expect(isValidPublicationIdempotencyIndex({ ...VALID_INDEX, expireAfterSeconds: 60 })).toBe(false)
      expect(
        isValidPublicationIdempotencyIndex({
          ...VALID_INDEX,
          collation: { locale: 'en', strength: 2 },
        })
      ).toBe(false)
      expect(
        isValidPublicationIdempotencyIndex({
          ...VALID_INDEX,
          key: { 'idempotency.creationId': 1, 'idempotency.ownerScope': 1 },
        })
      ).toBe(false)
      expect(
        isValidPublicationIdempotencyIndex({
          ...VALID_INDEX,
          partialFilterExpression: {
            'idempotency.ownerScope': { $type: 'string' },
            'idempotency.creationId': { $type: 'string' },
            isArchived: false,
          },
        })
      ).toBe(false)

      expect(isValidUniqueUrlIndex(VALID_UNIQUE_URL_INDEX)).toBe(true)
      expect(isValidUniqueUrlIndex({ ...VALID_UNIQUE_URL_INDEX, unique: false })).toBe(false)
      expect(isValidUniqueUrlIndex({ ...VALID_UNIQUE_URL_INDEX, name: 'other_slug_idx' })).toBe(false)
      expect(
        isValidUniqueUrlIndex({
          ...VALID_UNIQUE_URL_INDEX,
          partialFilterExpression: { isArchived: false },
        })
      ).toBe(false)
      expect(
        isValidUniqueUrlIndex({
          ...VALID_UNIQUE_URL_INDEX,
          collation: { locale: 'en', strength: 1 },
        })
      ).toBe(false)
    })

    it('rejects direct POST /api/wishblooms omitting creationId without writing (no legacy fallback)', async () => {
      mockSession = null
      const req = new Request('http://localhost:3000/api/wishblooms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost:3000',
        },
        body: JSON.stringify(makeSamplePayload('Missing CreationId')),
      })
      const res = await createWishBloomRoute(req)
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('INVALID_CREATION_ID')
      expect(wishbloomDocs).toHaveLength(0)
    })

    it('fails closed (503) on cold, warm missing-index, missing uniqueUrl_1, malformed, or outage conditions', async () => {
      // Warm check: succeed first, then drop index WITHOUT resetting any cache -> MUST immediately fail closed
      const warmOk = await publishWishBloomIdempotently({
        data: makeSamplePayload('Warm OK'),
        owner: OWNER_A,
        createdVia: 'direct',
        creationId: createDraftCreationId(),
      })
      expect(warmOk.ok).toBe(true)
      expect(wishbloomDocs).toHaveLength(1)

      mockIndexes = [VALID_UNIQUE_URL_INDEX] // drop idempotency index on warm server
      const warmMissingIdem = await publishWishBloomIdempotently({
        data: makeSamplePayload('Warm Missing Idem'),
        owner: OWNER_A,
        createdVia: 'direct',
        creationId: createDraftCreationId(),
      })
      expect(warmMissingIdem.ok).toBe(false)
      if (!warmMissingIdem.ok) {
        expect(warmMissingIdem.status).toBe(503)
        expect(warmMissingIdem.code).toBe('PUBLICATION_IDEMPOTENCY_UNAVAILABLE')
      }
      expect(wishbloomDocs).toHaveLength(1)

      mockIndexes = [VALID_INDEX] // missing uniqueUrl_1 index
      const missingSlugIdx = await publishWishBloomIdempotently({
        data: makeSamplePayload('Missing Slug Idx'),
        owner: OWNER_A,
        createdVia: 'direct',
        creationId: createDraftCreationId(),
      })
      expect(missingSlugIdx.ok).toBe(false)
      if (!missingSlugIdx.ok) expect(missingSlugIdx.status).toBe(503)
      expect(wishbloomDocs).toHaveLength(1)

      throwIndexError = true
      const r2 = await publishWishBloomIdempotently({
        data: makeSamplePayload(),
        owner: OWNER_A,
        createdVia: 'direct',
        creationId: createDraftCreationId(),
      })
      expect(r2.ok).toBe(false)
      if (!r2.ok) expect(r2.status).toBe(503)
      expect(wishbloomDocs).toHaveLength(1)
    })

    it('rejects anonymous idempotent publish without valid 256-bit capability', async () => {
      const r = await publishWishBloomIdempotently({
        data: makeSamplePayload(),
        owner: null,
        createdVia: 'direct',
        creationId: createDraftCreationId(),
        creationCapability: 'weak-token',
      })
      expect(r.ok).toBe(false)
      if (!r.ok) {
        expect(r.status).toBe(400)
        expect(r.code).toBe('PUBLICATION_CAPABILITY_REQUIRED')
      }
      expect(wishbloomDocs).toHaveLength(0)
    })

    it('replays identical creation with 200, replayed=true, same ID/date/emailCapabilityJti/iat, and rejects conflicts (409)', async () => {
      const cid = createDraftCreationId()
      const payload = makeSamplePayload('Aria')

      const first = await publishWishBloomIdempotently({
        data: payload,
        owner: OWNER_A,
        createdVia: 'direct',
        creationId: cid,
      })
      expect(first.ok).toBe(true)
      if (!first.ok) throw new Error('expected ok')
      expect(first.status).toBe(201)
      expect(first.replayed).toBe(false)
      const firstToken = decodeTokenPayload(first.wishbloom.emailCapabilityToken)

      // Sequential replay returns exact same publication and capability jti/iat/exp
      const replay = await publishWishBloomIdempotently({
        data: payload,
        owner: OWNER_A,
        createdVia: 'draft',
        creationId: cid,
      })
      expect(replay.ok).toBe(true)
      if (!replay.ok) throw new Error('expected ok')
      expect(replay.status).toBe(200)
      expect(replay.replayed).toBe(true)
      expect(replay.wishbloom.id).toBe(first.wishbloom.id)
      expect(replay.wishbloom.uniqueUrl).toBe(first.wishbloom.uniqueUrl)
      expect(new Date(replay.wishbloom.createdDate).toISOString()).toBe(
        new Date(first.wishbloom.createdDate).toISOString()
      )
      const replayToken = decodeTokenPayload(replay.wishbloom.emailCapabilityToken)
      expect(replayToken.jti).toBe(firstToken.jti)
      expect(replayToken.iat).toBe(firstToken.iat)
      expect(replayToken.exp).toBe(firstToken.exp)
      expect(wishbloomDocs).toHaveLength(1)

      // Conflicting payload reuse returns 409 without leaking slug/id/capability
      const conflict = await publishWishBloomIdempotently({
        data: makeSamplePayload('Different Recipient'),
        owner: OWNER_A,
        createdVia: 'direct',
        creationId: cid,
      })
      expect(conflict.ok).toBe(false)
      if (!conflict.ok) {
        expect(conflict.status).toBe(409)
        expect(conflict.code).toBe('PUBLICATION_IDEMPOTENCY_CONFLICT')
        expect(JSON.stringify(conflict)).not.toContain(first.wishbloom.uniqueUrl)
        expect(JSON.stringify(conflict)).not.toContain(first.wishbloom.id)
      }

      // Cross-account isolation: User B reusing User A's creationId creates User B's own publication
      const otherOwner = await publishWishBloomIdempotently({
        data: makeSamplePayload('Aria'),
        owner: OWNER_B,
        createdVia: 'direct',
        creationId: cid,
      })
      expect(otherOwner.ok).toBe(true)
      if (!otherOwner.ok) throw new Error('expected ok')
      expect(otherOwner.status).toBe(201)
      expect(otherOwner.wishbloom.id).not.toBe(first.wishbloom.id)
      expect(otherOwner.wishbloom.uniqueUrl).not.toBe(first.wishbloom.uniqueUrl)
      expect(wishbloomDocs).toHaveLength(2)

      // Archived replay fails closed (409) with no resurrection or slug/token disclosure
      wishbloomDocs[0].isArchived = true
      const archivedReplay = await publishWishBloomIdempotently({
        data: payload,
        owner: OWNER_A,
        createdVia: 'direct',
        creationId: cid,
      })
      expect(archivedReplay.ok).toBe(false)
      if (!archivedReplay.ok) {
        expect(archivedReplay.status).toBe(409)
        expect(archivedReplay.code).toBe('PUBLICATION_ARCHIVED')
        expect(JSON.stringify(archivedReplay)).not.toContain(first.wishbloom.uniqueUrl)
      }

      // Public and dashboard serializers strip all internal idempotency fields
      const rawDoc = wishbloomDocs[0]
      const pubDto = serializePublicWishBloom(rawDoc as Record<string, never>)
      const dashDto = serializeDashboardWishBloom(rawDoc as Record<string, never>, OWNER_A.ownerKey)
      expect('idempotency' in pubDto).toBe(false)
      expect('idempotency' in dashDto).toBe(false)
      expect(JSON.stringify(pubDto)).not.toContain(String((rawDoc.idempotency as { payloadFingerprint: string }).payloadFingerprint))
      expect(JSON.stringify(pubDto)).not.toContain(firstToken.jti)
    })

    it('distinguishes uniqueUrl E11000 retry from idempotency E11000 winner replay', async () => {
      const cid1 = createDraftCreationId()
      injectDuplicateUniqueUrlOnce = true
      const slugRetryOk = await publishWishBloomIdempotently({
        data: makeSamplePayload('Slug Retry'),
        owner: OWNER_A,
        createdVia: 'direct',
        creationId: cid1,
      })
      expect(slugRetryOk.ok).toBe(true)
      if (!slugRetryOk.ok) throw new Error('expected ok')
      expect(slugRetryOk.status).toBe(201)
      expect(slugRetryOk.replayed).toBe(false)

      const cid2 = createDraftCreationId()
      const payload = makeSamplePayload('Race Winner')
      const scope = derivePublicationOwnerScope({ owner: OWNER_A })
      if (!scope.ok) throw new Error('expected ok')
      injectIdempotencyRaceWinner = {
        _id: 'eeeeeeeeeeeeeeeeeeeeeeee',
        uniqueUrl: 'winnerSlug1',
        createdDate: new Date('2026-12-19T00:00:00.000Z'),
        ownership: { type: 'authenticated', ownerKey: OWNER_A.ownerKey, createdVia: 'direct' },
        isArchived: false,
        idempotency: {
          ownerScope: scope.ownerScope,
          creationId: cid2,
          payloadFingerprint: computePublicationPayloadFingerprint(payload),
          emailCapabilityJti: 'winner_jti_123456',
          finalizedAt: new Date('2026-12-19T00:00:00.000Z'),
        },
      }
      const raceLoser = await publishWishBloomIdempotently({
        data: payload,
        owner: OWNER_A,
        createdVia: 'draft',
        creationId: cid2,
      })
      expect(raceLoser.ok).toBe(true)
      if (!raceLoser.ok) throw new Error('expected ok')
      expect(raceLoser.status).toBe(200)
      expect(raceLoser.replayed).toBe(true)
      expect(raceLoser.wishbloom.uniqueUrl).toBe('winnerSlug1')
      expect(decodeTokenPayload(raceLoser.wishbloom.emailCapabilityToken).jti).toBe('winner_jti_123456')

      expect(
        classifyMongoDuplicateKeyError({ code: 11000, keyPattern: { uniqueUrl: 1 } })
      ).toBe('uniqueUrl')
      expect(
        classifyMongoDuplicateKeyError({
          code: 11000,
          keyPattern: { 'idempotency.ownerScope': 1, 'idempotency.creationId': 1 },
        })
      ).toBe('idempotency')
    })
  })

  describe('Task 3 — Draft publication recovery & revision fencing', () => {
    it('reconciles crash-interrupted draft, preserves newer edits, and replays after draft removal', async () => {
      const draftId = '111111111111111111111111'
      const cid = createDraftCreationId()
      const payload = makeSamplePayload('Draft Book')
      mockSession = {
        user: { id: 'user-a', provider: 'google', name: 'Maya', email: 'maya@example.com' },
      }

      draftDocs.push({
        _id: draftId,
        userId: 'maya@example.com',
        ownership: {
          type: 'authenticated',
          ownerKey: OWNER_A.ownerKey,
          provider: 'google',
          accountId: 'user-a',
          verifiedAt: new Date(),
        },
        creationId: cid,
        revision: 2,
        publishState: 'publishing',
        publishAttemptId: 'stale-crashed-attempt',
        publishAttemptAt: new Date(Date.now() - 120_000),
        payload,
      })

      // Simulate server crash right after WishBloom.create succeeded before Draft was deleted
      wishbloomDocs.push({
        _id: '222222222222222222222222',
        uniqueUrl: 'crashedPub1',
        createdDate: new Date('2026-12-19T00:00:00.000Z'),
        ownership: { type: 'authenticated', ownerKey: OWNER_A.ownerKey, createdVia: 'draft' },
        isArchived: false,
        idempotency: {
          ownerScope: `auth:${OWNER_A.ownerKey}`,
          creationId: cid,
          payloadFingerprint: computePublicationPayloadFingerprint(payload),
          sourceDraftId: draftId,
          emailCapabilityJti: 'crash_jti_abcdef',
          finalizedAt: new Date('2026-12-19T00:00:00.000Z'),
        },
      })

      const req = new Request(`http://localhost:3000/api/drafts/${draftId}/publish`, {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000' },
      })
      const recovered = await publishDraftRoute(req, { params: Promise.resolve({ id: draftId }) })
      expect(recovered.status).toBe(200)
      const recoveredBody = await recovered.json()
      expect(recoveredBody.replayed).toBe(true)
      expect(recoveredBody.wishbloom.uniqueUrl).toBe('crashedPub1')
      expect(draftDocs).toHaveLength(0)

      // Retry after draft removal still replays the original publication without duplicating
      const afterRemoval = await publishDraftRoute(req, { params: Promise.resolve({ id: draftId }) })
      expect(afterRemoval.status).toBe(200)
      const afterRemovalBody = await afterRemoval.json()
      expect(afterRemovalBody.replayed).toBe(true)
      expect(afterRemovalBody.wishbloom.uniqueUrl).toBe('crashedPub1')
      expect(decodeTokenPayload(afterRemovalBody.wishbloom.emailCapabilityToken).jti).toBe('crash_jti_abcdef')
      expect(wishbloomDocs).toHaveLength(1)
    })

    it('durably links sourceDraftId onto a direct-won WishBloom before deleting draft, and preserves same-scope drafts on overlapping sign-out', async () => {
      const draftId = '444444444444444444444444'
      const cid = createDraftCreationId()
      const payload = makeSamplePayload('Direct Won First')
      mockSession = {
        user: { id: 'user-a', provider: 'google', name: 'Maya', email: 'maya@example.com' },
      }

      const direct = await publishWishBloomIdempotently({
        data: payload,
        owner: OWNER_A,
        createdVia: 'direct',
        creationId: cid,
      })
      expect(direct.ok).toBe(true)
      if (!direct.ok) throw new Error('expected ok')
      expect((wishbloomDocs[0].idempotency as { sourceDraftId?: string }).sourceDraftId).toBeUndefined()

      draftDocs.push({
        _id: draftId,
        userId: 'maya@example.com',
        ownership: {
          type: 'authenticated',
          ownerKey: OWNER_A.ownerKey,
          provider: 'google',
          accountId: 'user-a',
          verifiedAt: new Date(),
        },
        creationId: cid,
        revision: 1,
        publishState: 'idle',
        payload,
      })

      const req = new Request(`http://localhost:3000/api/drafts/${draftId}/publish`, {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000' },
      })
      const draftFinalize = await publishDraftRoute(req, { params: Promise.resolve({ id: draftId }) })
      expect(draftFinalize.status).toBe(200)
      expect((wishbloomDocs[0].idempotency as { sourceDraftId?: string }).sourceDraftId).toBe(draftId)
      expect(draftDocs).toHaveLength(0)

      // Retry after draft removal MUST resolve via durable sourceDraftId link!
      const postDeleteRetry = await publishDraftRoute(req, { params: Promise.resolve({ id: draftId }) })
      expect(postDeleteRetry.status).toBe(200)
      const body = await postDeleteRetry.json()
      expect(body.replayed).toBe(true)
      expect(body.wishbloom.id).toBe(direct.wishbloom.id)
      expect(body.wishbloom.uniqueUrl).toBe(direct.wishbloom.uniqueUrl)

      // Confirm helper rejects linking a different owner
      const crossLink = await persistDraftAssociationOnWishBloom({
        owner: OWNER_B,
        wishbloomId: direct.wishbloom.id,
        draftId: '555555555555555555555555',
      })
      expect(crossLink.ok).toBe(false)

      // Confirm same-scope overlapping sign-out preserves targetScope drafts too
      const scopeA = hashAccountScope('google', 'user-a')
      const storeMap = new Map<string, string>([[getScopedDraftKey(scopeA)!, '{"fresh":true}']])
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
          localStorage: {
            getItem: (k: string) => storeMap.get(k) ?? null,
            setItem: (k: string, v: string) => { storeMap.set(k, v) },
            removeItem: (k: string) => { storeMap.delete(k) },
            clear: () => { storeMap.clear() },
            key: (i: number) => Array.from(storeMap.keys())[i] ?? null,
            get length() { return storeMap.size },
          },
        },
      })
      resetClientDraftsForSignOut(() => undefined, 'tag_a_old_123456', {
        preserveOtherScopes: true,
        preserveTargetScope: true,
        targetScope: scopeA,
      })
      expect(isClientSessionTagRevoked('tag_a_old_123456')).toBe(true)
      expect(storeMap.get(getScopedDraftKey(scopeA)!)).toBe('{"fresh":true}')

      // Verify executeVerifiedSignOut sends expectedSessionTag and surfaces 409 SESSION_CHANGED
      const signoutFetch = jest.fn(
        async () =>
          new Response(JSON.stringify({ success: false, code: 'SESSION_CHANGED', error: 'Session changed' }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          })
      )
      const changed = await executeVerifiedSignOut({
        baseOrigin: 'http://localhost:3000',
        expectedSessionTag: '0123456789abcdef',
        getCsrfToken: async () => 'csrf-ok',
        fetchImpl: signoutFetch as unknown as typeof fetch,
      })
      expect(changed).toEqual({
        ok: false,
        code: 'SESSION_CHANGED',
        status: 409,
        error: 'Session changed',
      })
      expect(String((signoutFetch.mock.calls[0] as unknown as [string, RequestInit])[1].body)).toContain(
        'expectedSessionTag=0123456789abcdef'
      )
    })

    it('rejects draft publish cleanly when index check fails and preserves draft intact', async () => {
      const draftId = '333333333333333333333333'
      mockSession = {
        user: { id: 'user-a', provider: 'google', name: 'Maya', email: 'maya@example.com' },
      }
      draftDocs.push({
        _id: draftId,
        userId: 'maya@example.com',
        ownership: {
          type: 'authenticated',
          ownerKey: OWNER_A.ownerKey,
          provider: 'google',
          accountId: 'user-a',
          verifiedAt: new Date(),
        },
        creationId: createDraftCreationId(),
        revision: 1,
        publishState: 'idle',
        payload: makeSamplePayload('Safe Draft'),
      })

      mockIndexes = []
      const req = new Request(`http://localhost:3000/api/drafts/${draftId}/publish`, {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000' },
      })
      const res = await publishDraftRoute(req, { params: Promise.resolve({ id: draftId }) })
      expect(res.status).toBe(503)
      expect(draftDocs).toHaveLength(1)
      expect(wishbloomDocs).toHaveLength(0)
    })

    it('rejects postRaceByDraft when draft content changed after prior publish and fences attemptId/publishedRevision', async () => {
      const draftId = '444444444444444444444444'
      const origPayload = makeSamplePayload('Rev1 Published')
      const editedPayload = makeSamplePayload('Rev2 Edited')
      mockSession = {
        user: { id: 'user-a', provider: 'google', name: 'Maya', email: 'maya@example.com' },
      }
      wishbloomDocs.push({
        _id: 'wb-rev1-race',
        uniqueUrl: 'rev1slug99',
        createdDate: new Date('2026-01-01T00:00:00.000Z'),
        ownership: {
          type: 'authenticated',
          ownerKey: OWNER_A.ownerKey,
          provider: 'google',
          accountId: 'user-a',
        },
        isArchived: false,
        idempotency: {
          ownerScope: `auth:${OWNER_A.ownerKey}`,
          creationId: createDraftCreationId(),
          payloadFingerprint: computePublicationPayloadFingerprint(origPayload),
          sourceDraftId: draftId,
          emailCapabilityJti: 'jti_rev1_fixed',
          finalizedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      })
      draftDocs.push({
        _id: draftId,
        userId: 'maya@example.com',
        ownership: {
          type: 'authenticated',
          ownerKey: OWNER_A.ownerKey,
          provider: 'google',
          accountId: 'user-a',
          verifiedAt: new Date(),
        },
        creationId: createDraftCreationId(),
        revision: 2,
        publishState: 'publishing',
        publishAttemptId: 'newer-active-attempt',
        publishAttemptAt: new Date(),
        publishedRevision: 2,
        payload: editedPayload,
      })

      const req = new Request(`http://localhost:3000/api/drafts/${draftId}/publish`, {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000' },
      })
      const res = await publishDraftRoute(req, { params: Promise.resolve({ id: draftId }) })
      const bodyText = await res.text()
      expect(res.status).toBe(409)
      expect(bodyText).toContain('PUBLICATION_IDEMPOTENCY_CONFLICT')
      expect(bodyText).not.toContain('rev1slug99')
      expect(draftDocs).toHaveLength(1)
      expect(draftDocs[0].publishAttemptId).toBe('newer-active-attempt')
      expect(draftDocs[0].publishedRevision).toBe(2)

      // Also verify crash-recovery fast path does NOT delete or overwrite an active lease
      draftDocs[0].creationId = wishbloomDocs[0].idempotency
        ? (wishbloomDocs[0].idempotency as { creationId: string }).creationId
        : ''
      draftDocs[0].payload = origPayload
      const activeLeaseReq = new Request(`http://localhost:3000/api/drafts/${draftId}/publish`, {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000' },
      })
      const activeLeaseRes = await publishDraftRoute(activeLeaseReq, {
        params: Promise.resolve({ id: draftId }),
      })
      expect(activeLeaseRes.status).toBe(200)
      expect(draftDocs).toHaveLength(1)
      expect(draftDocs[0].publishAttemptId).toBe('newer-active-attempt')
      expect(draftDocs[0].publishedRevision).toBe(2)
    })

    it('keeps useWishBloomStore usable and resetStore non-throwing when Web Crypto is unavailable', () => {
      const origCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        writable: true,
        value: undefined,
      })

      try {
        let storeModule: typeof import('@/store/useWishBloomStore') | null = null
        jest.isolateModules(() => {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          storeModule = require('@/store/useWishBloomStore')
        })
        const store = storeModule!.default.getState()
        expect(store.creationId).toBe('')
        expect(store.anonymousPublishCapability).toBe('')
        expect(store.presentationSalt).toBe('')
        expect(store.cryptoError).toBeTruthy()

        // loadDraftSnapshot preserves draft content without throwing
        store.loadDraftSnapshot({
          recipientName: 'Preserved Recipient',
          introMessage: 'Kept safe without crypto',
          markDirty: true,
        })
        expect(storeModule!.default.getState().recipientName).toBe('Preserved Recipient')
        expect(storeModule!.default.getState().cryptoError).toBeTruthy()

        // detachCloudDraftIdentity refuses to wipe existing draft identity on crypto failure
        storeModule!.default.setState({ draftId: 'draft-keep', creationId: 'cr_keep_123456', cloudRevision: 3 })
        storeModule!.default.getState().detachCloudDraftIdentity()
        expect(storeModule!.default.getState().draftId).toBe('draft-keep')
        expect(storeModule!.default.getState().creationId).toBe('cr_keep_123456')

        // resetStore MUST NOT throw so sign-out cleanup always finishes
        expect(() => storeModule!.default.getState().resetStore()).not.toThrow()
        expect(storeModule!.default.getState().recipientName).toBe('')
        expect(storeModule!.default.getState().cryptoError).toBeTruthy()

        // Stage 1C-R3 Task 2: empty presentationSalt must NEVER fall back to 'default-salt'
        expect(toOpaqueDraftContributorId('raw-google-user-42', '')).toBeUndefined()
        expect(toOpaqueDraftContributorId('contrib_0123456789abcdef', '')).toBe(
          'contrib_0123456789abcdef'
        )
        const sanitizedNoSalt = sanitizeDraftForLocalStorage({
          recipientName: 'Preserved Draft',
          presentationSalt: '',
          createdBy: { id: 'raw-google-user-42', name: 'Maya', email: 'maya@example.com', contributionCount: 1 },
          memories: [
            {
              id: 'm1',
              contributor: { id: 'raw-google-user-99', name: 'Riya', email: 'riya@example.com', contributionCount: 1 },
            },
            {
              id: 'm2',
              contributor: { id: 'contrib_0123456789abcdef', name: 'Existing Opaque', contributionCount: 2 },
            },
          ],
          messages: [],
        })
        expect(sanitizedNoSalt.presentationSalt).toBe('')
        expect((sanitizedNoSalt.createdBy as { id?: string; name?: string; email?: string }).id).toBeUndefined()
        expect((sanitizedNoSalt.createdBy as { id?: string; name?: string; email?: string }).email).toBeUndefined()
        expect((sanitizedNoSalt.createdBy as { name?: string }).name).toBe('Maya')
        expect((sanitizedNoSalt.memories[0].contributor as { id?: string; name?: string }).id).toBeUndefined()
        expect((sanitizedNoSalt.memories[0].contributor as { name?: string }).name).toBe('Riya')
        expect((sanitizedNoSalt.memories[1].contributor as { id?: string }).id).toBe(
          'contrib_0123456789abcdef'
        )
      } finally {
        if (origCrypto) {
          Object.defineProperty(globalThis, 'crypto', origCrypto)
        } else {
          delete (globalThis as { crypto?: unknown }).crypto
        }
      }
    })
  })
})
