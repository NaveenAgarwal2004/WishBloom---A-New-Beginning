import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'
import fs from 'node:fs'
import path from 'node:path'
import mongoose from 'mongoose'
import type { Session } from 'next-auth'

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
    if (!cur[key] || typeof cur[key] !== 'object' || Array.isArray(cur[key])) {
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
      !(condition instanceof mongoose.Types.ObjectId) &&
      !Array.isArray(condition)
    ) {
      const ops = condition as Record<string, unknown>
      if ('$ne' in ops && valuesEqual(actual, ops.$ne)) return false
      if ('$exists' in ops && Boolean(ops.$exists) !== (actual !== undefined)) return false
      if (!('$ne' in ops) && !('$exists' in ops) && !valuesEqual(actual, condition)) return false
    } else if (!valuesEqual(actual, condition)) {
      return false
    }
  }
  return true
}

function makeQuery<T>(resolver: () => T) {
  const query = {
    select: () => query,
    sort: () => query,
    skip: () => query,
    limit: () => query,
    lean: () => query,
    exec: async () => resolver(),
    then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve().then(() => resolver()).then(onFulfilled, onRejected),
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
      return makeQuery(() => store.filter((d) => matchesFilter(d, filter)).map((d) => deepClone(d)))
    },
    findOne(filter: Record<string, unknown> = {}) {
      return makeQuery(() => {
        const match = store.find((d) => matchesFilter(d, filter))
        return match ? deepClone(match) : null
      })
    },
    findOneAndUpdate(
      filter: Record<string, unknown>,
      update: { $set?: Record<string, unknown> }
    ) {
      return makeQuery(() => {
        const idx = store.findIndex((d) => matchesFilter(d, filter))
        if (idx === -1) return null
        if (update.$set) {
          for (const [k, v] of Object.entries(update.$set)) {
            setByPath(store[idx], k, v)
          }
        }
        return deepClone(store[idx])
      })
    },
    findOneAndDelete(filter: Record<string, unknown>) {
      return makeQuery(() => {
        const idx = store.findIndex((d) => matchesFilter(d, filter))
        if (idx === -1) return null
        const [removed] = store.splice(idx, 1)
        return deepClone(removed)
      })
    },
    updateOne(filter: Record<string, unknown>, update: { $inc?: Record<string, number> }) {
      return makeQuery(() => {
        const idx = store.findIndex((d) => matchesFilter(d, filter))
        if (idx === -1) return { matchedCount: 0, modifiedCount: 0 }
        if (update.$inc) {
          for (const [k, v] of Object.entries(update.$inc)) {
            setByPath(store[idx], k, Number(getByPath(store[idx], k) || 0) + v)
          }
        }
        return { matchedCount: 1, modifiedCount: 1 }
      })
    },
  }
}

jest.mock('@/lib/env', () => ({
  __esModule: true,
  env: {
    MONGODB_URI: 'mongodb://localhost/stage1a-unit-mock',
    DB_NAME: 'wishbloom',
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: 'test-key',
    CLOUDINARY_API_SECRET: 'test-secret',
    BREVO_API_KEY: 'test-brevo-key',
    BREVO_SENDER_EMAIL: 'noreply@wishbloom.app',
    BREVO_SENDER_NAME: 'WishBloom',
    NEXTAUTH_SECRET: 'stage1a-test-nextauth-secret-minimum-32-chars',
    NEXTAUTH_URL: 'https://wishblooms.in',
    ALLOWED_ORIGINS: 'https://wishblooms.in,http://localhost:3000',
    NEXT_PUBLIC_BASE_URL: 'https://wishblooms.in',
    ADMIN_OWNER_KEYS: 'google:trusted-admin-1',
    NODE_ENV: 'test',
  },
  getEnv: () => ({
    MONGODB_URI: 'mongodb://localhost/stage1a-unit-mock',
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
    return `st1a${String(nanoidCounter).padStart(6, '0')}x`.slice(0, Math.max(len, 8))
  },
}))

const emailQuotaDocs: DocRecord[] = []

function createEmailQuotaMock(store: DocRecord[]) {
  return {
    async updateOne(
      filter: { _id: string },
      update: { $setOnInsert?: Record<string, unknown> },
      options: { upsert?: boolean } = {}
    ) {
      const idx = store.findIndex((d) => d._id === filter._id)
      if (idx === -1 && options.upsert) {
        store.push({
          _id: filter._id,
          ...(update.$setOnInsert ? deepClone(update.$setOnInsert) : {}),
        })
      }
      return { acknowledged: true }
    },
    findOneAndUpdate(
      filter: { _id: string; count?: { $lt?: number; $gt?: number } },
      update: { $inc?: { count?: number }; $setOnInsert?: Record<string, unknown> },
      options: { upsert?: boolean; new?: boolean } = {}
    ) {
      const execute = () => {
        const idx = store.findIndex((d) => d._id === filter._id)
        if (idx === -1) {
          if (!options.upsert) return null
          const doc: DocRecord = {
            _id: filter._id,
            ...(update.$setOnInsert ? deepClone(update.$setOnInsert) : {}),
            count: update.$inc?.count ?? 0,
          }
          store.push(doc)
          return deepClone(doc)
        }

        const current = store[idx]
        const curCount = Number(current.count || 0)
        if (filter.count?.$lt !== undefined && !(curCount < filter.count.$lt)) {
          return null
        }
        if (filter.count?.$gt !== undefined && !(curCount > filter.count.$gt)) {
          return null
        }
        current.count = curCount + Number(update.$inc?.count ?? 0)
        return deepClone(current)
      }

      const promise = Promise.resolve().then(execute)
      return Object.assign(promise, {
        lean: () => promise,
      })
    },
  }
}

jest.mock('@/lib/mongodb', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}))

jest.mock('@/lib/mongodb-client', () => ({
  __esModule: true,
  resolvedMongoDbName: 'wishbloom_stage1a_mock',
  default: Promise.resolve({}),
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

jest.mock('@/models/EmailQuota', () => ({
  __esModule: true,
  default: createEmailQuotaMock(emailQuotaDocs),
}))

const mockRedirect = jest.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`)
})

jest.mock('next/navigation', () => ({
  __esModule: true,
  redirect: (url: string) => mockRedirect(url),
  notFound: jest.fn(() => {
    throw new Error('NEXT_NOT_FOUND')
  }),
}))

jest.mock('@/app/dashboard/DashboardClient', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => props,
}))

jest.mock('@/app/[id]/WishBloomView', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => props,
}))

jest.mock('@/components/ErrorBoundary', () => ({
  __esModule: true,
  default: ({ children }: { children: unknown }) => children,
}))

jest.mock('@/lib/rate-limit', () => ({
  __esModule: true,
  rateLimiters: {
    authenticated: { limit: async () => ({ success: true, limit: 60, remaining: 59, reset: 0 }) },
    public: { limit: async () => ({ success: true, limit: 30, remaining: 29, reset: 0 }) },
    email: { limit: async () => ({ success: true, limit: 10, remaining: 9, reset: 0 }) },
    emailPerCreator: { limit: async () => ({ success: true, limit: 10, remaining: 9, reset: 0 }) },
    emailPerPublication: { limit: async () => ({ success: true, limit: 10, remaining: 9, reset: 0 }) },
    emailPerCapability: { limit: async () => ({ success: true, limit: 5, remaining: 4, reset: 0 }) },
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

import { POST as createWishBloom, GET as listWishBlooms } from '@/app/api/wishblooms/route'
import { PATCH as patchWishBloom, DELETE as deleteWishBloom, GET as getWishBloom } from '@/app/api/wishblooms/[id]/route'
import { GET as listDrafts } from '@/app/api/drafts/route'
import { POST as publishDraft } from '@/app/api/drafts/[id]/publish/route'
import { POST as sendEmail } from '@/app/api/email/route'
import { authorizeBlogAdmin } from '@/lib/blogAdmin'
import { issueEmailShareToken, verifyEmailShareToken } from '@/lib/email-capability'
import { brevoEmailService } from '@/lib/email/brevo'
import DashboardPage from '@/app/dashboard/page'
import WishBloomPage from '@/app/[id]/page'

function makeSession(opts: {
  id: string
  email: string
  name: string
  provider?: 'google' | 'credentials'
}): Session {
  return {
    expires: new Date(Date.now() + 3600_000).toISOString(),
    user: {
      id: opts.id,
      email: opts.email,
      name: opts.name,
      role: 'user',
      ...(opts.provider ? { provider: opts.provider } : {}),
    },
  } as Session
}

function makeRequest(
  pathOrUrl: string,
  init: { method?: string; origin?: string; body?: unknown } = {}
): Request {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `https://wishblooms.in${pathOrUrl}`
  const headers = new Headers()
  headers.set('content-type', 'application/json')
  if (init.method && init.method !== 'GET') {
    headers.set('origin', init.origin ?? 'https://wishblooms.in')
  } else if (init.origin) {
    headers.set('origin', init.origin)
  }

  return new Request(url, {
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  })
}

function makeValidCreatePayload(overrides: Record<string, unknown> = {}) {
  return {
    recipientName: 'Priya',
    introMessage: 'Wishing you a warm and joyful birthday celebration.',
    createdBy: { id: 'client-1', name: 'Asha', email: 'asha@example.com' },
    memories: [
      {
        title: 'First Trip',
        description: 'Laughing through the rain on our first road trip.',
        date: '2024-02-10',
        type: 'standard',
        contributor: { id: 'client-1', name: 'Asha' },
      },
      {
        title: 'Coffee Mornings',
        description: 'Catching up over cardamom chai before exams.',
        date: '2024-04-02',
        type: 'standard',
        contributor: { id: 'client-2', name: 'Dev' },
      },
      {
        title: 'Late Night Bake',
        description: 'Frosting that tilted birthday cake at midnight.',
        date: '2024-07-18',
        type: 'featured',
        contributor: { id: 'client-1', name: 'Asha' },
      },
    ],
    messages: [
      {
        type: 'letter',
        date: '2024-12-01',
        content: 'Thank you for bringing light to every room you enter.',
        signature: 'Asha',
        contributor: { id: 'client-1', name: 'Asha' },
      },
    ],
    ...overrides,
  }
}

describe('WishBloom Stage 1A Security, Email Capability, Privacy & Legacy Compatibility', () => {
  const originalFetch = global.fetch

  beforeEach(() => {
    wishbloomDocs.length = 0
    draftDocs.length = 0
    emailQuotaDocs.length = 0
    currentSession = null
    nanoidCounter = 0
    mockRedirect.mockClear()
    process.env.ADMIN_OWNER_KEYS = 'google:trusted-admin-1'
  })

  afterEach(() => {
    global.fetch = originalFetch
  })

  describe('Task 2 — Scoped /api/email Authorization, URL Restriction & HTML Escaping', () => {
    it('blocks unauthenticated relay without shareToken, cross-origin callers, external phishing URLs, and tampered/archived tokens', async () => {
      const fetchMock = jest.fn(async () =>
        new Response(JSON.stringify({ messageId: 'msg-should-not-send' }), { status: 201 })
      )
      global.fetch = fetchMock as unknown as typeof fetch

      currentSession = null
      const createRes = await createWishBloom(
        makeRequest('/api/wishblooms', {
          method: 'POST',
          body: {
            ...makeValidCreatePayload(),
            creationId: `cr_${'a'.repeat(48)}`,
            creationCapability: `ap_${'b'.repeat(64)}`,
          },
        })
      )
      expect(createRes.status).toBe(201)
      const createJson = await createRes.json()
      const slug = createJson.wishbloom.uniqueUrl as string
      const capabilityToken = createJson.wishbloom.emailCapabilityToken as string
      expect(capabilityToken).toMatch(/^wb_email_v1\./)

      // 1. Cross-origin blocked -> 403
      const csrfRes = await sendEmail(
        makeRequest('/api/email', {
          method: 'POST',
          origin: 'https://evil.example',
          body: {
            recipientEmail: 'priya@example.com',
            recipientName: 'Priya',
            wishbloomUrl: `https://wishblooms.in/${slug}`,
            senderName: 'Asha',
            shareToken: capabilityToken,
          },
        })
      )
      expect(csrfRes.status).toBe(403)

      // 2. Unauthenticated without token blocked -> 401
      const noTokenRes = await sendEmail(
        makeRequest('/api/email', {
          method: 'POST',
          body: {
            recipientEmail: 'priya@example.com',
            recipientName: 'Priya',
            wishbloomUrl: `https://wishblooms.in/${slug}`,
            senderName: 'Asha',
          },
        })
      )
      expect(noTokenRes.status).toBe(401)

      // 3. External phishing wishbloomUrl blocked even with token -> 400
      const phishRes = await sendEmail(
        makeRequest('/api/email', {
          method: 'POST',
          body: {
            recipientEmail: 'priya@example.com',
            recipientName: 'Priya',
            wishbloomUrl: `https://evil-phish.example/${slug}`,
            senderName: 'Asha',
            shareToken: capabilityToken,
          },
        })
      )
      expect(phishRes.status).toBe(400)

      // 4. Reserved internal route blocked -> 400
      const reservedRes = await sendEmail(
        makeRequest('/api/email', {
          method: 'POST',
          body: {
            recipientEmail: 'priya@example.com',
            recipientName: 'Priya',
            wishbloomUrl: 'https://wishblooms.in/dashboard',
            senderName: 'Asha',
            shareToken: capabilityToken,
          },
        })
      )
      expect(reservedRes.status).toBe(400)

      // 5. Tampered or wrong-slug token blocked -> 403
      const tamperedRes = await sendEmail(
        makeRequest('/api/email', {
          method: 'POST',
          body: {
            recipientEmail: 'priya@example.com',
            recipientName: 'Priya',
            wishbloomUrl: `https://wishblooms.in/${slug}`,
            senderName: 'Asha',
            shareToken: `${capabilityToken}tampered`,
          },
        })
      )
      expect(tamperedRes.status).toBe(403)

      // 6. Legitimate anonymous creator with issued shareToken -> 200 and HTML-escapes XSS payloads
      const okRes = await sendEmail(
        makeRequest('/api/email', {
          method: 'POST',
          body: {
            recipientEmail: 'priya@example.com',
            recipientName: 'Priya <script>alert(1)</script>',
            wishbloomUrl: `https://wishblooms.in/${slug}`,
            senderName: 'Asha "Bestie"',
            customMessage: 'Love <b>always</b> & forever!',
            shareToken: capabilityToken,
          },
        })
      )
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get('cache-control')).toContain('no-store')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const brevoInit = (fetchMock.mock.calls[0] as unknown[])[1] as { body: string }
      const sentBody = JSON.parse(brevoInit.body) as { htmlContent: string }
      expect(sentBody.htmlContent).not.toContain('<script>')
      expect(sentBody.htmlContent).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(sentBody.htmlContent).toContain('&lt;b&gt;always&lt;/b&gt; &amp; forever!')

      // 7. Archived WishBloom blocks subsequent share even with valid token -> 404
      wishbloomDocs[0].isArchived = true
      const archivedRes = await sendEmail(
        makeRequest('/api/email', {
          method: 'POST',
          body: {
            recipientEmail: 'priya@example.com',
            recipientName: 'Priya',
            wishbloomUrl: `https://wishblooms.in/${slug}`,
            senderName: 'Asha',
            shareToken: capabilityToken,
          },
        })
      )
      expect(archivedRes.status).toBe(404)
    })

    it('restricts owner-scoped email tokens and session-based email sharing across accounts', async () => {
      const fetchMock = jest.fn(async () =>
        new Response(JSON.stringify({ messageId: 'owner-msg-1' }), { status: 201 })
      )
      global.fetch = fetchMock as unknown as typeof fetch

      const aliceSession = makeSession({
        id: 'alice-oauth-1',
        email: 'alice@example.com',
        name: 'Alice',
        provider: 'google',
      })
      const bobSession = makeSession({
        id: 'bob-cred-2',
        email: 'bob@example.com',
        name: 'Bob',
        provider: 'credentials',
      })

      currentSession = aliceSession
      const createRes = await createWishBloom(
        makeRequest('/api/wishblooms', {
          method: 'POST',
          body: {
            ...makeValidCreatePayload(),
            creationId: `cr_${'c'.repeat(48)}`,
          },
        })
      )
      const created = await createRes.json()
      const slug = created.wishbloom.uniqueUrl as string
      const aliceToken = created.wishbloom.emailCapabilityToken as string

      // Bob cannot send without token -> 404 (no ownership oracle)
      currentSession = bobSession
      const bobNoToken = await sendEmail(
        makeRequest('/api/email', {
          method: 'POST',
          body: {
            recipientEmail: 'priya@example.com',
            recipientName: 'Priya',
            wishbloomUrl: `https://wishblooms.in/${slug}`,
            senderName: 'Bob',
          },
        })
      )
      expect(bobNoToken.status).toBe(404)

      // Bob cannot replay Alice's owner-bound capability token -> 403
      const bobStolenToken = await sendEmail(
        makeRequest('/api/email', {
          method: 'POST',
          body: {
            recipientEmail: 'priya@example.com',
            recipientName: 'Priya',
            wishbloomUrl: `https://wishblooms.in/${slug}`,
            senderName: 'Bob',
            shareToken: aliceToken,
          },
        })
      )
      expect(bobStolenToken.status).toBe(403)

      // Alice can share via authenticated ownership even without token -> 200
      currentSession = aliceSession
      const aliceOwnerRes = await sendEmail(
        makeRequest('/api/email', {
          method: 'POST',
          body: {
            recipientEmail: 'priya@example.com',
            recipientName: 'Priya',
            wishbloomUrl: `https://wishblooms.in/${slug}`,
            senderName: 'Alice',
          },
        })
      )
      expect(aliceOwnerRes.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // Expired capability token rejected directly
      const expiredToken = issueEmailShareToken({
        uniqueUrl: slug,
        scope: 'google:alice-oauth-1',
        nowMs: Date.now() - 25 * 60 * 60 * 1000,
      })
      expect(
        verifyEmailShareToken({
          token: expiredToken,
          uniqueUrl: slug,
          authState: {
            status: 'authenticated',
            owner: {
              ownerKey: 'google:alice-oauth-1',
              provider: 'google',
              accountId: 'alice-oauth-1',
            },
          },
        })
      ).toBe(false)

      void brevoEmailService
    })
  })

  describe('Task 3 — Monetag Disablement, Third-Party Badges, CSP & Privacy Policy', () => {
    it('hard-disables Monetag, removes external SaaSHub CDN image, tightens CSP, and fixes Privacy Policy wording', () => {
      const root = process.cwd()

      const monetagSrc = fs.readFileSync(path.join(root, 'components/MonetagScript.tsx'), 'utf8')
      expect(monetagSrc).toContain('export const MONETAG_ENABLED = false')
      expect(monetagSrc).toContain('if (!MONETAG_ENABLED)')

      const blogLayoutSrc = fs.readFileSync(path.join(root, 'app/blog/layout.tsx'), 'utf8')
      expect(blogLayoutSrc).not.toContain('MonetagScript')

      const rootLayoutSrc = fs.readFileSync(path.join(root, 'app/layout.tsx'), 'utf8')
      expect(rootLayoutSrc).not.toContain("'monetag'")

      const footerSrc = fs.readFileSync(path.join(root, 'components/Footer.tsx'), 'utf8')
      expect(footerSrc).not.toContain('cdn-b.saashub.com')

      const nextConfigSrc = fs.readFileSync(path.join(root, 'next.config.mjs'), 'utf8')
      expect(nextConfigSrc).not.toContain('nap5k.com')
      expect(nextConfigSrc).not.toContain('n6wxm.com')
      expect(nextConfigSrc).not.toContain('3nbf4.com')
      expect(nextConfigSrc).not.toContain('https://*.com')
      expect(nextConfigSrc).not.toContain('https://*.net')

      const privacySrc = fs.readFileSync(path.join(root, 'app/privacy/page.tsx'), 'utf8')
      expect(privacySrc).toContain('December 2026')
      expect(privacySrc).toContain('Optional Performance Analytics (Consent Required)')
      expect(privacySrc).not.toMatch(/We use essential cookies to:[\s\S]*Vercel Analytics/)
    })
  })

  describe('Task 4 — Legacy-User Compatibility Matrix (No Automatic Migration / Backfill)', () => {
    it('fails closed on provider-less legacy sessions across API & Dashboard SSR', async () => {
      currentSession = makeSession({
        id: 'legacy-session-only-id',
        email: 'legacy@example.com',
        name: 'Legacy User',
        // Missing `provider`
      })

      const bloomsRes = await listWishBlooms(makeRequest('/api/wishblooms'))
      expect(bloomsRes.status).toBe(401)
      expect((await bloomsRes.json()).code).toBe('SESSION_RENEWAL_REQUIRED')

      const draftsRes = await listDrafts(makeRequest('/api/drafts'))
      expect(draftsRes.status).toBe(401)
      expect((await draftsRes.json()).code).toBe('SESSION_RENEWAL_REQUIRED')

      await expect(DashboardPage()).rejects.toThrow(
        'NEXT_REDIRECT:/auth/signin?error=SessionRenewalRequired&callbackUrl=/dashboard'
      )
    })

    it('keeps historical unverified WishBlooms read-only without granting ownership by email', async () => {
      const legacyId = new mongoose.Types.ObjectId()
      wishbloomDocs.push({
        _id: legacyId,
        recipientName: 'Nadia',
        introMessage: 'Happy milestone birthday!',
        uniqueUrl: 'legacybook123',
        createdBy: {
          id: 'matching-id-no-ownership',
          name: 'Original Author',
          email: 'same-email@example.com',
        },
        contributors: [{ id: 'matching-id-no-ownership', name: 'Original Author', contributionCount: 1 }],
        memories: [],
        messages: [],
        celebrationWishPhrases: ['Cheers!'],
        createdDate: new Date('2025-11-01'),
        viewCount: 3,
        isArchived: false,
      })

      // Public SSR/[id] renders legacy book without exposing email
      const viewRes = (await WishBloomPage({
        params: Promise.resolve({ id: 'legacybook123' }),
      })) as unknown as {
        props: { children: { props: { wishbloom: unknown } } }
      }
      expect(JSON.stringify(viewRes)).not.toContain('same-email@example.com')

      const publicGet = await getWishBloom(makeRequest('/api/wishblooms/legacybook123'), {
        params: Promise.resolve({ id: 'legacybook123' }),
      })
      expect(publicGet.status).toBe(200)
      expect(JSON.stringify(await publicGet.json())).not.toContain('same-email@example.com')

      // Sign in with identical email via credentials (different ID) -> Dashboard does NOT show unowned email match; PATCH/DELETE fail closed
      currentSession = makeSession({
        id: 'new-cred-user-99',
        email: 'same-email@example.com',
        name: 'Different Account',
        provider: 'credentials',
      })

      const dashProps = (await DashboardPage()) as unknown as {
        props: { children: { props: { blooms: Array<{ ownershipStatus: string }> } } }
      }
      expect(dashProps.props.children.props.blooms).toHaveLength(0)

      const patchRes = await patchWishBloom(
        makeRequest('/api/wishblooms/legacybook123', {
          method: 'PATCH',
          body: { recipientName: 'Tampered' },
        }),
        { params: Promise.resolve({ id: 'legacybook123' }) }
      )
      expect(patchRes.status).toBe(404)

      const delRes = await deleteWishBloom(
        makeRequest('/api/wishblooms/legacybook123', { method: 'DELETE' }),
        { params: Promise.resolve({ id: 'legacybook123' }) }
      )
      expect(delRes.status).toBe(404)

      // Matching accountId on historical doc lists read-only (`legacy-unverified`) in Dashboard, still immutable via API
      currentSession = makeSession({
        id: 'matching-id-no-ownership',
        email: 'same-email@example.com',
        name: 'Original Author',
        provider: 'google',
      })
      const ownerDashProps = (await DashboardPage()) as unknown as {
        props: { children: { props: { blooms: Array<{ ownershipStatus: string }> } } }
      }
      expect(ownerDashProps.props.children.props.blooms).toHaveLength(1)
      expect(ownerDashProps.props.children.props.blooms[0].ownershipStatus).toBe('legacy-unverified')

      const legacyPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/legacybook123', {
          method: 'PATCH',
          body: { recipientName: 'No Backfill' },
        }),
        { params: Promise.resolve({ id: 'legacybook123' }) }
      )
      expect(legacyPatch.status).toBe(404)
    })

    it('keeps email-only historical drafts inaccessible even to matching emails and requires verified Google admin keys', async () => {
      const legacyDraftId = new mongoose.Types.ObjectId()
      draftDocs.push({
        _id: legacyDraftId,
        userId: 'trusted-admin@example.com',
        step: 2,
        progress: 40,
        payload: makeValidCreatePayload(),
        lastUpdated: new Date('2025-11-15'),
        expiresAt: new Date(Date.now() + 86400_000),
      })

      // Credentials user with same email cannot read or publish historical email-only draft, nor pass admin auth
      currentSession = makeSession({
        id: 'trusted-admin-1',
        email: 'trusted-admin@example.com',
        name: 'Admin Imposter',
        provider: 'credentials',
      })

      const draftsListRes = await listDrafts(makeRequest('/api/drafts'))
      expect(draftsListRes.status).toBe(200)
      expect((await draftsListRes.json()).drafts).toHaveLength(0)

      const pubLegacyRes = await publishDraft(
        makeRequest(`/api/drafts/${legacyDraftId.toHexString()}/publish`, { method: 'POST' }),
        { params: Promise.resolve({ id: legacyDraftId.toHexString() }) }
      )
      expect(pubLegacyRes.status).toBe(404)

      const credAdminAuth = await authorizeBlogAdmin()
      expect(credAdminAuth).toEqual({ authorized: false, status: 403, session: null })

      // Verified Google admin passes
      currentSession = makeSession({
        id: 'trusted-admin-1',
        email: 'trusted-admin@example.com',
        name: 'Trusted Admin',
        provider: 'google',
      })
      const googleAdminAuth = await authorizeBlogAdmin()
      expect(googleAdminAuth.authorized).toBe(true)
    })
  })

  describe('Task 1 & 5 — Preview Isolation & Lighthouse Artifact Retention Configuration', () => {
    it('disables Vercel preview deployments on Stage 1A branch and retains Lighthouse artifacts on failure', () => {
      const root = process.cwd()

      const vercelJson = JSON.parse(
        fs.readFileSync(path.join(root, 'vercel.json'), 'utf8')
      ) as { git?: { deploymentEnabled?: Record<string, boolean> } }
      expect(vercelJson.git?.deploymentEnabled?.['fix/wb-release-stage1a']).toBe(false)
      expect(vercelJson.git?.deploymentEnabled?.main).toBe(true)

      const ciYml = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8')
      expect(ciYml).toContain('fix/wb-release-stage1a')
      expect(ciYml).toContain('include-hidden-files: true')
      expect(ciYml).toContain('lhci_reports/')

      const lhciRc = JSON.parse(
        fs.readFileSync(path.join(root, 'lighthouserc.json'), 'utf8')
      ) as { ci: { assert: { assertions: Record<string, unknown> }; upload: { target: string; outputDir: string } } }
      expect(lhciRc.ci.upload.target).toBe('filesystem')
      expect(lhciRc.ci.upload.outputDir).toBe('lhci_reports')
      expect(lhciRc.ci.assert.assertions['categories:performance']).toEqual(['error', { minScore: 0.8 }])
    })
  })
})
