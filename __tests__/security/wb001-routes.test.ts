import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import mongoose from 'mongoose'
import type { Session } from 'next-auth'

// ---------------------------------------------------------------------------
// Safe in-memory MongoDB + Draft store (NEVER touches Atlas / production DB)
// ---------------------------------------------------------------------------

type DocRecord = Record<string, unknown>

const wishbloomDocs: DocRecord[] = []
const draftDocs: DocRecord[] = []
let currentSession: Session | null = null
let nanoidCounter = 0

function deepClone<T>(val: T): T {
  if (val === null || val === undefined) return val
  if (val instanceof Date) return new Date(val.getTime()) as unknown as T
  if (val instanceof mongoose.Types.ObjectId) {
    return new mongoose.Types.ObjectId(val.toHexString()) as unknown as T
  }
  if (Array.isArray(val)) {
    return val.map((item) => deepClone(item)) as unknown as T
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = deepClone(v)
    }
    return out as T
  }
  return val
}

function getByPath(obj: unknown, path: string): unknown {
  const parts = path.split('.')
  let cur: unknown = obj
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return undefined
    }
    if (Array.isArray(cur)) {
      const idx = Number.parseInt(part, 10)
      if (Number.isNaN(idx)) return undefined
      cur = cur[idx]
    } else {
      cur = (cur as Record<string, unknown>)[part]
    }
  }
  return cur
}

function setByPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.')
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]
    const next = cur[key]
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      cur[key] = {}
    }
    cur = cur[key] as Record<string, unknown>
  }
  cur[parts[parts.length - 1]] = deepClone(value)
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a instanceof mongoose.Types.ObjectId || b instanceof mongoose.Types.ObjectId) {
    return String(a) === String(b)
  }
  return a === b
}

function matchesFilter(doc: DocRecord, filter: Record<string, unknown>): boolean {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$and') {
      if (!Array.isArray(condition)) return false
      if (!condition.every((sub) => matchesFilter(doc, sub as Record<string, unknown>))) {
        return false
      }
      continue
    }
    if (key === '$or') {
      if (!Array.isArray(condition)) return false
      const anyMatched = condition.some((sub) =>
        matchesFilter(doc, sub as Record<string, unknown>)
      )
      if (!anyMatched) return false
      continue
    }

    const actual = getByPath(doc, key)

    if (
      condition !== null &&
      typeof condition === 'object' &&
      !(condition instanceof Date) &&
      !(condition instanceof mongoose.Types.ObjectId) &&
      !Array.isArray(condition)
    ) {
      const ops = condition as Record<string, unknown>
      if ('$ne' in ops) {
        if (valuesEqual(actual, ops.$ne)) return false
      }
      if ('$exists' in ops) {
        const exists = actual !== undefined
        if (Boolean(ops.$exists) !== exists) return false
      }
      if (!('$ne' in ops) && !('$exists' in ops)) {
        if (!valuesEqual(actual, condition)) return false
      }
    } else {
      if (!valuesEqual(actual, condition)) return false
    }
  }
  return true
}

function applyProjection(doc: DocRecord, projectionSpec?: unknown): DocRecord {
  const out = deepClone(doc)
  if (!projectionSpec) return out

  if (typeof projectionSpec === 'string') {
    const tokens = projectionSpec.trim().split(/\s+/).filter(Boolean)
    const excludeId = tokens.includes('-_id')
    const includes = tokens.filter((t) => !t.startsWith('-'))
    if (includes.length > 0) {
      const projected: DocRecord = {}
      if (!excludeId && '_id' in out) {
        projected._id = out._id
      }
      for (const path of includes) {
        const val = getByPath(out, path)
        if (val !== undefined) {
          setByPath(projected, path, val)
        }
      }
      return projected
    }
    if (excludeId) {
      delete out._id
    }
    return out
  }

  if (typeof projectionSpec === 'object') {
    const entries = Object.entries(projectionSpec as Record<string, number>)
    const positiveKeys = entries.filter(([, v]) => v === 1).map(([k]) => k)
    if (positiveKeys.length > 0) {
      const projected: DocRecord = {}
      for (const k of positiveKeys) {
        if (k in out) projected[k] = out[k]
      }
      return projected
    }
  }

  return out
}

function applyUpdate(doc: DocRecord, update: Record<string, unknown>): void {
  if (update.$set && typeof update.$set === 'object') {
    for (const [k, v] of Object.entries(update.$set as Record<string, unknown>)) {
      setByPath(doc, k, v)
    }
  }
  if (update.$inc && typeof update.$inc === 'object') {
    for (const [k, v] of Object.entries(update.$inc as Record<string, number>)) {
      const cur = Number(getByPath(doc, k) || 0)
      setByPath(doc, k, cur + v)
    }
  }
  if (update.$push && typeof update.$push === 'object') {
    for (const [k, v] of Object.entries(update.$push as Record<string, unknown>)) {
      const arr = getByPath(doc, k)
      if (Array.isArray(arr)) {
        arr.push(deepClone(v))
      } else {
        setByPath(doc, k, [deepClone(v)])
      }
    }
  }
}

function makeQuery<T>(resolver: (projection?: unknown) => T) {
  let projectionSpec: unknown = undefined
  let sortSpec: Record<string, number> | null = null
  let skipCount = 0
  let limitCount: number | null = null

  const execute = () => {
    const res = resolver(projectionSpec)
    if (Array.isArray(res)) {
      let arr = [...res]
      if (sortSpec) {
        const entries = Object.entries(sortSpec)
        arr.sort((a, b) => {
          for (const [field, dir] of entries) {
            const va = getByPath(a, field)
            const vb = getByPath(b, field)
            const ta = va instanceof Date ? va.getTime() : String(va ?? '')
            const tb = vb instanceof Date ? vb.getTime() : String(vb ?? '')
            if (ta < tb) return dir >= 0 ? -1 : 1
            if (ta > tb) return dir >= 0 ? 1 : -1
          }
          return 0
        })
      }
      if (skipCount > 0) arr = arr.slice(skipCount)
      if (limitCount !== null) arr = arr.slice(0, limitCount)
      return arr
    }
    return res
  }

  const query = {
    select(spec: unknown) {
      projectionSpec = spec
      return query
    },
    sort(spec: Record<string, number>) {
      sortSpec = spec
      return query
    },
    skip(n: number) {
      skipCount = n
      return query
    },
    limit(n: number) {
      limitCount = n
      return query
    },
    lean() {
      return query
    },
    async exec() {
      return execute()
    },
    then(onFulfilled: (val: unknown) => unknown, onRejected?: (err: unknown) => unknown) {
      return Promise.resolve().then(() => execute()).then(onFulfilled, onRejected)
    },
  }
  return query
}

function createCollectionMock(store: DocRecord[]) {
  return {
    collection: {
      async indexes() {
        return [
          {
            name: 'uniqueUrl_1',
            unique: true,
            key: { uniqueUrl: 1 },
          },
          {
            name: 'wishbloom_idempotency_owner_creation_unique',
            unique: true,
            key: { 'idempotency.ownerScope': 1, 'idempotency.creationId': 1 },
            partialFilterExpression: {
              'idempotency.ownerScope': { $type: 'string' },
              'idempotency.creationId': { $type: 'string' },
            },
          },
        ]
      },
    },
    async exists(filter: Record<string, unknown>) {
      const match = store.find((d) => matchesFilter(d, filter))
      return match ? { _id: match._id } : null
    },
    async countDocuments(filter: Record<string, unknown> = {}) {
      return store.filter((d) => matchesFilter(d, filter)).length
    },
    async create(data: DocRecord) {
      const doc: DocRecord = {
        ...deepClone(data),
        _id: data._id || new mongoose.Types.ObjectId(),
        createdDate: data.createdDate || new Date(),
        createdAt: data.createdAt || new Date(),
        updatedAt: new Date(),
      }
      store.push(doc)
      return deepClone(doc)
    },
    find(filter: Record<string, unknown> = {}) {
      return makeQuery((proj) =>
        store.filter((d) => matchesFilter(d, filter)).map((d) => applyProjection(d, proj))
      )
    },
    findOne(filter: Record<string, unknown> = {}) {
      return makeQuery((proj) => {
        const found = store.find((d) => matchesFilter(d, filter))
        return found ? applyProjection(found, proj) : null
      })
    },
    findById(id: string) {
      return makeQuery((proj) => {
        const found = store.find((d) => String(d._id) === String(id))
        return found ? applyProjection(found, proj) : null
      })
    },
    findOneAndUpdate(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: { new?: boolean; returnDocument?: 'before' | 'after'; projection?: unknown }
    ) {
      return makeQuery((proj) => {
        const idx = store.findIndex((d) => matchesFilter(d, filter))
        if (idx === -1) return null
        const target = store[idx]
        const before = deepClone(target)
        applyUpdate(target, update)
        const resultDoc = options?.returnDocument === 'after' || options?.new ? target : before
        return applyProjection(resultDoc, proj ?? options?.projection)
      })
    },
    findOneAndDelete(filter: Record<string, unknown>) {
      return makeQuery((proj) => {
        const idx = store.findIndex((d) => matchesFilter(d, filter))
        if (idx === -1) return null
        const [removed] = store.splice(idx, 1)
        return applyProjection(removed, proj)
      })
    },
    updateOne(filter: Record<string, unknown>, update: Record<string, unknown>) {
      return makeQuery(() => {
        const idx = store.findIndex((d) => matchesFilter(d, filter))
        if (idx === -1) return { matchedCount: 0, modifiedCount: 0 }
        applyUpdate(store[idx], update)
        return { matchedCount: 1, modifiedCount: 1 }
      })
    },
  }
}

jest.mock('@/lib/env', () => ({
  __esModule: true,
  env: {
    MONGODB_URI: 'mongodb://localhost/wb001-unit-mock',
    DB_NAME: 'wishbloom',
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: 'test-key',
    CLOUDINARY_API_SECRET: 'test-secret',
    BREVO_API_KEY: 'test-brevo',
    BREVO_SENDER_EMAIL: 'noreply@example.com',
    BREVO_SENDER_NAME: 'WishBloom',
    NEXTAUTH_SECRET: 'test-nextauth-secret-at-least-32-chars-long',
    NEXTAUTH_URL: 'https://wishblooms.in',
    ALLOWED_ORIGINS: 'https://wishblooms.in',
    NEXT_PUBLIC_BASE_URL: 'https://wishblooms.in',
    NODE_ENV: 'test',
  },
  getEnv: () => ({
    MONGODB_URI: 'mongodb://localhost/wb001-unit-mock',
    DB_NAME: 'wishbloom',
    NEXT_PUBLIC_BASE_URL: 'https://wishblooms.in',
    NODE_ENV: 'test',
  }),
}))

jest.mock('@/lib/logger', () => ({
  __esModule: true,
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}))

jest.mock('nanoid', () => ({
  nanoid: (len = 10) => {
    nanoidCounter += 1
    return `nano${String(nanoidCounter).padStart(6, '0')}x`.slice(0, Math.max(len, 8))
  },
}))

jest.mock('@/lib/mongodb', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}))

jest.mock('@/lib/auth', () => ({
  __esModule: true,
  authOptions: {},
}))

jest.mock('next-auth/next', () => ({
  __esModule: true,
  getServerSession: jest.fn(async () => currentSession),
}))

jest.mock('@/models/WishBloom', () => ({
  __esModule: true,
  default: createCollectionMock(wishbloomDocs),
}))

jest.mock('@/models/Draft', () => ({
  __esModule: true,
  default: createCollectionMock(draftDocs),
}))

jest.mock('@/lib/rate-limit', () => ({
  __esModule: true,
  rateLimiters: {
    authenticated: { limit: async () => ({ success: true, limit: 60, remaining: 59, reset: 0 }) },
    public: { limit: async () => ({ success: true, limit: 30, remaining: 29, reset: 0 }) },
    wishbloomCreationAuthenticated: {
      limit: async () => ({ success: true, limit: 10, remaining: 9, reset: 0 }),
    },
    wishbloomCreationAnonymous: {
      limit: async () => ({ success: true, limit: 3, remaining: 2, reset: 0 }),
    },
  },
  withRateLimit: jest.fn(async (_req: Request, handler: () => Promise<Response>) => handler()),
}))

// Import route handlers after mocks are registered
import { GET as listWishBlooms, POST as createWishBloom } from '@/app/api/wishblooms/route'
import {
  GET as getWishBloom,
  PATCH as patchWishBloom,
  DELETE as deleteWishBloom,
} from '@/app/api/wishblooms/[id]/route'
import { POST as publishDraft } from '@/app/api/drafts/[id]/publish/route'
import { GET as listDrafts, POST as saveDraft } from '@/app/api/drafts/route'
import { GET as getDraft, DELETE as removeDraft } from '@/app/api/drafts/[id]/route'
import { GET as getGuestbook, POST as postGuestbook } from '@/app/api/guestbook/route'
import { DELETE as deleteUserAccount } from '@/app/api/user/delete/route'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSession(opts: {
  id: string
  email: string
  name: string
  provider?: 'google' | 'credentials'
}): Session {
  return {
    user: {
      id: opts.id,
      email: opts.email,
      name: opts.name,
      provider: opts.provider,
    } as Session['user'],
    expires: '2099-01-01T00:00:00.000Z',
  }
}

function makeRequest(
  path: string,
  opts: {
    method?: string
    body?: unknown
    origin?: string | null
    referer?: string
    secFetchSite?: string
    cookie?: string
  } = {}
): Request {
  const headers = new Headers()
  const method = opts.method || 'GET'
  if (opts.origin !== null) {
    headers.set('origin', opts.origin ?? 'https://wishblooms.in')
  }
  if (opts.referer) headers.set('referer', opts.referer)
  if (opts.secFetchSite) headers.set('sec-fetch-site', opts.secFetchSite)
  if (opts.cookie) headers.set('cookie', opts.cookie)
  if (opts.body !== undefined) {
    headers.set('content-type', 'application/json')
  }

  return new Request(`https://wishblooms.in${path}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
}

function makeValidCreatePayload(overrides: Record<string, unknown> = {}) {
  return {
    recipientName: 'Aarav Sharma',
    age: 26,
    introMessage:
      'Happy 26th birthday Aarav! Here is a keepsake filled with warm memories from all of us.',
    createdBy: {
      id: 'spoofed-creator-id',
      name: 'Neha',
      email: 'spoofed-creator@evil.example',
    },
    memories: [
      {
        title: 'Sunrise Drive',
        description:
          'Driving out before dawn with hot coffee and endless playlists along the hills.',
        date: '2025-04-14',
        type: 'featured',
        tags: ['milestone'],
        rotation: 1,
        contributor: {
          id: 'spoofed-mem-contrib-1',
          name: 'Rohan',
          email: 'rohan-secret@example.com',
        },
      },
      {
        title: 'Rainy Evening Tea',
        description:
          'Laughing on the porch over cardamom chai while monsoon rain tapped the roof.',
        date: '2025-06-22',
        type: 'standard',
        tags: ['nostalgic'],
        rotation: -1,
        contributor: {
          id: 'spoofed-mem-contrib-2',
          name: 'Ananya',
          email: 'ananya-secret@example.com',
        },
      },
      {
        title: 'Midnight Cake Toast',
        description:
          'Everyone crammed into the kitchen lighting sparklers and cheering together.',
        date: '2025-08-03',
        type: 'quote',
        tags: ['celebration'],
        rotation: 0,
        contributor: {
          id: 'spoofed-mem-contrib-1',
          name: 'Rohan',
          email: 'rohan-secret@example.com',
        },
      },
    ],
    messages: [
      {
        type: 'letter',
        greeting: 'Dear Aarav,',
        content:
          'Wishing you bold adventures, peaceful mornings, and joyous laughter every single day ahead.',
        closing: 'Warmly,',
        signature: 'Maya',
        date: '2025-05-01',
        contributor: {
          id: 'spoofed-msg-contrib-1',
          name: 'Maya',
          email: 'maya-secret@example.com',
        },
      },
    ],
    celebrationWishPhrases: ['More road trips ahead'],
    ...overrides,
  }
}

beforeEach(() => {
  wishbloomDocs.length = 0
  draftDocs.length = 0
  currentSession = null
  nanoidCounter = 0
})

describe('WB-001 Security Route Suite', () => {
  describe('GET /api/wishblooms (Prevent public enumeration)', () => {
    it('rejects unauthenticated requests with 401 and private/no-store headers', async () => {
      wishbloomDocs.push({
        _id: new mongoose.Types.ObjectId(),
        recipientName: 'Secret Bloom',
        uniqueUrl: 'secretbloom01',
        isArchived: false,
        ownership: {
          type: 'authenticated',
          ownerKey: 'google:google-1',
          provider: 'google',
          accountId: 'google-1',
        },
      })

      const res = await listWishBlooms(makeRequest('/api/wishblooms'))
      expect(res.status).toBe(401)
      expect(res.headers.get('cache-control')).toContain('no-store')
      expect(res.headers.get('vary')).toContain('Cookie')
      const body = await res.json()
      expect(body.wishblooms).toBeUndefined()
    })

    it('returns only verified active blooms for authenticated owner with namespace isolation & limit clamp', async () => {
      // Seed colliding accountId across Google vs Credentials, plus archived, anonymous, and legacy docs
      wishbloomDocs.push(
        {
          _id: new mongoose.Types.ObjectId(),
          recipientName: 'Google Owned Active',
          uniqueUrl: 'googactive1',
          createdDate: new Date('2026-01-05'),
          viewCount: 12,
          isArchived: false,
          ownership: {
            type: 'authenticated',
            ownerKey: 'google:shared-id-99',
            provider: 'google',
            accountId: 'shared-id-99',
          },
        },
        {
          _id: new mongoose.Types.ObjectId(),
          recipientName: 'Google Owned Archived',
          uniqueUrl: 'googarch1',
          createdDate: new Date('2026-01-04'),
          viewCount: 2,
          isArchived: true,
          ownership: {
            type: 'authenticated',
            ownerKey: 'google:shared-id-99',
            provider: 'google',
            accountId: 'shared-id-99',
          },
        },
        {
          _id: new mongoose.Types.ObjectId(),
          recipientName: 'Credentials Collision Target',
          uniqueUrl: 'credcoll1',
          createdDate: new Date('2026-01-03'),
          viewCount: 99,
          isArchived: false,
          ownership: {
            type: 'authenticated',
            ownerKey: 'credentials:shared-id-99',
            provider: 'credentials',
            accountId: 'shared-id-99',
          },
        },
        {
          _id: new mongoose.Types.ObjectId(),
          recipientName: 'Anonymous Bloom',
          uniqueUrl: 'anonbloom1',
          createdDate: new Date('2026-01-02'),
          viewCount: 5,
          isArchived: false,
          ownership: { type: 'anonymous', createdVia: 'direct' },
        },
        {
          _id: new mongoose.Types.ObjectId(),
          recipientName: 'Legacy Attribution Only',
          uniqueUrl: 'legacybloom1',
          createdDate: new Date('2026-01-01'),
          viewCount: 7,
          isArchived: false,
          createdBy: { id: 'shared-id-99', name: 'Neha', email: 'neha@example.com' },
        }
      )

      currentSession = makeSession({
        id: 'shared-id-99',
        email: 'neha@example.com',
        name: 'Neha',
        provider: 'google',
      })

      const res = await listWishBlooms(makeRequest('/api/wishblooms?limit=500'))
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toContain('no-store')
      const body = await res.json()
      expect(body.wishblooms).toHaveLength(1)
      expect(body.wishblooms[0].uniqueUrl).toBe('googactive1')
      expect(body.wishblooms[0]._id).toBeUndefined()
      expect(body.pagination.limit).toBe(20)
    })
  })

  describe('POST /api/wishblooms & POST /api/drafts/[id]/publish (Server-controlled ownership)', () => {
    it('supports anonymous creation without exposing spoofed client creator IDs or emails', async () => {
      currentSession = null
      const res = await createWishBloom(
        makeRequest('/api/wishblooms', {
          method: 'POST',
          body: {
            ...makeValidCreatePayload(),
            creationId: `cr_${'1'.repeat(48)}`,
            creationCapability: `ap_${'2'.repeat(64)}`,
          },
        })
      )

      const body = await res.json()
      expect(body.details).toBeUndefined()
      expect(res.status).toBe(201)
      expect(body.wishbloom.ownershipType).toBe('anonymous')
      expect(wishbloomDocs).toHaveLength(1)

      const stored = wishbloomDocs[0]
      expect(stored.ownership).toMatchObject({ type: 'anonymous', createdVia: 'direct' })
      expect((stored.createdBy as DocRecord).id).not.toBe('spoofed-creator-id')
      expect((stored.createdBy as DocRecord).email).toBeUndefined()
      expect(JSON.stringify(stored)).not.toContain('spoofed-creator@evil.example')
      expect(JSON.stringify(stored)).not.toContain('rohan-secret@example.com')
      expect(JSON.stringify(stored)).not.toContain('maya-secret@example.com')
    })

    it('derives authenticated ownership from server session and ignores client-supplied createdBy.id', async () => {
      currentSession = makeSession({
        id: 'real-cred-id-77',
        email: 'realuser@example.com',
        name: 'Real User',
        provider: 'credentials',
      })

      const res = await createWishBloom(
        makeRequest('/api/wishblooms', {
          method: 'POST',
          body: {
            ...makeValidCreatePayload({
              createdBy: { id: 'victim-owner-id', name: 'Neha', email: 'victim@evil.example' },
            }),
            creationId: `cr_${'3'.repeat(48)}`,
          },
        })
      )

      const body = await res.json()
      expect(body.details).toBeUndefined()
      expect(res.status).toBe(201)
      const stored = wishbloomDocs[0]
      expect(stored.ownership).toMatchObject({
        type: 'authenticated',
        ownerKey: 'credentials:real-cred-id-77',
        provider: 'credentials',
        accountId: 'real-cred-id-77',
        createdVia: 'direct',
      })
      expect((stored.createdBy as DocRecord).id).not.toBe('victim-owner-id')
      expect(JSON.stringify(stored)).not.toContain('victim@evil.example')
    })

    it('publishes drafts using server session ownership, rejects spoofed draft creators, and blocks cross-user draft publish', async () => {
      const ownDraftId = new mongoose.Types.ObjectId()
      const otherDraftId = new mongoose.Types.ObjectId()

      draftDocs.push(
        {
          _id: ownDraftId,
          userId: 'google:oauth-alice-1',
          ownership: {
            type: 'authenticated',
            ownerKey: 'google:oauth-alice-1',
            provider: 'google',
            accountId: 'oauth-alice-1',
            verifiedAt: new Date(),
          },
          step: 5,
          progress: 100,
          payload: makeValidCreatePayload({
            createdBy: { id: 'forged-draft-owner', name: 'Alice', email: 'forged@evil.example' },
          }),
        },
        {
          _id: otherDraftId,
          userId: 'google:oauth-bob-1',
          ownership: {
            type: 'authenticated',
            ownerKey: 'google:oauth-bob-1',
            provider: 'google',
            accountId: 'oauth-bob-1',
            verifiedAt: new Date(),
          },
          step: 5,
          progress: 100,
          payload: makeValidCreatePayload(),
        }
      )

      currentSession = makeSession({
        id: 'oauth-alice-1',
        email: 'alice@example.com',
        name: 'Alice',
        provider: 'google',
      })

      // Invalid ObjectId -> 400 cleanly
      const badIdRes = await publishDraft(
        makeRequest('/api/drafts/not-an-oid/publish', { method: 'POST' }),
        { params: Promise.resolve({ id: 'not-an-oid' }) }
      )
      expect(badIdRes.status).toBe(400)

      // Cross-origin draft publish -> 403
      const csrfDraftRes = await publishDraft(
        makeRequest(`/api/drafts/${ownDraftId.toHexString()}/publish`, {
          method: 'POST',
          origin: 'https://evil.example',
        }),
        { params: Promise.resolve({ id: ownDraftId.toHexString() }) }
      )
      expect(csrfDraftRes.status).toBe(403)

      // Unauthenticated draft publish -> 401
      const savedSession = currentSession
      currentSession = null
      const unauthDraftRes = await publishDraft(
        makeRequest(`/api/drafts/${ownDraftId.toHexString()}/publish`, { method: 'POST' }),
        { params: Promise.resolve({ id: ownDraftId.toHexString() }) }
      )
      expect(unauthDraftRes.status).toBe(401)
      currentSession = savedSession

      // Other user's draft -> 404 (atomic ownership filter avoids existence oracle)
      const crossUserRes = await publishDraft(
        makeRequest(`/api/drafts/${otherDraftId.toHexString()}/publish`, { method: 'POST' }),
        { params: Promise.resolve({ id: otherDraftId.toHexString() }) }
      )
      expect(crossUserRes.status).toBe(404)
      expect(draftDocs).toHaveLength(2)

      // Own draft -> 201 with verified google ownership and draft removed
      const okRes = await publishDraft(
        makeRequest(`/api/drafts/${ownDraftId.toHexString()}/publish`, { method: 'POST' }),
        { params: Promise.resolve({ id: ownDraftId.toHexString() }) }
      )
      const okBody = await okRes.json()
      expect(okBody.details).toBeUndefined()
      expect(okRes.status).toBe(201)
      expect(wishbloomDocs).toHaveLength(1)
      expect(wishbloomDocs[0].ownership).toMatchObject({
        type: 'authenticated',
        ownerKey: 'google:oauth-alice-1',
        provider: 'google',
        accountId: 'oauth-alice-1',
        createdVia: 'draft',
      })
      expect((wishbloomDocs[0].createdBy as DocRecord).id).not.toBe('forged-draft-owner')
      expect(draftDocs.some((d) => String(d._id) === ownDraftId.toHexString())).toBe(false)
    })

    it('rejects cross-origin POST mutations on /api/wishblooms with 403', async () => {
      const res = await createWishBloom(
        makeRequest('/api/wishblooms', {
          method: 'POST',
          origin: 'https://attacker.example',
          body: makeValidCreatePayload(),
        })
      )
      expect(res.status).toBe(403)
      expect(wishbloomDocs).toHaveLength(0)
    })
  })

  describe('PATCH & DELETE /api/wishblooms/[id] (Authorization, allowlist, CSRF & ID safety)', () => {
    it('enforces auth, CSRF, ownership isolation, and atomic archive behavior', async () => {
      const targetOid = new mongoose.Types.ObjectId()
      const legacyOid = new mongoose.Types.ObjectId()

      wishbloomDocs.push(
        {
          _id: targetOid,
          recipientName: 'Original Name',
          introMessage: 'Original heartfelt intro message with sufficient length.',
          uniqueUrl: 'ownedbloom1',
          createdDate: new Date(),
          viewCount: 3,
          isArchived: false,
          createdBy: { id: 'pres-1', name: 'Owner', contributionCount: 1 },
          contributors: [{ id: 'pres-1', name: 'Owner', contributionCount: 1 }],
          memories: [],
          messages: [],
          celebrationWishPhrases: ['Cheers'],
          ownership: {
            type: 'authenticated',
            ownerKey: 'google:owner-1',
            provider: 'google',
            accountId: 'owner-1',
          },
        },
        {
          _id: legacyOid,
          recipientName: 'Legacy Book',
          introMessage: 'Historical keepsake written before WB-001 ownership tracking.',
          uniqueUrl: 'legacybook1',
          createdDate: new Date(),
          viewCount: 10,
          isArchived: false,
          createdBy: { id: 'owner-1', name: 'Owner', email: 'owner@example.com' },
          contributors: [],
          memories: [],
          messages: [],
          celebrationWishPhrases: [],
        }
      )

      // 1. Cross-origin PATCH & DELETE -> 403
      currentSession = makeSession({
        id: 'owner-1',
        email: 'owner@example.com',
        name: 'Owner',
        provider: 'google',
      })
      const csrfPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1', {
          method: 'PATCH',
          origin: 'https://evil.example',
          body: { recipientName: 'Hacked' },
        }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(csrfPatch.status).toBe(403)

      // 2. Unauthenticated caller holding uniqueUrl -> 401
      currentSession = null
      const unauthPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1', {
          method: 'PATCH',
          body: { recipientName: 'Anon Mutate' },
        }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(unauthPatch.status).toBe(401)

      const unauthDelete = await deleteWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1', { method: 'DELETE' }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(unauthDelete.status).toBe(401)

      // 3. Credentials user with identical accountId ('owner-1') -> 404 (cross-provider namespace isolation)
      currentSession = makeSession({
        id: 'owner-1',
        email: 'impostor@example.com',
        name: 'Impostor',
        provider: 'credentials',
      })
      const collisionPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1', {
          method: 'PATCH',
          body: { recipientName: 'Collision Attempt' },
        }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(collisionPatch.status).toBe(404)

      // 4. Verified owner attempting to mutate legacy pre-WB-001 doc lacking ownership -> 404
      currentSession = makeSession({
        id: 'owner-1',
        email: 'owner@example.com',
        name: 'Owner',
        provider: 'google',
      })
      const legacyPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/legacybook1', {
          method: 'PATCH',
          body: { recipientName: 'Claim Legacy' },
        }),
        { params: Promise.resolve({ id: 'legacybook1' }) }
      )
      expect(legacyPatch.status).toBe(404)

      // 5. Malformed ID -> 400 (no CastError / 500)
      const malformedPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/bad!id', {
          method: 'PATCH',
          body: { recipientName: 'Valid' },
        }),
        { params: Promise.resolve({ id: 'bad!id' }) }
      )
      expect(malformedPatch.status).toBe(400)

      // 6. Protected field injection -> 400 (strict schema rejects unrecognized keys)
      const protectedPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1', {
          method: 'PATCH',
          body: {
            recipientName: 'New Name',
            ownership: { type: 'authenticated', ownerKey: 'google:attacker' },
            uniqueUrl: 'hijacked-url',
            viewCount: 999999,
            isArchived: false,
            createdBy: { id: 'attacker', name: 'Attacker', email: 'a@b.com' },
          },
        }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(protectedPatch.status).toBe(400)
      expect(wishbloomDocs[0].recipientName).toBe('Original Name')

      // 7. Moderation rejection & validation failure on PATCH
      const badJsonPatch = await patchWishBloom(
        new Request('https://wishblooms.in/api/wishblooms/ownedbloom1', {
          method: 'PATCH',
          headers: {
            origin: 'https://wishblooms.in',
            'content-type': 'application/json',
          },
          body: '{invalid-json',
        }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(badJsonPatch.status).toBe(400)

      const invalidLenPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1', {
          method: 'PATCH',
          body: { recipientName: '', introMessage: 'short' },
        }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(invalidLenPatch.status).toBe(422)

      // 8. Verified owner valid partial PATCH by uniqueUrl -> 200 with sanitized PublicDTO
      const okPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1', {
          method: 'PATCH',
          body: { recipientName: 'Updated Name' },
        }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(okPatch.status).toBe(200)
      const patchJson = await okPatch.json()
      expect(patchJson.wishbloom.recipientName).toBe('Updated Name')
      expect(patchJson.wishbloom._id).toBeUndefined()
      expect(patchJson.wishbloom.ownership).toBeUndefined()
      expect(patchJson.wishbloom.viewCount).toBeUndefined()
      expect(patchJson.wishbloom.isArchived).toBeUndefined()

      // 9. DELETE origin, malformed ID, cross-user & legacy checks before owner delete
      const csrfDelete = await deleteWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1', {
          method: 'DELETE',
          origin: 'https://evil.example',
        }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(csrfDelete.status).toBe(403)

      const badDelete = await deleteWishBloom(
        makeRequest('/api/wishblooms/bad!id', { method: 'DELETE' }),
        { params: Promise.resolve({ id: 'bad!id' }) }
      )
      expect(badDelete.status).toBe(400)

      const legacyDelete = await deleteWishBloom(
        makeRequest('/api/wishblooms/legacybook1', { method: 'DELETE' }),
        { params: Promise.resolve({ id: 'legacybook1' }) }
      )
      expect(legacyDelete.status).toBe(404)

      currentSession = makeSession({
        id: 'owner-1',
        email: 'impostor@example.com',
        name: 'Impostor',
        provider: 'credentials',
      })
      const wrongProviderDelete = await deleteWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1', { method: 'DELETE' }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(wrongProviderDelete.status).toBe(404)

      currentSession = makeSession({
        id: 'owner-1',
        email: 'owner@example.com',
        name: 'Owner',
        provider: 'google',
      })

      // 10. Verified owner DELETE by ObjectId -> 200 & sets isArchived: true atomically
      const okDelete = await deleteWishBloom(
        makeRequest(`/api/wishblooms/${targetOid.toHexString()}`, { method: 'DELETE' }),
        { params: Promise.resolve({ id: targetOid.toHexString() }) }
      )
      expect(okDelete.status).toBe(200)
      expect(wishbloomDocs[0].isArchived).toBe(true)

      // 11. Public GET & subsequent PATCH/DELETE after archive -> 404
      const afterGet = await getWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1'),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(afterGet.status).toBe(404)

      const afterPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/ownedbloom1', {
          method: 'PATCH',
          body: { recipientName: 'Too Late' },
        }),
        { params: Promise.resolve({ id: 'ownedbloom1' }) }
      )
      expect(afterPatch.status).toBe(404)
    })
  })

  describe('GET /api/wishblooms/[id] (DTO privacy & ID safety)', () => {
    it('strips internal fields, real account IDs, and emails while grouping opaque contributor IDs', async () => {
      wishbloomDocs.push({
        _id: new mongoose.Types.ObjectId(),
        recipientName: 'Priya',
        introMessage: 'Happy birthday Priya! Remembering all the good days.',
        uniqueUrl: 'priyabloom99',
        createdDate: new Date('2026-02-01'),
        viewCount: 42,
        isArchived: false,
        ownership: {
          type: 'authenticated',
          ownerKey: 'google:secret-oauth-999',
          provider: 'google',
          accountId: 'secret-oauth-999',
        },
        createdBy: {
          id: 'secret-oauth-999',
          name: 'Devika',
          email: 'devika-private@example.com',
          contributionCount: 1,
        },
        contributors: [
          { id: 'secret-oauth-999', name: 'Devika', email: 'devika-private@example.com', contributionCount: 2 },
          { id: 'friend-raw-id', name: 'Karan', email: 'karan-private@example.com', contributionCount: 1 },
        ],
        memories: [
          {
            id: 'm1',
            title: 'Picnic',
            description: 'Afternoon picnic under the banyan tree with acoustic guitar music.',
            date: '2025-07-07',
            type: 'standard',
            tags: [],
            rotation: 0,
            createdAt: new Date('2026-02-01'),
            contributor: { id: 'friend-raw-id', name: 'Karan', email: 'karan-private@example.com', contributionCount: 1 },
          },
        ],
        messages: [],
        celebrationWishPhrases: ['Joy'],
      })

      const badGet = await getWishBloom(makeRequest('/api/wishblooms/not%20valid!'), {
        params: Promise.resolve({ id: 'not valid!' }),
      })
      expect(badGet.status).toBe(400)

      const res = await getWishBloom(makeRequest('/api/wishblooms/priyabloom99'), {
        params: Promise.resolve({ id: 'priyabloom99' }),
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toContain('no-store')

      const rawText = await res.text()
      expect(rawText).not.toContain('secret-oauth-999')
      expect(rawText).not.toContain('friend-raw-id')
      expect(rawText).not.toContain('devika-private@example.com')
      expect(rawText).not.toContain('karan-private@example.com')
      expect(rawText).not.toContain('viewCount')
      expect(rawText).not.toContain('isArchived')
      expect(rawText).not.toContain('ownership')

      const parsed = JSON.parse(rawText)
      expect(parsed.wishbloom._id).toBeUndefined()
      expect(parsed.wishbloom.createdBy.id).toBe('contributor-1')
      expect(parsed.wishbloom.memories[0].contributor.id).toBe('contributor-2')
    })
  })

  describe('GET & POST /api/guestbook (Archive exclusion & atomic capacity)', () => {
    it('blocks archived WishBlooms, handles malformed IDs, supports active POST/GET, and enforces capacity atomically', async () => {
      const archivedOid = new mongoose.Types.ObjectId()
      const fullOid = new mongoose.Types.ObjectId()
      const activeOid = new mongoose.Types.ObjectId()

      wishbloomDocs.push(
        {
          _id: archivedOid,
          uniqueUrl: 'archguest1',
          isArchived: true,
          guestbook: [{ id: 'g1', name: 'Old', message: 'Hidden', color: 'rose', createdAt: new Date() }],
        },
        {
          _id: fullOid,
          uniqueUrl: 'fullguest1',
          isArchived: false,
          guestbook: Array.from({ length: 200 }, (_, i) => ({
            id: `g-${i}`,
            name: 'Guest',
            message: 'Congrats!',
            color: 'rose',
            createdAt: new Date(),
          })),
        },
        {
          _id: activeOid,
          uniqueUrl: 'activeguest1',
          isArchived: false,
          guestbook: [],
        }
      )

      // Cross-origin guestbook POST -> 403
      const csrfGuest = await postGuestbook(
        makeRequest('/api/guestbook', {
          method: 'POST',
          origin: 'https://evil.example',
          body: {
            wishbloomId: 'activeguest1',
            name: 'Sana',
            message: 'Warm birthday wishes to you!',
            color: 'rosePetal',
          },
        })
      )
      expect(csrfGuest.status).toBe(403)

      // Archived GET & POST -> 404 (both slug and ObjectId)
      const archGet = await getGuestbook(
        makeRequest('/api/guestbook?wishbloomId=archguest1')
      )
      expect(archGet.status).toBe(404)

      const archPost = await postGuestbook(
        makeRequest('/api/guestbook', {
          method: 'POST',
          body: {
            wishbloomId: archivedOid.toHexString(),
            name: 'Sana',
            message: 'Warm birthday wishes to you!',
            color: 'rosePetal',
          },
        })
      )
      const archPostBody = await archPost.json()
      expect(archPostBody.details).toBeUndefined()
      expect(archPost.status).toBe(404)

      // Malformed ID -> 400
      const badGet = await getGuestbook(
        makeRequest('/api/guestbook?wishbloomId=bad!id')
      )
      expect(badGet.status).toBe(400)

      // Full capacity -> 400 without adding 201st entry
      const fullPost = await postGuestbook(
        makeRequest('/api/guestbook', {
          method: 'POST',
          body: {
            wishbloomId: 'fullguest1',
            name: 'Sana',
            message: 'Warm birthday wishes to you!',
            color: 'rosePetal',
          },
        })
      )
      expect(fullPost.status).toBe(400)
      expect((wishbloomDocs[1].guestbook as unknown[]).length).toBe(200)

      // Active WishBloom POST + GET -> 201 & 200
      const okPost = await postGuestbook(
        makeRequest('/api/guestbook', {
          method: 'POST',
          body: {
            wishbloomId: 'activeguest1',
            name: 'Sana',
            message: 'Warm birthday wishes to you!',
            color: 'rosePetal',
          },
        })
      )
      expect(okPost.status).toBe(201)

      const okGet = await getGuestbook(
        makeRequest(`/api/guestbook?wishbloomId=${activeOid.toHexString()}`)
      )
      expect(okGet.status).toBe(200)
      expect(okGet.headers.get('cache-control')).toContain('no-store')
      const getJson = await okGet.json()
      expect(getJson.count).toBe(1)
      expect(getJson.entries[0].name).toBe('Sana')
    })
  })

  describe('DELETE /api/user/delete (WB-001 safety gate)', () => {
    it('enforces CSRF/auth and fails safely with 503 without deleting any records', async () => {
      wishbloomDocs.push({
        _id: new mongoose.Types.ObjectId(),
        uniqueUrl: 'keepme001',
        isArchived: false,
        ownership: { type: 'authenticated', ownerKey: 'google:u1', accountId: 'u1' },
      })

      const csrfRes = await deleteUserAccount(
        makeRequest('/api/user/delete', {
          method: 'DELETE',
          origin: 'https://evil.example',
        })
      )
      expect(csrfRes.status).toBe(403)

      currentSession = null
      const unauthRes = await deleteUserAccount(
        makeRequest('/api/user/delete', { method: 'DELETE' })
      )
      expect(unauthRes.status).toBe(401)

      currentSession = makeSession({
        id: 'u1',
        email: 'user@example.com',
        name: 'User',
        provider: 'google',
      })
      const gatedRes = await deleteUserAccount(
        makeRequest('/api/user/delete', { method: 'DELETE' })
      )
      expect(gatedRes.status).toBe(503)
      expect(gatedRes.headers.get('cache-control')).toContain('no-store')
      expect(gatedRes.headers.get('vary')).toContain('Cookie')
      const json = await gatedRes.json()
      expect(json.success).toBe(false)
      expect(json.code).toBe('ACCOUNT_DELETION_TEMPORARILY_GATED')
      expect(json.supportEmail).toBe('agarwalnaveen9001@gmail.com')
      expect(wishbloomDocs).toHaveLength(1)
    })
  })

  describe('Draft endpoints CSRF, ID validation & ownership isolation', () => {
    it('protects /api/drafts and /api/drafts/[id] against cross-origin, malformed ID, and cross-user access', async () => {
      const otherId = new mongoose.Types.ObjectId()
      draftDocs.push({
        _id: otherId,
        userId: 'other@example.com',
        step: 2,
        progress: 40,
        payload: { recipientName: 'Private' },
      })

      currentSession = makeSession({
        id: 'me-1',
        email: 'Me@Example.com',
        name: 'Me',
        provider: 'credentials',
      })

      const csrfPost = await saveDraft(
        makeRequest('/api/drafts', {
          method: 'POST',
          origin: 'https://evil.example',
          body: { step: 1, progress: 20, payload: {} },
        })
      )
      expect(csrfPost.status).toBe(403)

      const listRes = await listDrafts(makeRequest('/api/drafts'))
      expect(listRes.status).toBe(200)
      expect(listRes.headers.get('cache-control')).toContain('no-store')
      expect(listRes.headers.get('vary')).toContain('Cookie')
      const listBody = await listRes.json()
      expect(listBody.drafts).toHaveLength(0)

      const badGet = await getDraft(makeRequest('/api/drafts/not-oid'), {
        params: Promise.resolve({ id: 'not-oid' }),
      })
      expect(badGet.status).toBe(400)

      const otherGet = await getDraft(makeRequest(`/api/drafts/${otherId.toHexString()}`), {
        params: Promise.resolve({ id: otherId.toHexString() }),
      })
      expect(otherGet.status).toBe(404)

      const otherDelete = await removeDraft(
        makeRequest(`/api/drafts/${otherId.toHexString()}`, { method: 'DELETE' }),
        { params: Promise.resolve({ id: otherId.toHexString() }) }
      )
      expect(otherDelete.status).toBe(404)
      expect(draftDocs).toHaveLength(1)
    })
  })
})
