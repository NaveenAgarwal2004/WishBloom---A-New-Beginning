import fs from 'node:fs'
import path from 'node:path'
import mongoose from 'mongoose'
import type { Session } from 'next-auth'
import { decode, encode } from 'next-auth/jwt'
import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import {
  buildClearedCookieHeadersForGroup,
  buildClearedFloorCookieHeader,
  buildSetSessionFloorCookieHeader,
  extractSessionCookieGroups,
  extractVerifiedSessionFloorEntries,
  getScopedSessionCookieName,
  getSessionFloorCookieName,
  renameSessionSetCookie,
  selectActiveSessionCookieFromHeader,
  signSessionFloorValue,
} from '@/lib/auth-cookies'

type DocRecord = Record<string, unknown>

const authSessionDocs: DocRecord[] = []
const wishbloomDocs: DocRecord[] = []
const draftDocs: DocRecord[] = []
const blogDocs: DocRecord[] = []
const emailQuotaDocs: DocRecord[] = []

let currentSession: Session | null = null
let injectAuthDbErrorOnce: Error | null = null
let simulateToctouRevokeBetweenJwtAndEncode = false
let simulatedNextAuthResponse: (() => Promise<Response>) | null = null
let capturedNextAuthHeaders = new Headers()

function deepClone<T>(val: T): T {
  if (val === null || val === undefined) return val
  if (val instanceof Date) return new Date(val.getTime()) as unknown as T
  if (val instanceof mongoose.Types.ObjectId) {
    return new mongoose.Types.ObjectId(val.toHexString()) as unknown as T
  }
  if (Array.isArray(val)) return val.map((item) => deepClone(item)) as unknown as T
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = deepClone(v)
    }
    return out as T
  }
  return val
}

function getByPath(obj: unknown, dotPath: string): unknown {
  const parts = dotPath.split('.')
  let cur: unknown = obj
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function setByPath(obj: Record<string, unknown>, dotPath: string, value: unknown): void {
  const parts = dotPath.split('.')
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
    if (key === '$or' && Array.isArray(condition)) {
      if (!condition.some((sub) => matchesFilter(doc, sub as Record<string, unknown>))) {
        return false
      }
      continue
    }
    const actual = getByPath(doc, key)
    if (
      condition !== null &&
      typeof condition === 'object' &&
      !(condition instanceof Date) &&
      !(condition instanceof mongoose.Types.ObjectId)
    ) {
      const ops = condition as Record<string, unknown>
      if ('$ne' in ops && valuesEqual(actual, ops.$ne)) return false
      if ('$exists' in ops && Boolean(ops.$exists) !== (actual !== undefined)) return false
    } else if (!valuesEqual(actual, condition)) {
      return false
    }
  }
  return true
}

function makeQuery<T>(resolver: () => T) {
  const query = {
    select() {
      return query
    },
    sort() {
      return query
    },
    limit() {
      return query
    },
    lean() {
      return query
    },
    async exec() {
      return resolver()
    },
    then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
      return Promise.resolve().then(() => resolver()).then(onFulfilled, onRejected)
    },
  }
  return query
}

function createCollectionMock(store: DocRecord[], throwOnOp?: () => Error | null) {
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
      const err = throwOnOp?.()
      if (err) throw err
      const found = store.find((d) => matchesFilter(d, filter))
      return found ? { _id: found._id } : null
    },
    async create(data: DocRecord) {
      const err = throwOnOp?.()
      if (err) throw err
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
      return makeQuery(() => {
        const err = throwOnOp?.()
        if (err) throw err
        return store.filter((d) => matchesFilter(d, filter)).map((d) => deepClone(d))
      })
    },
    findOne(filter: Record<string, unknown> = {}) {
      return makeQuery(() => {
        const err = throwOnOp?.()
        if (err) throw err
        const found = store.find((d) => matchesFilter(d, filter))
        return found ? deepClone(found) : null
      })
    },
    findOneAndUpdate(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: { new?: boolean; returnDocument?: 'before' | 'after' }
    ) {
      return makeQuery(() => {
        const err = throwOnOp?.()
        if (err) throw err
        const idx = store.findIndex((d) => matchesFilter(d, filter))
        if (idx === -1) return null
        const target = store[idx]
        const before = deepClone(target)
        if (update.$set && typeof update.$set === 'object') {
          for (const [k, v] of Object.entries(update.$set as Record<string, unknown>)) {
            setByPath(target, k, v)
          }
        }
        if (update.$max && typeof update.$max === 'object') {
          for (const [k, v] of Object.entries(update.$max as Record<string, unknown>)) {
            const cur = getByPath(target, k)
            const curMs = cur instanceof Date ? cur.getTime() : Number(cur || 0)
            const nextMs = v instanceof Date ? v.getTime() : Number(v || 0)
            if (nextMs > curMs) {
              setByPath(target, k, v)
            }
          }
        }
        target.updatedAt = new Date()
        return deepClone(options?.returnDocument === 'after' || options?.new ? target : before)
      })
    },
    findOneAndDelete(filter: Record<string, unknown>) {
      return makeQuery(() => {
        const foundIdx = store.findIndex((d) => matchesFilter(d, filter))
        if (foundIdx === -1) return null
        const [removed] = store.splice(foundIdx, 1)
        return deepClone(removed)
      })
    },
    updateOne() {
      return makeQuery(() => ({ matchedCount: 1, modifiedCount: 1 }))
    },
  }
}

jest.mock('@/lib/env', () => ({
  __esModule: true,
  isDev: false,
  env: {
    MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_stage1b_mock',
    DB_NAME: 'wishbloom_stage1b_mock',
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: 'test-key',
    CLOUDINARY_API_SECRET: 'test-secret',
    BREVO_API_KEY: 'test-brevo',
    BREVO_SENDER_EMAIL: 'noreply@example.com',
    BREVO_SENDER_NAME: 'WishBloom',
    NEXTAUTH_SECRET: 'stage1b-test-nextauth-secret-min-32-chars',
    NEXTAUTH_URL: 'https://wishblooms.in',
    ALLOWED_ORIGINS: 'https://wishblooms.in',
    NEXT_PUBLIC_BASE_URL: 'https://wishblooms.in',
    ADMIN_OWNER_KEYS: 'google:admin-google-1',
    GEMINI_API_KEY: '',
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    NODE_ENV: 'test',
  },
  getEnv: () => ({
    MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_stage1b_mock',
    DB_NAME: 'wishbloom_stage1b_mock',
    NEXT_PUBLIC_BASE_URL: 'https://wishblooms.in',
    NODE_ENV: 'test',
  }),
}))

jest.mock('@/lib/logger', () => ({
  __esModule: true,
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

jest.mock('@/lib/mongodb', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}))

jest.mock('@/lib/mongodb-client', () => ({
  __esModule: true,
  resolvedMongoDbName: 'wishbloom_stage1b_mock',
  default: Promise.resolve({}),
}))

jest.mock('@/lib/auth-mongodb-adapter', () => ({
  __esModule: true,
  WishBloomMongoDBAdapter: jest.fn(() => ({})),
}))

jest.mock('@/models/AuthSession', () => ({
  __esModule: true,
  default: createCollectionMock(authSessionDocs, () => {
    const err = injectAuthDbErrorOnce
    injectAuthDbErrorOnce = null
    return err
  }),
}))

jest.mock('@/models/WishBloom', () => ({
  __esModule: true,
  default: createCollectionMock(wishbloomDocs),
}))

jest.mock('@/models/Draft', () => ({
  __esModule: true,
  default: createCollectionMock(draftDocs),
}))

jest.mock('@/models/BlogPost', () => ({
  __esModule: true,
  default: createCollectionMock(blogDocs),
}))

jest.mock('@/models/EmailQuota', () => ({
  __esModule: true,
  default: createCollectionMock(emailQuotaDocs),
}))

jest.mock('@/lib/email-quota', () => ({
  __esModule: true,
  consumeEmailQuotas: jest.fn(async () => ({ allowed: true, bucketIds: [] })),
  releaseEmailQuotas: jest.fn(async () => undefined),
}))

jest.mock('@/models/User', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}))

jest.mock('@/lib/email/brevo', () => ({
  __esModule: true,
  brevoEmailService: {
    sendWishBloomNotification: jest.fn(async () => ({ success: true, messageId: 'msg-1b' })),
  },
}))

jest.mock('@/lib/rate-limit', () => ({
  __esModule: true,
  rateLimiters: {
    authenticated: { limit: async () => ({ success: true, limit: 60, remaining: 59, reset: 0 }) },
    public: { limit: async () => ({ success: true, limit: 30, remaining: 29, reset: 0 }) },
    email: { limit: async () => ({ success: true, limit: 10, remaining: 9, reset: 0 }) },
    emailPerPublication: { limit: async () => ({ success: true, limit: 12, remaining: 11, reset: 0 }) },
    emailPerCreator: { limit: async () => ({ success: true, limit: 20, remaining: 19, reset: 0 }) },
    emailPerCapability: { limit: async () => ({ success: true, limit: 1, remaining: 0, reset: 0 }) },
    wishbloomCreationAuthenticated: {
      limit: async () => ({ success: true, limit: 10, remaining: 9, reset: 0 }),
    },
    wishbloomCreationAnonymous: {
      limit: async () => ({ success: true, limit: 3, remaining: 2, reset: 0 }),
    },
  },
  checkRateLimit: jest.fn(async () => ({
    success: true,
    limit: 10,
    remaining: 9,
    reset: Date.now() + 60_000,
  })),
  withRateLimit: jest.fn(async (_req: Request, handler: () => Promise<Response>) => handler()),
}))

jest.mock('next-auth/next', () => ({
  __esModule: true,
  getServerSession: jest.fn(async () => currentSession),
}))

jest.mock('next-auth', () => ({
  __esModule: true,
  default: () => async () => {
    if (simulatedNextAuthResponse) {
      const res = await simulatedNextAuthResponse()
      if (simulateToctouRevokeBetweenJwtAndEncode && authSessionDocs[0]) {
        simulateToctouRevokeBetweenJwtAndEncode = false
        authSessionDocs[0].status = 'revoked'
      }
      return res
    }
    return new Response(JSON.stringify({}), { status: 200, headers: capturedNextAuthHeaders })
  },
}))

const mockRedirect = jest.fn((url: string) => {
  const err = new Error(`NEXT_REDIRECT:${url}`) as Error & { digest?: string }
  err.digest = `NEXT_REDIRECT;${url}`
  throw err
})

jest.mock('next/navigation', () => ({
  __esModule: true,
  redirect: (url: string) => mockRedirect(url),
}))

jest.mock('@/app/dashboard/DashboardClient', () => ({
  __esModule: true,
  default: () => null,
}))

jest.mock('nanoid', () => ({
  nanoid: (() => {
    let i = 0
    return () => `s1b_slug_${++i}`
  })(),
}))

import { authOptions, getCurrentUser } from '@/lib/auth'
import { getAuthRouteTrace } from '@/lib/auth-route-context'
import {
  SESSION_MAX_AGE_MS,
  createServerSession,
  deriveSessionUiTag,
  revokeServerSession,
  verifyServerSession,
} from '@/lib/session-registry'
import { resolveSessionOwnershipState } from '@/lib/ownership'
import { issueEmailShareToken } from '@/lib/email-capability'
import { GET as authGet, POST as authPost } from '@/app/api/auth/[...nextauth]/route'
import { POST as createWishBloom, GET as listWishBlooms } from '@/app/api/wishblooms/route'
import { GET as listDrafts, POST as saveDraft } from '@/app/api/drafts/route'
import { POST as sendEmail } from '@/app/api/email/route'
import { DELETE as deleteUser } from '@/app/api/user/delete/route'
import { POST as createBlogPost } from '@/app/api/blog/route'
import { GET as getGscStatus } from '@/app/api/admin/gsc/route'
import DashboardPage from '@/app/dashboard/page'
import {
  isClientSessionTagRevoked,
  resetClientDraftsForSignOut,
  resetStorageScopeCoordinatorForTesting,
  subscribeCrossTabScopeInvalidation,
} from '@/lib/local-draft-storage'

function makeRequest(
  urlPath: string,
  init: Omit<RequestInit, 'body'> & { body?: unknown } = {}
): Request {
  const { body, headers, ...rest } = init
  const hdrs = new Headers(headers || {})
  if (!hdrs.has('origin')) {
    hdrs.set('origin', 'https://wishblooms.in')
  }
  if (body !== undefined && typeof body !== 'string' && !hdrs.has('content-type')) {
    hdrs.set('content-type', 'application/json')
  }
  return new Request(`https://wishblooms.in${urlPath}`, {
    ...rest,
    headers: hdrs,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function makeValidPublishPayload() {
  return {
    recipientName: 'Asha',
    age: 28,
    creativeAgeDescription: 'Twenty-Eight',
    introMessage: 'Happy Birthday Asha, wishing you an extraordinary year filled with peace.',
    createdBy: { id: 'creator-1', name: 'Neha' },
    memories: [
      {
        title: 'M1',
        description: 'Warm sunset walk by the sea together.',
        date: '2025-01-01',
        type: 'featured',
        tags: ['milestone'],
        contributor: { id: 'creator-1', name: 'Neha' },
      },
      {
        title: 'M2',
        description: 'Laughing over midnight coffee in winter.',
        date: '2025-02-01',
        type: 'standard',
        tags: ['nostalgic'],
        contributor: { id: 'friend-2', name: 'Karan' },
      },
      {
        title: 'M3',
        description: 'Birthday cake sparklers under string lights.',
        date: '2025-03-01',
        type: 'quote',
        tags: ['celebration'],
        contributor: { id: 'friend-2', name: 'Karan' },
      },
    ],
    messages: [
      {
        type: 'letter',
        content: 'Wishing you endless happiness, warmth, and peaceful mornings ahead!',
        signature: 'Neha',
        date: '2025-04-01',
        contributor: { id: 'creator-1', name: 'Neha' },
      },
    ],
    celebrationWishPhrases: ['More joy ahead'],
  }
}

beforeEach(() => {
  authSessionDocs.length = 0
  wishbloomDocs.length = 0
  draftDocs.length = 0
  blogDocs.length = 0
  emailQuotaDocs.length = 0
  currentSession = null
  injectAuthDbErrorOnce = null
  simulateToctouRevokeBetweenJwtAndEncode = false
  simulatedNextAuthResponse = null
  capturedNextAuthHeaders = new Headers()
  jest.clearAllMocks()
})

describe('Stage 1B — Server-Enforced Session Revocation & Authentication Integrity', () => {
  it('issues server sid strictly at sign-in, preserves sid across refreshes, and enforces fixed 7-day expiry ceiling', async () => {
    const jwtCb = authOptions.callbacks!.jwt!
    const sessionCb = authOptions.callbacks!.session!

    const loginToken = await jwtCb({
      token: { sub: 'u-1', name: 'Alice', email: 'alice@example.com' },
      user: { id: 'u-1', email: 'alice@example.com', name: 'Alice', role: 'user' },
      account: { provider: 'credentials', type: 'credentials', providerAccountId: 'u-1' },
    })

    expect(typeof loginToken.sid).toBe('string')
    expect(loginToken.sid).toMatch(/^sid_/)
    expect(authSessionDocs).toHaveLength(1)
    expect(authSessionDocs[0].status).toBe('active')
    expect(authSessionDocs[0]).not.toHaveProperty('email')
    expect(authSessionDocs[0]).not.toHaveProperty('jwt')

    const originalExpiresAt = new Date(authSessionDocs[0].expiresAt as Date).getTime()
    const originalIssuedAt = new Date(authSessionDocs[0].issuedAt as Date).getTime()
    expect(originalExpiresAt - originalIssuedAt).toBe(SESSION_MAX_AGE_MS)

    const refreshedToken = await jwtCb({
      token: { ...loginToken, jti: 'rotated-jti-1' },
      user: undefined as unknown as Parameters<typeof jwtCb>[0]['user'],
      account: null,
    })

    expect(refreshedToken.sid).toBe(loginToken.sid)
    expect(refreshedToken.__sessionError).toBeUndefined()
    // Refresh NEVER creates a new DB session and NEVER extends expiresAt
    expect(authSessionDocs).toHaveLength(1)
    expect(new Date(authSessionDocs[0].expiresAt as Date).getTime()).toBe(originalExpiresAt)

    const resolved = await sessionCb({
      session: { user: { name: 'Alice', email: 'alice@example.com' }, expires: '2099-01-01T00:00:00.000Z' },
      token: refreshedToken,
      user: { id: 'u-1', email: 'alice@example.com', emailVerified: null },
      newSession: undefined,
      trigger: 'update',
    })

    expect((resolved as { sessionTag?: string }).sessionTag).toBe(deriveSessionUiTag(loginToken.sid))
    expect(resolveSessionOwnershipState(resolved as Session).status).toBe('authenticated')
  })

  it('atomically & idempotently revokes sid on signout and prevents refresh resurrection', async () => {
    const jwtCb = authOptions.callbacks!.jwt!
    const sessionCb = authOptions.callbacks!.session!
    const signOutEvent = authOptions.events!.signOut!

    const loginToken = await jwtCb({
      token: { sub: 'u-2', email: 'bob@example.com', name: 'Bob' },
      user: { id: 'u-2', email: 'bob@example.com', name: 'Bob', role: 'user' },
      account: { provider: 'google', type: 'oauth', providerAccountId: 'g-2' },
    })

    await signOutEvent({ token: loginToken, session: {} as Session })
    expect(authSessionDocs[0].status).toBe('revoked')

    // Repeated sign-out stays idempotent
    await expect(signOutEvent({ token: loginToken, session: {} as Session })).resolves.toBeUndefined()
    expect(authSessionDocs[0].status).toBe('revoked')

    // Subsequent refresh / update with revoked token CANNOT recreate or reactivate session
    const postRevokeRefresh = await jwtCb({
      token: { ...loginToken },
      user: undefined as unknown as Parameters<typeof jwtCb>[0]['user'],
      account: null,
      trigger: 'update',
      session: { name: 'Bob Hijack' } as unknown as Session,
    })

    expect(postRevokeRefresh.__sessionError).toBe('revoked')
    expect(authSessionDocs).toHaveLength(1)
    expect(authSessionDocs[0].status).toBe('revoked')

    const revokedSession = (await sessionCb({
      session: { user: { name: 'Bob', email: 'bob@example.com' }, expires: '2099-01-01T00:00:00.000Z' },
      token: postRevokeRefresh,
      user: { id: 'u-2', email: 'bob@example.com', emailVerified: null },
      newSession: undefined,
      trigger: 'update',
    })) as Session

    expect(revokedSession.user).toBeUndefined()
    expect(revokedSession.authError).toBe('revoked')
    expect(resolveSessionOwnershipState(revokedSession).status).toBe('revoked')

    currentSession = revokedSession
    expect(await getCurrentUser()).toBeNull()
  })

  it('rejects missing, expired, malformed, unknown, and owner-mismatched sid values cleanly', async () => {
    const jwtCb = authOptions.callbacks!.jwt!

    // Legacy token lacking sid -> ambiguous
    const legacy = await jwtCb({
      token: { id: 'u-3', sub: 'u-3', provider: 'credentials' },
      user: undefined as unknown as Parameters<typeof jwtCb>[0]['user'],
      account: null,
    })
    expect(legacy.__sessionError).toBe('ambiguous')

    // Unknown/deleted sid -> revoked
    const unknown = await verifyServerSession({
      sid: 'sid_abcdefghijklmnopqrstuvwxyz123456',
      provider: 'credentials',
      accountId: 'u-3',
    })
    expect(unknown).toEqual({ status: 'revoked', reason: 'not_found' })

    // Malformed sid -> revoked
    const malformed = await verifyServerSession({
      sid: 'not-a-valid-sid',
      provider: 'credentials',
      accountId: 'u-3',
    })
    expect(malformed).toEqual({ status: 'revoked', reason: 'malformed_sid' })

    // Expired sid -> revoked
    const created = await createServerSession({ provider: 'credentials', accountId: 'u-3' })
    authSessionDocs[0].expiresAt = new Date(Date.now() - 10_000)
    const expired = await verifyServerSession({
      sid: created.sid,
      provider: 'credentials',
      accountId: 'u-3',
    })
    expect(expired).toEqual({ status: 'revoked', reason: 'expired' })

    // Owner / provider mismatch -> revoked
    authSessionDocs[0].expiresAt = new Date(Date.now() + 60_000)
    const mismatched = await verifyServerSession({
      sid: created.sid,
      provider: 'google',
      accountId: 'u-3',
    })
    expect(mismatched).toEqual({ status: 'revoked', reason: 'owner_mismatch' })
  })

  it('isolates independent sessions per account and prevents revoked session downgrade to anonymous on mixed routes', async () => {
    const s1 = await createServerSession({ provider: 'credentials', accountId: 'user-a' })
    const s2 = await createServerSession({ provider: 'credentials', accountId: 'user-a' })
    await revokeServerSession({ sid: s1.sid })

    expect(
      (await verifyServerSession({ sid: s1.sid, provider: 'credentials', accountId: 'user-a' })).status
    ).toBe('revoked')
    expect(
      (await verifyServerSession({ sid: s2.sid, provider: 'credentials', accountId: 'user-a' })).status
    ).toBe('active')

    // Valid anonymous publication + email share capability works ONLY without revoked session
    const createdAnon = await createWishBloom(
      makeRequest('/api/wishblooms', {
        method: 'POST',
        body: {
          ...makeValidPublishPayload(),
          creationId: `cr_${'d'.repeat(48)}`,
          creationCapability: `ap_${'e'.repeat(64)}`,
        },
      })
    )
    expect(createdAnon.status).toBe(201)
    const createdJson = (await createdAnon.json()) as {
      wishbloom: { uniqueUrl: string; emailCapabilityToken: string }
    }
    const shareToken = issueEmailShareToken({
      uniqueUrl: createdJson.wishbloom.uniqueUrl,
      scope: 'anonymous',
    })

    // Present revoked session on every protected/mixed/admin/SSR surface -> fail closed!
    currentSession = { expires: '2099-01-01T00:00:00.000Z', authError: 'revoked' } as unknown as Session

    const rDraftGet = await listDrafts(makeRequest('/api/drafts'))
    const rDraftPost = await saveDraft(makeRequest('/api/drafts', { method: 'POST', body: {} }))
    const rListBlooms = await listWishBlooms(makeRequest('/api/wishblooms'))
    const rMixedPublish = await createWishBloom(
      makeRequest('/api/wishblooms', { method: 'POST', body: makeValidPublishPayload() })
    )
    const rMixedEmail = await sendEmail(
      makeRequest('/api/email', {
        method: 'POST',
        body: {
          recipientEmail: 'friend@example.com',
          recipientName: 'Asha',
          wishbloomUrl: `https://wishblooms.in/${createdJson.wishbloom.uniqueUrl}`,
          senderName: 'Neha',
          shareToken,
        },
      })
    )
    const rDeleteUser = await deleteUser(makeRequest('/api/user/delete', { method: 'DELETE' }))
    const rBlog = await createBlogPost(makeRequest('/api/blog', { method: 'POST', body: {} }))
    const rGsc = await getGscStatus(makeRequest('/api/admin/gsc'))

    for (const res of [rDraftGet, rDraftPost, rListBlooms, rMixedPublish, rMixedEmail, rDeleteUser, rBlog, rGsc]) {
      expect(res.status).toBe(401)
    }
    expect((await rMixedPublish.json()).code).toBe('SESSION_REVOKED')
    expect((await rMixedEmail.json()).code).toBe('SESSION_REVOKED')
    expect(wishbloomDocs).toHaveLength(1) // revoked request did NOT publish as guest

    await expect(DashboardPage()).rejects.toThrow(
      'NEXT_REDIRECT:/auth/signin?error=SessionRevoked&callbackUrl=/dashboard'
    )

    // Genuine anonymous email with no session cookie STILL works cleanly
    currentSession = null
    const anonEmailRes = await sendEmail(
      makeRequest('/api/email', {
        method: 'POST',
        body: {
          recipientEmail: 'friend@example.com',
          recipientName: 'Asha',
          wishbloomUrl: `https://wishblooms.in/${createdJson.wishbloom.uniqueUrl}`,
          senderName: 'Neha',
          shareToken,
        },
      })
    )
    expect(anonEmailRes.status).toBe(200)
  })

  it('fails closed (503) on session verification / signout datastore outages without breaking anonymous flows', async () => {
    injectAuthDbErrorOnce = new Error('MongoDB connection reset')
    const resVerify = await verifyServerSession({
      sid: 'sid_abcdefghijklmnopqrstuvwxyz123456',
      provider: 'credentials',
      accountId: 'user-1',
    })
    expect(resVerify.status).toBe('unavailable')

    injectAuthDbErrorOnce = new Error('MongoDB write timeout')
    const resRevoke = await revokeServerSession({
      sid: 'sid_abcdefghijklmnopqrstuvwxyz123456',
    })
    expect(resRevoke.ok).toBe(false)

    // Datastore outage propagated via Auth route wrapper
    simulatedNextAuthResponse = async () => {
      const trace = getAuthRouteTrace()
      if (trace) {
        trace.signout = { status: 'failed', sid: 'sid_123' }
      }
      return new Response(JSON.stringify({ url: 'https://wishblooms.in/' }), { status: 200 })
    }
    const signoutOutageRes = await authPost(
      makeRequest('/api/auth/signout', { method: 'POST', body: '{}' }),
      { params: Promise.resolve({ nextauth: ['signout'] }) }
    )
    expect(signoutOutageRes.status).toBe(503)
    expect((await signoutOutageRes.json()).code).toBe('SIGNOUT_REVOCATION_UNAVAILABLE')

    // Post-encode TOCTOU revocation guard on GET /api/auth/session suppresses minted cookies
    const active = await createServerSession({ provider: 'credentials', accountId: 'user-toctou' })
    simulateToctouRevokeBetweenJwtAndEncode = true
    simulatedNextAuthResponse = async () => {
      const trace = getAuthRouteTrace()
      if (trace) {
        trace.sessionCheck = {
          status: 'active',
          sid: active.sid,
          provider: 'credentials',
          accountId: 'user-toctou',
        }
      }
      const hdrs = new Headers()
      hdrs.append('Set-Cookie', 'next-auth.session-token=fresh-minted-jwt; Path=/; HttpOnly')
      return new Response(JSON.stringify({ user: { id: 'user-toctou' } }), {
        status: 200,
        headers: hdrs,
      })
    }
    const toctouRes = await authGet(makeRequest('/api/auth/session'), {
      params: Promise.resolve({ nextauth: ['session'] }),
    })
    expect(toctouRes.status).toBe(200)
    expect(await toctouRes.json()).toEqual({})
    const setCookies = toctouRes.headers.getSetCookie().join('; ')
    expect(setCookies).not.toContain('fresh-minted-jwt')
    expect(setCookies).toContain('Max-Age=0')

    // Unavailable session store suppresses session response & Dashboard SSR renders fail-closed screen
    currentSession = { expires: '2099-01-01T00:00:00.000Z', authError: 'unavailable' } as unknown as Session
    const draftOutageRes = await saveDraft(makeRequest('/api/drafts', { method: 'POST', body: {} }))
    expect(draftOutageRes.status).toBe(503)
    expect((await draftOutageRes.json()).code).toBe('SESSION_VERIFICATION_UNAVAILABLE')

    const mixedPublishOutage = await createWishBloom(
      makeRequest('/api/wishblooms', { method: 'POST', body: makeValidPublishPayload() })
    )
    expect(mixedPublishOutage.status).toBe(503)
    expect(await DashboardPage()).toBeTruthy()
  })

  it('verifies Providers does not call update() during cross-tab signout, localStorage signal is non-persistent, and Middleware enforces sid structure', () => {
    const root = process.cwd()
    const providersSrc = fs.readFileSync(path.join(root, 'components/Providers.tsx'), 'utf8')
    const middlewareSrc = fs.readFileSync(path.join(root, 'middleware.ts'), 'utf8')
    const deploySrc = fs.readFileSync(path.join(root, 'deploy.md'), 'utf8')
    const idxScriptSrc = fs.readFileSync(path.join(root, 'scripts/create-indexes.ts'), 'utf8')

    expect(providersSrc).not.toContain('update()')
    expect(providersSrc).toContain('isClientSessionTagRevoked')
    expect(middlewareSrc).toContain('hasStructuralEdgeSessionToken')
    expect(deploySrc).toContain('auth_session_expires_ttl')
    expect(deploySrc).toContain('email_quota_expires_ttl')
    expect(deploySrc).toContain('computeKeyedEmailIdentifier')
    expect(deploySrc).toContain('wishbloom:email-ratelimit:hmac:v1')
    expect(deploySrc).toContain('wishbloom:email-quota:hmac:v1')
    expect(idxScriptSrc).toContain('auth_session_expires_ttl')
    expect(idxScriptSrc).toContain('email_quota_expires_ttl')

    resetStorageScopeCoordinatorForTesting('loading')
    const received: Array<{ type: string; revokedTag?: string }> = []
    const unsub = subscribeCrossTabScopeInvalidation((type, meta) => {
      received.push({ type, revokedTag: meta?.revokedTag })
    })
    const removed = resetClientDraftsForSignOut(() => undefined, 'ui_tag_123456')
    expect(Array.isArray(removed)).toBe(true)
    expect(isClientSessionTagRevoked('ui_tag_123456')).toBe(true)
    expect(received).toEqual([])
    unsub()
    resetStorageScopeCoordinatorForTesting('loading')
    expect(isClientSessionTagRevoked('ui_tag_123456')).toBe(false)
  })

  it('isolates per-session wb-session cookies (including __Secure- & chunks) and fails closed on sign-out edge cases', async () => {
    const secret = 'stage1b-test-nextauth-secret-min-32-chars'
    const sidA = 'sid_sessionA_1234567890abcdef1234'
    const sidB = 'sid_sessionB_1234567890abcdef5678'
    const tagA = deriveSessionUiTag(sidA)!
    const tagB = deriveSessionUiTag(sidB)!

    const nowMs = Date.now()
    const issuedA = nowMs - 20_000
    const issuedB = nowMs - 10_000
    const issuedSame = nowMs - 5_000

    const jwtA = await encode({
      secret,
      token: { id: 'u1', provider: 'credentials', sid: sidA, sessionIssuedAt: issuedA },
    })
    const jwtB = await encode({
      secret,
      token: { id: 'u2', provider: 'credentials', sid: sidB, sessionIssuedAt: issuedB },
    })

    // Rename & clear helpers respect __Secure- and target only the chosen group
    const nameA = getScopedSessionCookieName(tagA, true)
    const nameB = getScopedSessionCookieName(tagB, true)
    expect(nameA).toBe(`__Secure-wb-session.${tagA}`)
    expect(
      renameSessionSetCookie({
        setCookieHeader: `__Secure-next-auth.session-token=${jwtA}; Path=/; HttpOnly; SameSite=Lax`,
        tag: tagA,
        secure: true,
      })
    ).toBe(`${nameA}=${jwtA}; Path=/; HttpOnly; SameSite=Lax; Secure`)

    // Newer sessionIssuedAt wins regardless of cookie order in Cookie header
    const combined = `${nameB}=${jwtB}; ${nameA}=${jwtA}`
    const selected = await selectActiveSessionCookieFromHeader({
      rawCookieHeader: combined,
      secret,
      decodeToken: ({ token, secret: key }) => decode({ token, secret: key }),
    })
    expect(selected.kind).toBe('selected')
    if (selected.kind === 'selected') {
      expect(selected.group.baseName).toBe(nameB)
    }

    // Chunked cookie reassembly
    const mid = Math.floor(jwtA.length / 2)
    const groups = extractSessionCookieGroups(
      `${nameA}.0=${jwtA.slice(0, mid)}; ${nameA}.1=${jwtA.slice(mid)}`
    )
    expect(groups).toHaveLength(1)
    expect(groups[0].tokenValue).toBe(jwtA)
    const clearedGroup = buildClearedCookieHeadersForGroup({ group: groups[0], secure: true })
    expect(clearedGroup.every((h) => h.startsWith(`${nameA}.`) && h.includes('; Secure'))).toBe(true)
    expect(clearedGroup.some((h) => h.includes(tagB))).toBe(false)

    // Sign-out fails closed (409, zero Set-Cookie, zero DB revocation) on missing, malformed, mismatched, and unreadable tokens
    let handlerInvoked = 0
    simulatedNextAuthResponse = async () => {
      handlerInvoked += 1
      return new Response(JSON.stringify({ url: 'https://wishblooms.in/' }), { status: 200 })
    }

    const sendSignOut = (cookie: string, body: string) =>
      authPost(
        new Request('https://wishblooms.in/api/auth/signout', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: 'https://wishblooms.in',
            ...(cookie ? { cookie } : {}),
          },
          body,
        }),
        { params: Promise.resolve({ nextauth: ['signout'] }) }
      )

    for (const [label, cookie, body] of [
      ['missing tag', `${nameA}=${jwtA}`, 'csrfToken=x&json=true'],
      ['malformed tag', `${nameA}=${jwtA}`, 'csrfToken=x&json=true&expectedSessionTag=bad'],
      ['mismatched tag', combined, `csrfToken=x&json=true&expectedSessionTag=${tagA}`],
      ['unreadable token', `${nameA}=corrupt.jwe.token`, `csrfToken=x&json=true&expectedSessionTag=${tagA}`],
    ] as const) {
      const res = await sendSignOut(cookie, body)
      expect(res.status).toBe(409)
      expect((await res.json()).code).toBe('SESSION_CHANGED')
      expect({ label, cookies: res.headers.getSetCookie() }).toEqual({ label, cookies: [] })
    }
    expect(handlerInvoked).toBe(0)

    // CSRF failure (trace.signout undefined) drops any session-clearing Set-Cookie header
    simulatedNextAuthResponse = async () => {
      const hdrs = new Headers()
      hdrs.append('Set-Cookie', '__Secure-next-auth.session-token=; Max-Age=0; Path=/; HttpOnly; Secure')
      return new Response(JSON.stringify({ url: 'https://wishblooms.in/api/auth/signout?csrf=true' }), {
        status: 200,
        headers: hdrs,
      })
    }
    const csrfFailRes = await sendSignOut(
      `${nameA}=${jwtA}`,
      `csrfToken=bad&json=true&expectedSessionTag=${tagA}`
    )
    expect(csrfFailRes.headers.getSetCookie()).toEqual([])

    // Revoked sign-out clears ONLY tagA cookie group, never tagB
    simulatedNextAuthResponse = async () => {
      const trace = getAuthRouteTrace()
      if (trace) trace.signout = { status: 'revoked', sid: sidA }
      return new Response(JSON.stringify({ url: 'https://wishblooms.in/' }), { status: 200 })
    }
    const okRes = await sendSignOut(
      `${nameA}=${jwtA}`,
      `csrfToken=ok&json=true&expectedSessionTag=${tagA}`
    )
    expect(okRes.status).toBe(200)
    const okCookies = okRes.headers.getSetCookie()
    expect(okCookies).toHaveLength(1)
    expect(okCookies[0]).toContain(`${nameA}=; Max-Age=0`)
    expect(okCookies[0]).toContain('; Secure')
    expect(okCookies[0]).not.toContain(tagB)

    // Stage 1C-R3 / R4: Server-authenticated HMAC floor cookie prevents older-session resurrection
    const floorB = getSessionFloorCookieName(tagB, true)
    expect(floorB).toBe(`__Secure-wb-floor.${tagB}`)
    const setFloorB = await buildSetSessionFloorCookieHeader({
      tag: tagB,
      issuedAtMs: issuedB,
      secret,
      secure: true,
      nowMs,
    })
    expect(setFloorB).toBeTruthy()
    expect(setFloorB!).toMatch(new RegExp(`^${floorB}=v1\\.${issuedB}\\.[A-Za-z0-9_-]{43};`))
    expect(setFloorB!).toContain('HttpOnly')
    expect(setFloorB!).toContain('SameSite=Lax')
    expect(setFloorB!).toContain('; Secure')
    const floorBVal = setFloorB!.split(';')[0].split('=')[1]
    const verifiedFloors = await extractVerifiedSessionFloorEntries({
      rawCookieHeader: `${floorB}=${floorBVal}`,
      secret,
      nowMs,
    })
    expect(verifiedFloors.verified).toHaveLength(1)
    expect(verifiedFloors.verified[0].issuedAtMs).toBe(issuedB)
    expect(
      buildClearedFloorCookieHeader({ entry: verifiedFloors.verified[0], secure: true })
    ).toContain(`${floorB}=; Max-Age=0`)

    // Malformed, legacy unsigned, tampered sig, wrong-tag sig, and out-of-bounds timestamps NEVER override active session A
    const futureTs = nowMs + 60 * 60 * 1000
    const expiredTs = nowMs - 8 * 24 * 60 * 60 * 1000
    const validSigForA = await signSessionFloorValue({ tag: tagA, issuedAtMs: issuedB, secret, nowMs })
    expect(validSigForA).toBeTruthy()
    const tamperedSig = `${floorB}=v1.${issuedB}.${'A'.repeat(43)}`
    const swappedTag = `${floorB}=${validSigForA}` // signature bound to tagA placed under floorB
    const unsignedLegacy = `${floorB}=9999999999999`
    const malformedVal = `${floorB}=v1.notanumber.sig`
    const outOfBoundsFuture = `${floorB}=v1.${futureTs}.${'B'.repeat(43)}`
    const outOfBoundsExpired = `${floorB}=v1.${expiredTs}.${'C'.repeat(43)}`

    for (const badFloor of [
      tamperedSig,
      swappedTag,
      unsignedLegacy,
      malformedVal,
      outOfBoundsFuture,
      outOfBoundsExpired,
    ]) {
      const sel = await selectActiveSessionCookieFromHeader({
        rawCookieHeader: `${nameA}=${jwtA}; ${badFloor}`,
        secret,
        decodeToken: ({ token, secret: key }) => decode({ token, secret: key }),
        nowMs,
      })
      expect(sel.kind).toBe('selected')
      if (sel.kind === 'selected') {
        expect(sel.group.tag).toBe(tagA)
      }
    }

    // Fail closed when SubtleCrypto is unavailable during floor verification or signing
    const origSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle')
    Object.defineProperty(globalThis.crypto, 'subtle', {
      configurable: true,
      value: undefined,
    })
    try {
      expect(
        await signSessionFloorValue({ tag: tagB, issuedAtMs: issuedB, secret, nowMs })
      ).toBeNull()
      const noCryptoSel = await selectActiveSessionCookieFromHeader({
        rawCookieHeader: `${nameA}=${jwtA}; ${floorB}=${floorBVal}`,
        secret,
        decodeToken: ({ token, secret: key }) => decode({ token, secret: key }),
        nowMs,
      })
      expect(noCryptoSel.kind).toBe('verification_unavailable')
    } finally {
      if (origSubtle) {
        Object.defineProperty(globalThis.crypto, 'subtle', origSubtle)
      } else {
        delete (globalThis.crypto as { subtle?: unknown }).subtle
      }
    }

    // A's cookie coexisting with verified B's floor (after B removed/expired/revoked) -> superseded, never resurrects A
    const superseded = await selectActiveSessionCookieFromHeader({
      rawCookieHeader: `${nameA}=${jwtA}; ${floorB}=${floorBVal}`,
      secret,
      decodeToken: ({ token, secret: key }) => decode({ token, secret: key }),
      nowMs,
    })
    expect(superseded.kind).toBe('superseded')

    // Device 2 holding A WITHOUT B's floor stays independently authenticated
    const device2 = await selectActiveSessionCookieFromHeader({
      rawCookieHeader: `${nameA}=${jwtA}`,
      secret,
      decodeToken: ({ token, secret: key }) => decode({ token, secret: key }),
      nowMs,
    })
    expect(device2.kind).toBe('selected')

    // Exact same-millisecond concurrent login tie-break is deterministic by highest tag
    const jwtASameMs = await encode({
      secret,
      token: { id: 'u1', provider: 'credentials', sid: sidA, sessionIssuedAt: issuedSame },
    })
    const jwtBSameMs = await encode({
      secret,
      token: { id: 'u2', provider: 'credentials', sid: sidB, sessionIssuedAt: issuedSame },
    })
    const floorTagHigh = tagA > tagB ? tagA : tagB
    const jwtLow = tagA > tagB ? `${nameB}=${jwtBSameMs}` : `${nameA}=${jwtASameMs}`
    const floorNameHigh = getSessionFloorCookieName(floorTagHigh, true)
    const floorValHigh = await signSessionFloorValue({
      tag: floorTagHigh,
      issuedAtMs: issuedSame,
      secret,
      nowMs,
    })
    const sameMsWinner = await selectActiveSessionCookieFromHeader({
      rawCookieHeader: `${nameA}=${jwtASameMs}; ${nameB}=${jwtBSameMs}; ${floorNameHigh}=${floorValHigh}`,
      secret,
      decodeToken: ({ token, secret: key }) => decode({ token, secret: key }),
      nowMs,
    })
    expect(sameMsWinner.kind).toBe('selected')
    if (sameMsWinner.kind === 'selected') {
      expect(sameMsWinner.group.tag).toBe(floorTagHigh)
    }
    const sameMsAfterSignOut = await selectActiveSessionCookieFromHeader({
      rawCookieHeader: `${jwtLow}; ${floorNameHigh}=${floorValHigh}`,
      secret,
      decodeToken: ({ token, secret: key }) => decode({ token, secret: key }),
      nowMs,
    })
    expect(sameMsAfterSignOut.kind).toBe('superseded')

    // Superseded cookie on sign-out returns 409 without revoking Device 2 or clearing cookies
    let supersededHandlerCalls = 0
    simulatedNextAuthResponse = async () => {
      supersededHandlerCalls += 1
      return new Response('{}', { status: 200 })
    }
    const supersededSignOut = await sendSignOut(
      `${nameA}=${jwtA}; ${floorB}=${floorBVal}`,
      `csrfToken=ok&json=true&expectedSessionTag=${tagA}`
    )
    expect(supersededSignOut.status).toBe(409)
    expect((await supersededSignOut.json()).code).toBe('SESSION_CHANGED')
    expect(supersededSignOut.headers.getSetCookie()).toEqual([])
    expect(supersededHandlerCalls).toBe(0)

    // GET /api/auth/session clears stale superseded cookie A (and any legacy unsigned floor) while leaving signed floor B intact
    const supersededSessRes = await authGet(
      new Request('https://wishblooms.in/api/auth/session', {
        headers: { cookie: `${nameA}=${jwtA}; ${floorB}=${floorBVal}` },
      }),
      { params: Promise.resolve({ nextauth: ['session'] }) }
    )
    expect(supersededSessRes.status).toBe(200)
    expect(await supersededSessRes.json()).toEqual({})
    const sessClears = supersededSessRes.headers.getSetCookie()
    expect(sessClears).toHaveLength(1)
    expect(sessClears[0]).toContain(`${nameA}=; Max-Age=0`)
    expect(sessClears[0]).toContain('; Secure')
    expect(sessClears[0]).not.toContain(floorB)

    // Fresh callback emits signed __Secure-wb-floor.<tag> alongside __Secure-wb-session.<tag> and clears old floor present in request
    const floorA = getSessionFloorCookieName(tagA, true)
    const floorAVal = await signSessionFloorValue({ tag: tagA, issuedAtMs: issuedA, secret, nowMs })
    simulatedNextAuthResponse = async () => {
      const hdrs = new Headers()
      hdrs.append('Set-Cookie', `__Secure-next-auth.session-token=${jwtB}; Path=/; HttpOnly; SameSite=Lax; Secure`)
      return new Response(JSON.stringify({ url: 'https://wishblooms.in/dashboard' }), { status: 200, headers: hdrs })
    }
    const cbRes = await authPost(
      new Request('https://wishblooms.in/api/auth/callback/credentials', {
        method: 'POST',
        headers: { cookie: `${nameA}=${jwtA}; ${floorA}=${floorAVal}` },
      }),
      { params: Promise.resolve({ nextauth: ['callback', 'credentials'] }) }
    )
    const cbCookies = cbRes.headers.getSetCookie()
    expect(cbCookies.some((c) => c.startsWith(`${nameB}=`) && c.includes('; Secure'))).toBe(true)
    expect(cbCookies.some((c) => c.startsWith(`${floorB}=v1.${issuedB}.`) && c.includes('; Secure'))).toBe(true)
    expect(cbCookies.some((c) => c.startsWith(`${nameA}=; Max-Age=0`))).toBe(true)
    expect(cbCookies.some((c) => c.startsWith(`${floorA}=; Max-Age=0`))).toBe(true)

    // Stage 1C-R5: When session-floor cryptographic verification is unavailable,
    // middleware must NOT forward any unverified session candidate as next-auth.session-token,
    // protected APIs/SSR must deny authenticated access without DB mutations, and
    // /api/auth/session + /api/auth/signout must fail closed (503) preserving cookies.
    const { default: edgeMiddleware } = await import('@/middleware')
    const { NextRequest } = await import('next/server')

    const origSubtleR5 = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle')
    Object.defineProperty(globalThis.crypto, 'subtle', {
      configurable: true,
      value: undefined,
    })
    let r5HandlerCalls = 0
    simulatedNextAuthResponse = async () => {
      r5HandlerCalls += 1
      return new Response(JSON.stringify({ user: { id: 'u1' } }), { status: 200 })
    }
    try {
      const candidateCookieHeader = `${nameA}=${jwtA}; ${floorB}=${floorBVal}`

      // 1. Middleware on protected API (/api/drafts) must strip next-auth.session-token
      const apiReq = new NextRequest('https://wishblooms.in/api/drafts', {
        headers: { cookie: candidateCookieHeader },
      })
      const apiMwRes = await edgeMiddleware(apiReq)
      const forwardedApiCookie = apiMwRes.headers.get('x-middleware-request-cookie') || ''
      expect(forwardedApiCookie).not.toContain('next-auth.session-token')

      // Downstream protected API receives no forwarded session token -> 401 and zero DB mutations
      currentSession = null
      const draftCountBefore = draftDocs.length
      const blockedDraftGet = await listDrafts(
        makeRequest('/api/drafts', { headers: { cookie: forwardedApiCookie } })
      )
      expect(blockedDraftGet.status).toBe(401)
      currentSession = null
      const blockedDraftPost = await saveDraft(
        makeRequest('/api/drafts', {
          method: 'POST',
          headers: { cookie: forwardedApiCookie },
          body: { recipientName: 'Should Not Persist' },
        })
      )
      expect(blockedDraftPost.status).toBe(401)
      expect(draftDocs.length).toBe(draftCountBefore)

      // 2. Middleware on protected SSR (/dashboard) must redirect to /auth/signin
      const ssrReq = new NextRequest('https://wishblooms.in/dashboard', {
        headers: { cookie: candidateCookieHeader },
      })
      const ssrMwRes = await edgeMiddleware(ssrReq)
      expect(ssrMwRes.status).toBe(307)
      expect(ssrMwRes.headers.get('location')).toContain('/auth/signin?callbackUrl=%2Fdashboard')

      // 3. GET /api/auth/session returns 503 SESSION_VERIFICATION_UNAVAILABLE without clearing cookies
      const unavailSessRes = await authGet(
        new Request('https://wishblooms.in/api/auth/session', {
          headers: { cookie: candidateCookieHeader },
        }),
        { params: Promise.resolve({ nextauth: ['session'] }) }
      )
      expect(unavailSessRes.status).toBe(503)
      expect((await unavailSessRes.json()).code).toBe('SESSION_VERIFICATION_UNAVAILABLE')
      expect(unavailSessRes.headers.getSetCookie()).toEqual([])
      expect(r5HandlerCalls).toBe(0)

      // 4. POST /api/auth/signout returns 503 SIGNOUT_REVOCATION_UNAVAILABLE without clearing cookies
      const unavailSignOutRes = await sendSignOut(
        candidateCookieHeader,
        `csrfToken=ok&json=true&expectedSessionTag=${tagA}`
      )
      expect(unavailSignOutRes.status).toBe(503)
      expect((await unavailSignOutRes.json()).code).toBe('SIGNOUT_REVOCATION_UNAVAILABLE')
      expect(unavailSignOutRes.headers.getSetCookie()).toEqual([])
      expect(r5HandlerCalls).toBe(0)
    } finally {
      if (origSubtleR5) {
        Object.defineProperty(globalThis.crypto, 'subtle', origSubtleR5)
      } else {
        delete (globalThis.crypto as { subtle?: unknown }).subtle
      }
    }

    // Also verify genuinely unreadable JWT (with SubtleCrypto available) is never forwarded by middleware
    const unreadableReq = new NextRequest('https://wishblooms.in/api/drafts', {
      headers: { cookie: `${nameA}=not-a-valid-jwe` },
    })
    const unreadableMwRes = await edgeMiddleware(unreadableReq)
    expect(unreadableMwRes.headers.get('x-middleware-request-cookie') || '').not.toContain(
      'next-auth.session-token'
    )

    // Stage 1C-R6: Cross-runtime (Edge-only, Node-only, simultaneous) verification failures & recovery
    // A) Edge-only failure: middleware returns 503 directly for signout, session, and protected/mixed APIs,
    //    while anonymous requests without session cookies still pass through cleanly.
    const origSubtleR6 = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle')
    Object.defineProperty(globalThis.crypto, 'subtle', {
      configurable: true,
      value: undefined,
    })
    try {
      const edgeSignOutRes = await edgeMiddleware(
        new NextRequest('https://wishblooms.in/api/auth/signout', {
          method: 'POST',
          headers: { cookie: `${nameB}=${jwtB}; ${floorB}=${floorBVal}` },
        })
      )
      expect(edgeSignOutRes.status).toBe(503)
      expect((await edgeSignOutRes.json()).code).toBe('SIGNOUT_REVOCATION_UNAVAILABLE')
      expect(edgeSignOutRes.headers.getSetCookie()).toEqual([])

      const edgeMixedApiRes = await edgeMiddleware(
        new NextRequest('https://wishblooms.in/api/wishblooms', {
          method: 'POST',
          headers: { cookie: `${nameB}=${jwtB}; ${floorB}=${floorBVal}` },
        })
      )
      expect(edgeMixedApiRes.status).toBe(503)
      expect((await edgeMixedApiRes.json()).code).toBe('SESSION_VERIFICATION_UNAVAILABLE')

      // Anonymous guest creation (no session cookies) is NOT blocked even if SubtleCrypto is unavailable
      const anonPassRes = await edgeMiddleware(
        new NextRequest('https://wishblooms.in/api/wishblooms', { method: 'POST' })
      )
      expect(anonPassRes.status).toBe(200)
    } finally {
      if (origSubtleR6) {
        Object.defineProperty(globalThis.crypto, 'subtle', origSubtleR6)
      } else {
        delete (globalThis.crypto as { subtle?: unknown }).subtle
      }
    }

    // B) Edge-unavailable header propagation to Node (Node SubtleCrypto healthy) still fails closed 503
    const nodePropSignOut = await authPost(
      new Request('https://wishblooms.in/api/auth/signout', {
        method: 'POST',
        headers: {
          cookie: `${nameB}=${jwtB}; ${floorB}=${floorBVal}`,
          'content-type': 'application/x-www-form-urlencoded',
          'x-wb-edge-verification': 'unavailable',
        },
        body: `csrfToken=ok&json=true&expectedSessionTag=${tagB}`,
      }),
      { params: Promise.resolve({ nextauth: ['signout'] }) }
    )
    expect(nodePropSignOut.status).toBe(503)
    expect((await nodePropSignOut.json()).code).toBe('SIGNOUT_REVOCATION_UNAVAILABLE')
    expect(nodePropSignOut.headers.getSetCookie()).toEqual([])

    // Spoofed x-wb-edge-verification header on an incoming client request is stripped by middleware
    const spoofedRes = await edgeMiddleware(
      new NextRequest('https://wishblooms.in/api/auth/session', {
        headers: {
          cookie: `${nameB}=${jwtB}; ${floorB}=${floorBVal}`,
          'x-wb-edge-verification': 'unavailable',
        },
      })
    )
    expect(spoofedRes.headers.get('x-middleware-request-x-wb-edge-verification')).toBeNull()

    // C) Unconfirmed Node sign-out (NextAuth returns 200 without invoking revocation) fails closed 503
    simulatedNextAuthResponse = async () =>
      new Response(JSON.stringify({ url: 'https://wishblooms.in/' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    const unconfirmedNodeSignOut = await sendSignOut(
      `${nameB}=${jwtB}; ${floorB}=${floorBVal}`,
      `csrfToken=ok&json=true&expectedSessionTag=${tagB}`
    )
    expect(unconfirmedNodeSignOut.status).toBe(503)
    expect((await unconfirmedNodeSignOut.json()).code).toBe('SIGNOUT_REVOCATION_UNAVAILABLE')
    expect(unconfirmedNodeSignOut.headers.getSetCookie()).toEqual([])

    // D) Recovery: when SubtleCrypto is healthy and revocation succeeds, sign-out returns 200 with revoked:true
    simulatedNextAuthResponse = async () => {
      await authOptions.events?.signOut?.({ token: { sid: sidB } } as never)
      return new Response(JSON.stringify({ url: 'https://wishblooms.in/' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    const recoveredSignOut = await sendSignOut(
      `${nameB}=${jwtB}; ${floorB}=${floorBVal}`,
      `csrfToken=ok&json=true&expectedSessionTag=${tagB}`
    )
    expect(recoveredSignOut.status).toBe(200)
    expect(await recoveredSignOut.json()).toEqual({
      url: 'https://wishblooms.in/',
      success: true,
      revoked: true,
    })
    expect(recoveredSignOut.headers.getSetCookie().some((c) => c.startsWith(`${nameB}=; Max-Age=0`))).toBe(true)

    // E) Session-refresh failure authError resolves storage scope to 'ambiguous', never 'anonymous'
    const { resolveSessionStorageScope } = await import('@/lib/local-draft-storage')
    expect(
      resolveSessionStorageScope(
        { authError: 'SESSION_VERIFICATION_UNAVAILABLE' },
        'unauthenticated'
      )
    ).toBe('ambiguous')
  })
})
