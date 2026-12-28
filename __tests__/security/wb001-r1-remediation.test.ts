import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'
import mongoose from 'mongoose'
import type { Session } from 'next-auth'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import fs from 'node:fs'
import path from 'node:path'

// ---------------------------------------------------------------------------
// Stateful isolated in-memory stores for WB-001-R1 verification
// ---------------------------------------------------------------------------

type DocRecord = Record<string, unknown>

const wishbloomDocs: DocRecord[] = []
const draftDocs: DocRecord[] = []
const blogDocs: DocRecord[] = []
const userDocs: DocRecord[] = []
const authSessionDocs: DocRecord[] = []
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

function deleteByPath(obj: Record<string, unknown>, dotPath: string): void {
  const parts = dotPath.split('.')
  let cur: unknown = obj
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur || typeof cur !== 'object') return
    cur = (cur as Record<string, unknown>)[parts[i]]
  }
  if (cur && typeof cur === 'object') {
    delete (cur as Record<string, unknown>)[parts[parts.length - 1]]
  }
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime()
  }
  if (a instanceof mongoose.Types.ObjectId || b instanceof mongoose.Types.ObjectId) {
    return String(a) === String(b)
  }
  return a === b
}

function matchesFilter(doc: DocRecord, filter: Record<string, unknown>): boolean {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$or') {
      if (!Array.isArray(condition)) return false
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
      if ('$lte' in ops && (!(actual instanceof Date) || actual.getTime() > (ops.$lte as Date).getTime())) {
        return false
      }
    } else if (!valuesEqual(actual, condition)) {
      return false
    }
  }
  return true
}

function applyProjection(doc: DocRecord, projectionSpec?: unknown): DocRecord {
  const out = deepClone(doc)
  if (!projectionSpec || typeof projectionSpec !== 'string') return out
  const tokens = projectionSpec.trim().split(/\s+/).filter(Boolean)
  const excludes = tokens.filter((t) => t.startsWith('-')).map((t) => t.slice(1))
  const includes = tokens.filter((t) => !t.startsWith('-'))

  if (includes.length > 0) {
    const projected: DocRecord = {}
    if (!excludes.includes('_id') && '_id' in out) projected._id = out._id
    for (const p of includes) {
      const val = getByPath(out, p)
      if (val !== undefined) setByPath(projected, p, val)
    }
    return projected
  }

  for (const ex of excludes) {
    deleteByPath(out, ex)
  }
  return out
}

function makeQuery<T>(resolver: (projection?: unknown) => T) {
  let projectionSpec: unknown
  let sortSpec: Record<string, number> | null = null
  let limitCount: number | null = null

  const execute = () => {
    const res = resolver(projectionSpec)
    if (Array.isArray(res)) {
      let arr = [...res]
      if (sortSpec) {
        const entries = Object.entries(sortSpec)
        arr.sort((a, b) => {
          for (const [f, dir] of entries) {
            const va = getByPath(a, f)
            const vb = getByPath(b, f)
            const ta = va instanceof Date ? va.getTime() : String(va ?? '')
            const tb = vb instanceof Date ? vb.getTime() : String(vb ?? '')
            if (ta < tb) return dir >= 0 ? -1 : 1
            if (ta > tb) return dir >= 0 ? 1 : -1
          }
          return 0
        })
      }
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
    then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
      return Promise.resolve().then(() => execute()).then(onFulfilled, onRejected)
    },
  }
  return query
}

function createModelMock(store: DocRecord[]) {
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
      const found = store.find((d) => matchesFilter(d, filter))
      return found ? { _id: found._id } : null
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
    findOneAndUpdate(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: { new?: boolean; returnDocument?: 'before' | 'after' }
    ) {
      return makeQuery((proj) => {
        const idx = store.findIndex((d) => matchesFilter(d, filter))
        if (idx === -1) return null
        const target = store[idx]
        const before = deepClone(target)
        if (update.$set && typeof update.$set === 'object') {
          for (const [k, v] of Object.entries(update.$set as Record<string, unknown>)) {
            setByPath(target, k, v)
          }
          target.updatedAt = new Date()
        }
        return applyProjection(options?.returnDocument === 'after' || options?.new ? target : before, proj)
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
    updateOne() {
      return makeQuery(() => ({ matchedCount: 1, modifiedCount: 1 }))
    },
  }
}

jest.mock('@/lib/env', () => ({
  __esModule: true,
  isDev: false,
  env: {
    MONGODB_URI: 'mongodb://localhost/wb001-r1-mock',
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
    MONGODB_URI: 'mongodb://localhost/wb001-r1-mock',
    DB_NAME: 'wishbloom',
    NEXT_PUBLIC_BASE_URL: 'https://wishblooms.in',
    NODE_ENV: 'test',
  }),
}))

jest.mock('@/lib/logger', () => ({
  __esModule: true,
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

jest.mock('nanoid', () => ({
  nanoid: (len = 10) => {
    nanoidCounter += 1
    return `r1nano${String(nanoidCounter).padStart(5, '0')}`.slice(0, Math.max(len, 8))
  },
}))

jest.mock('@/lib/mongodb', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}))

jest.mock('@/lib/mongodb-client', () => ({
  __esModule: true,
  resolvedMongoDbName: 'wishbloom',
  default: Promise.resolve({}),
}))

jest.mock('@/lib/auth-mongodb-adapter', () => ({
  __esModule: true,
  WishBloomMongoDBAdapter: jest.fn(() => ({})),
}))

jest.mock('next-auth/next', () => ({
  __esModule: true,
  getServerSession: jest.fn(async () => currentSession),
}))

jest.mock('@/models/WishBloom', () => ({
  __esModule: true,
  default: createModelMock(wishbloomDocs),
}))

jest.mock('@/models/Draft', () => ({
  __esModule: true,
  default: createModelMock(draftDocs),
}))

jest.mock('@/models/BlogPost', () => ({
  __esModule: true,
  default: createModelMock(blogDocs),
}))

jest.mock('@/models/User', () => ({
  __esModule: true,
  default: createModelMock(userDocs),
}))

jest.mock('@/models/AuthSession', () => ({
  __esModule: true,
  default: createModelMock(authSessionDocs),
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

const mockRevalidatePath = jest.fn()
jest.mock('next/cache', () => ({
  __esModule: true,
  revalidatePath: (targetPath: string) => mockRevalidatePath(targetPath),
}))

const mockRedirect = jest.fn((url: string) => {
  const err = new Error(`NEXT_REDIRECT:${url}`) as Error & { digest?: string }
  err.digest = `NEXT_REDIRECT;${url}`
  throw err
})

jest.mock('next/navigation', () => ({
  __esModule: true,
  redirect: (url: string) => mockRedirect(url),
  notFound: jest.fn(() => {
    throw new Error('NEXT_NOT_FOUND')
  }),
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/',
}))

const mockSignOut = jest.fn(async (opts?: unknown) => {
  void opts
})
const mockGetCsrfToken = jest.fn(async () => 'csrf_test_token_r1')
jest.mock('next-auth/react', () => ({
  __esModule: true,
  signIn: jest.fn(),
  signOut: (opts?: unknown) => mockSignOut(opts),
  getCsrfToken: () => mockGetCsrfToken(),
  useSession: () => ({
    data: {
      user: { name: 'Tester', email: 'tester@example.com' },
      sessionTag: '0123456789abcdef',
    },
    status: 'authenticated',
  }),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href, ...rest }, children),
}))

jest.mock('sonner', () => ({
  __esModule: true,
  toast: { success: jest.fn(), error: jest.fn() },
}))

jest.mock('@/components/dashboard/DraftsSection', () => ({
  __esModule: true,
  default: () => React.createElement('div', null, 'Drafts'),
}))

jest.mock('@/components/dashboard/IndexingDashboard', () => ({
  __esModule: true,
  default: () => React.createElement('div', { 'data-testid': 'indexing-dashboard' }, 'GSC Indexing'),
}))

jest.mock('@react-pdf/renderer', () => ({
  __esModule: true,
  pdf: jest.fn(),
}))

jest.mock('@/components/pdf/HeirloomDocument', () => ({
  __esModule: true,
  default: () => React.createElement('div', null, 'PDF'),
}))

jest.mock('@/components/blog/BlogPostList', () => ({
  __esModule: true,
  default: () => React.createElement('div', null, 'BlogPostList'),
}))

jest.mock('@/components/blog/BlogEditorForm', () => ({
  __esModule: true,
  default: () => React.createElement('div', null, 'BlogEditorForm'),
}))

import { authOptions, getCurrentUser, requireAdmin } from '@/lib/auth'
import {
  authorizeBlogAdmin,
  isTrustedAdminSession,
  parseTrustedAdminOwnerKeys,
  requireBlogAdmin,
} from '@/lib/blogAdmin'
import {
  normalizeContributorsAndItems,
  resolveAuthenticatedOwner,
  resolveSessionOwnershipState,
} from '@/lib/ownership'
import { clearSensitiveBrowserCaches } from '@/lib/cache-cleanup'
import { handleSensitiveCacheCleanup } from '@/worker/index'
import { POST as signupHandler } from '@/app/api/auth/signup/route'
import { GET as listBlogPosts, POST as createBlogPost } from '@/app/api/blog/route'
import {
  GET as getBlogPost,
  PATCH as patchBlogPost,
  DELETE as deleteBlogPost,
} from '@/app/api/blog/[slug]/route'
import { GET as getGscStatus } from '@/app/api/admin/gsc/route'
import { GET as listDrafts, POST as saveDraft } from '@/app/api/drafts/route'
import { GET as getDraft, DELETE as deleteDraft } from '@/app/api/drafts/[id]/route'
import { POST as publishDraft } from '@/app/api/drafts/[id]/publish/route'
import { POST as createWishBloom } from '@/app/api/wishblooms/route'
import { PATCH as patchWishBloom } from '@/app/api/wishblooms/[id]/route'
import DashboardPage from '@/app/dashboard/page'
import DashboardClient from '@/app/dashboard/DashboardClient'
import BlogManagerPage from '@/app/dashboard/blog/page'
import Navigation from '@/components/Navigation'

function makeSession(opts: {
  id?: string
  email?: string
  name?: string
  provider?: 'google' | 'credentials'
}): Session {
  return {
    user: {
      ...(opts.id !== undefined ? { id: opts.id } : {}),
      ...(opts.email !== undefined ? { email: opts.email } : {}),
      ...(opts.name !== undefined ? { name: opts.name } : {}),
      ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
    } as Session['user'],
    expires: '2099-01-01T00:00:00.000Z',
  }
}

function makeRequest(
  pathName: string,
  opts: { method?: string; body?: unknown; origin?: string } = {}
): Request {
  const headers = new Headers()
  headers.set('origin', opts.origin ?? 'https://wishblooms.in')
  if (opts.body !== undefined) headers.set('content-type', 'application/json')
  return new Request(`https://wishblooms.in${pathName}`, {
    method: opts.method || 'GET',
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
}

function makeValidPublishPayload() {
  return {
    recipientName: 'Aarav',
    introMessage:
      'Happy birthday Aarav! Here is a collection of memories and wishes from friends.',
    createdBy: {
      id: 'client-creator-1',
      name: 'Neha',
      email: 'neha@example.com',
    },
    memories: [
      {
        title: 'M1',
        description: 'Warm sunset walk by the sea together.',
        date: '2025-01-01',
        type: 'featured',
        tags: ['milestone'],
        contributor: { id: 'client-creator-1', name: 'Neha', email: 'neha@example.com' },
      },
      {
        title: 'M2',
        description: 'Laughing over midnight coffee in winter.',
        date: '2025-02-01',
        type: 'standard',
        tags: ['nostalgic'],
        contributor: { id: 'friend-2', name: 'Karan', email: 'karan@example.com' },
      },
      {
        title: 'M3',
        description: 'Birthday cake sparklers under string lights.',
        date: '2025-03-01',
        type: 'quote',
        tags: ['celebration'],
        contributor: { id: 'friend-2', name: 'Karan', email: 'karan@example.com' },
      },
    ],
    messages: [
      {
        type: 'letter',
        content: 'Wishing you endless happiness, warmth, and peaceful mornings ahead!',
        signature: 'Neha',
        date: '2025-04-01',
        contributor: { id: 'client-creator-1', name: 'Neha', email: 'neha@example.com' },
      },
    ],
    celebrationWishPhrases: ['More joy ahead'],
  }
}

const originalAdminEnv = process.env.ADMIN_OWNER_KEYS

beforeEach(() => {
  wishbloomDocs.length = 0
  draftDocs.length = 0
  blogDocs.length = 0
  userDocs.length = 0
  authSessionDocs.length = 0
  currentSession = null
  nanoidCounter = 0
  delete process.env.ADMIN_OWNER_KEYS
  jest.clearAllMocks()
})

afterEach(() => {
  if (originalAdminEnv === undefined) {
    delete process.env.ADMIN_OWNER_KEYS
  } else {
    process.env.ADMIN_OWNER_KEYS = originalAdminEnv
  }
})

describe('WB-001-R1 Remediation Verification Suite', () => {
  describe('1. P0 — Administrative identity authorization (fail-closed, provider-verified)', () => {
    it('fails closed when ADMIN_OWNER_KEYS is unset, malformed, email-based, or credentials-namespaced', () => {
      expect(parseTrustedAdminOwnerKeys(undefined).size).toBe(0)
      expect(parseTrustedAdminOwnerKeys('').size).toBe(0)
      expect(
        parseTrustedAdminOwnerKeys(
          'credentials:user-1, admin@example.com, session:123, google:bad id!'
        ).size
      ).toBe(0)

      const validKeys = parseTrustedAdminOwnerKeys('google:trusted-admin-sub-1 , credentials:nope')
      expect(Array.from(validKeys)).toEqual(['google:trusted-admin-sub-1'])

      // Unset config denies even valid Google OAuth user
      const adminGoogleSession = makeSession({
        id: 'trusted-admin-sub-1',
        email: 'founder@example.com',
        name: 'Founder',
        provider: 'google',
      })
      expect(isTrustedAdminSession(adminGoogleSession, undefined)).toBe(false)
      expect(isTrustedAdminSession(adminGoogleSession, 'google:trusted-admin-sub-1')).toBe(true)
    })

    it('denies credentials signup/accounts sharing founder email, wrong providers, and unauthorized accounts', async () => {
      process.env.ADMIN_OWNER_KEYS = 'google:verified-google-admin-1'

      // Attacker registers credentials account sharing founder/admin email
      const signupRes = await signupHandler(
        makeRequest('/api/auth/signup', {
          method: 'POST',
          body: {
            name: 'Attacker',
            email: 'founder@example.com',
            password: 'Password123!',
          },
        })
      )
      expect(signupRes.status).toBe(201)
      expect(userDocs[0].role).toBe('user')
      expect(userDocs[0].emailVerified).toBeUndefined()

      // Authenticated via credentials with same email & even same ID string
      currentSession = makeSession({
        id: 'verified-google-admin-1',
        email: 'founder@example.com',
        name: 'Attacker',
        provider: 'credentials',
      })

      expect(isTrustedAdminSession(currentSession)).toBe(false)
      expect(await requireBlogAdmin()).toBeNull()
      expect((await authorizeBlogAdmin()).status).toBe(403)
      await expect(requireAdmin()).rejects.toThrow('Forbidden')

      expect((await listBlogPosts(makeRequest('/api/blog?admin=true'))).status).toBe(403)
      expect(
        (
          await createBlogPost(
            makeRequest('/api/blog', {
              method: 'POST',
              body: {
                title: 'Pwned',
                slug: 'pwned',
                description: 'Desc',
                content: 'Body',
              },
            })
          )
        ).status
      ).toBe(403)
      expect((await getGscStatus(makeRequest('/api/admin/gsc'))).status).toBe(403)

      // Provider-less ambiguous session fails closed with 401
      currentSession = makeSession({
        id: 'verified-google-admin-1',
        email: 'founder@example.com',
        name: 'Legacy',
      })
      expect((await listBlogPosts(makeRequest('/api/blog?admin=true'))).status).toBe(401)

      // Non-admin Google account fails closed with 403 and redirects away from /dashboard/blog
      currentSession = makeSession({
        id: 'regular-google-user',
        email: 'user@example.com',
        name: 'User',
        provider: 'google',
      })
      expect((await authorizeBlogAdmin()).status).toBe(403)
      await expect(BlogManagerPage()).rejects.toThrow('NEXT_REDIRECT:/dashboard')

      // Trusted Google admin succeeds across API and hides unpublished draft from public GET
      currentSession = makeSession({
        id: 'verified-google-admin-1',
        email: 'founder@example.com',
        name: 'Founder',
        provider: 'google',
      })

      const createRes = await createBlogPost(
        makeRequest('/api/blog', {
          method: 'POST',
          body: {
            title: 'Draft Guide',
            slug: 'draft-guide',
            description: 'Editorial draft',
            content: 'Detailed markdown content',
            published: false,
          },
        })
      )
      expect(createRes.status).toBe(201)
      expect(createRes.headers.get('cache-control')).toContain('no-store')

      // Public/unauthenticated cannot read unpublished draft via slug
      currentSession = null
      expect(
        (
          await getBlogPost(makeRequest('/api/blog/draft-guide'), {
            params: Promise.resolve({ slug: 'draft-guide' }),
          })
        ).status
      ).toBe(404)

      // Admin mass-assignment test: PATCH rejects author/_id override (`400`)
      currentSession = makeSession({
        id: 'verified-google-admin-1',
        email: 'founder@example.com',
        name: 'Founder',
        provider: 'google',
      })
      const badPatch = await patchBlogPost(
        makeRequest('/api/blog/draft-guide', {
          method: 'PATCH',
          body: { published: true, author: { name: 'Spoofed', email: 'x@y.z' } },
        }),
        { params: Promise.resolve({ slug: 'draft-guide' }) }
      )
      expect(badPatch.status).toBe(400)

      const goodDelete = await deleteBlogPost(
        makeRequest('/api/blog/draft-guide', { method: 'DELETE' }),
        { params: Promise.resolve({ slug: 'draft-guide' }) }
      )
      expect(goodDelete.status).toBe(200)

      // Reconciled blog publication-date integrity & concurrency hardening checks:
      // 1) Non-boolean published flag rejected with 422
      const badBoolRes = await createBlogPost(
        makeRequest('/api/blog', {
          method: 'POST',
          body: {
            title: 'Bad Flag',
            slug: 'bad-flag',
            description: 'Desc',
            content: 'Body',
            published: 'true',
          },
        })
      )
      expect(badBoolRes.status).toBe(422)

      // 2) Ambiguous timezone / invalid calendar date rejected with 422
      const badTzRes = await createBlogPost(
        makeRequest('/api/blog', {
          method: 'POST',
          body: {
            title: 'Bad TZ',
            slug: 'bad-tz',
            description: 'Desc',
            content: 'Body',
            published: true,
            publishedAt: '2026-12-31T10:00:00',
          },
        })
      )
      expect(badTzRes.status).toBe(422)

      // 3) Draft POST ignores prospective publishedAt (stores null) and strips author.email
      const draftWithFuture = await createBlogPost(
        makeRequest('/api/blog', {
          method: 'POST',
          body: {
            title: 'Phantom Draft',
            slug: 'phantom-draft',
            description: 'Desc',
            content: 'Body',
            published: false,
            publishedAt: '2027-02-01T00:00:00.000Z',
          },
        })
      )
      expect(draftWithFuture.status).toBe(201)
      const draftWithFutureBody = (await draftWithFuture.json()) as {
        post: { publishedAt: string | null; author?: { email?: string } }
      }
      expect(draftWithFutureBody.post.publishedAt).toBeNull()
      expect(draftWithFutureBody.post.author?.email).toBeUndefined()

      // 4) Future-scheduled post hidden publicly (404), cleared on cancel, and protected against stale writes (409)
      const futureIso = '2027-06-15T04:30:45.123Z'
      mockRevalidatePath.mockClear()
      const schedCreate = await createBlogPost(
        makeRequest('/api/blog', {
          method: 'POST',
          body: {
            title: 'Scheduled Post',
            slug: 'scheduled-post',
            description: 'Desc',
            content: 'Body',
            published: true,
            publishedAt: futureIso,
          },
        })
      )
      expect(schedCreate.status).toBe(201)
      expect(mockRevalidatePath).toHaveBeenCalledWith('/blog')
      expect(mockRevalidatePath).toHaveBeenCalledWith('/blog/scheduled-post')
      expect(mockRevalidatePath).toHaveBeenCalledWith('/sitemap.xml')
      const schedCreatedPost = (await schedCreate.json()) as { post: { updatedAt: string } }

      currentSession = null
      expect(
        (
          await getBlogPost(makeRequest('/api/blog/scheduled-post'), {
            params: Promise.resolve({ slug: 'scheduled-post' }),
          })
        ).status
      ).toBe(404)
      expect(
        (
          await (await listBlogPosts(makeRequest('/api/blog'))).json() as {
            posts: Array<{ slug: string }>
          }
        ).posts.some((p) => p.slug === 'scheduled-post')
      ).toBe(false)

      currentSession = makeSession({
        id: 'verified-google-admin-1',
        email: 'founder@example.com',
        name: 'Founder',
        provider: 'google',
      })
      const stalePatch = await patchBlogPost(
        makeRequest('/api/blog/scheduled-post', {
          method: 'PATCH',
          body: { title: 'Stale', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' },
        }),
        { params: Promise.resolve({ slug: 'scheduled-post' }) }
      )
      expect(stalePatch.status).toBe(409)
      expect(((await stalePatch.json()) as { code?: string }).code).toBe('BLOG_EDIT_CONFLICT')

      const cancelPatch = await patchBlogPost(
        makeRequest('/api/blog/scheduled-post', {
          method: 'PATCH',
          body: {
            published: false,
            publishedAt: futureIso,
            expectedUpdatedAt: schedCreatedPost.post.updatedAt,
          },
        }),
        { params: Promise.resolve({ slug: 'scheduled-post' }) }
      )
      expect(cancelPatch.status).toBe(200)
      const cancelledBody = (await cancelPatch.json()) as {
        post: { published: boolean; publishedAt: string | null }
      }
      expect(cancelledBody.post.published).toBe(false)
      expect(cancelledBody.post.publishedAt).toBeNull()

      // 5) Legacy live post (publishedAt: null) unpublish -> republish preserves original createdAt
      const legacyCreatedAt = new Date('2025-11-01T08:00:00.000Z')
      const legacyUpdatedAt = new Date('2025-11-02T08:00:00.000Z')
      blogDocs.push({
        _id: new mongoose.Types.ObjectId(),
        title: 'Legacy Post',
        slug: 'legacy-post',
        description: 'Desc',
        content: 'Body',
        published: true,
        publishedAt: null,
        tier: 2,
        readTime: '3 min read',
        keywords: [],
        author: { name: 'Founder', email: 'founder@example.com' },
        createdAt: legacyCreatedAt,
        updatedAt: legacyUpdatedAt,
      })
      const unpubLegacy = await patchBlogPost(
        makeRequest('/api/blog/legacy-post', {
          method: 'PATCH',
          body: { published: false, expectedUpdatedAt: legacyUpdatedAt.toISOString() },
        }),
        { params: Promise.resolve({ slug: 'legacy-post' }) }
      )
      expect(unpubLegacy.status).toBe(200)
      const unpubLegacyBody = (await unpubLegacy.json()) as {
        post: { publishedAt: string; updatedAt: string }
      }
      expect(unpubLegacyBody.post.publishedAt).toBe(legacyCreatedAt.toISOString())

      const repubLegacy = await patchBlogPost(
        makeRequest('/api/blog/legacy-post', {
          method: 'PATCH',
          body: {
            published: true,
            publishedAt: '2026-12-28T12:00:00.000Z',
            expectedUpdatedAt: unpubLegacyBody.post.updatedAt,
          },
        }),
        { params: Promise.resolve({ slug: 'legacy-post' }) }
      )
      expect(repubLegacy.status).toBe(200)
      const repubLegacyBody = (await repubLegacy.json()) as {
        post: { publishedAt: string }
      }
      expect(repubLegacyBody.post.publishedAt).toBe(legacyCreatedAt.toISOString())
    })

    it('drives DashboardClient admin UI visibility strictly from server-authorized prop, never email matching', async () => {
      process.env.ADMIN_OWNER_KEYS = 'google:real-admin-id'

      // Even if userEmail matches historical admin email, unprivileged client prop cannot reveal admin UI
      const nonAdminHtml = renderToStaticMarkup(
        React.createElement(DashboardClient, {
          blooms: [],
          userName: 'Fake',
          userEmail: 'agarwalnaveen9001@gmail.com',
          isBlogAdmin: false,
        })
      )
      expect(nonAdminHtml).not.toContain('Manage Blog')
      expect(nonAdminHtml).not.toContain('indexing-dashboard')

      // Server page passes isBlogAdmin=false for credentials session even if email matches,
      // and passes isBlogAdmin=true ONLY for trusted Google admin session
      currentSession = makeSession({
        id: 'real-admin-id',
        email: 'founder@example.com',
        name: 'Founder',
        provider: 'credentials',
      })
      const credTree = await DashboardPage()
      expect((credTree.props as { children: { props: { isBlogAdmin: boolean } } }).children.props.isBlogAdmin).toBe(false)

      currentSession = makeSession({
        id: 'real-admin-id',
        email: 'founder@example.com',
        name: 'Founder',
        provider: 'google',
      })
      const adminTree = await DashboardPage()
      expect((adminTree.props as { children: { props: { isBlogAdmin: boolean } } }).children.props.isBlogAdmin).toBe(true)
    })
  })

  describe('2. P0 — Draft ownership isolation & legacy email-draft preservation', () => {
    it('isolates drafts across different providers sharing the exact same email and preserves legacy drafts safely', async () => {
      const sharedEmail = 'same.person@example.com'
      const legacyId = new mongoose.Types.ObjectId()

      // Seed historical pre-WB-001-R1 draft with email userId & no ownership
      draftDocs.push({
        _id: legacyId,
        userId: sharedEmail,
        step: 3,
        progress: 50,
        payload: { recipientName: 'Historical Untouched Draft' },
        lastUpdated: new Date('2025-11-01'),
        expiresAt: new Date('2099-01-01'),
      })

      // Google user saves a new draft
      currentSession = makeSession({
        id: 'google-user-101',
        email: sharedEmail,
        name: 'Google User',
        provider: 'google',
      })

      const saveGoogleRes = await saveDraft(
        makeRequest('/api/drafts', {
          method: 'POST',
          body: {
            step: 5,
            progress: 90,
            payload: makeValidPublishPayload(),
          },
        })
      )
      expect(saveGoogleRes.status).toBe(200)
      const saveGoogleBody = await saveGoogleRes.json()
      const googleDraftId = saveGoogleBody.draft.id as string

      // Verify legacy draft was NOT claimed or modified
      expect(draftDocs).toHaveLength(2)
      expect(draftDocs[0].ownership).toBeUndefined()
      expect(draftDocs[0].userId).toBe(sharedEmail)
      expect(draftDocs[1].ownership).toMatchObject({
        type: 'authenticated',
        ownerKey: 'google:google-user-101',
        provider: 'google',
        accountId: 'google-user-101',
      })

      // Google user lists drafts -> sees ONLY their own verified draft (not legacy draft)
      const googleList = await (await listDrafts(makeRequest('/api/drafts'))).json()
      expect(googleList.drafts).toHaveLength(1)
      expect(googleList.drafts[0].id).toBe(googleDraftId)

      // Credentials user with the IDENTICAL email & even colliding accountId cannot read, delete, or publish Google's draft
      currentSession = makeSession({
        id: 'google-user-101',
        email: sharedEmail,
        name: 'Cred Impostor',
        provider: 'credentials',
      })

      const credList = await (await listDrafts(makeRequest('/api/drafts'))).json()
      expect(credList.drafts).toHaveLength(0)

      expect(
        (await getDraft(makeRequest(`/api/drafts/${googleDraftId}`), { params: Promise.resolve({ id: googleDraftId }) }))
          .status
      ).toBe(404)
      expect(
        (
          await deleteDraft(
            makeRequest(`/api/drafts/${googleDraftId}`, { method: 'DELETE' }),
            { params: Promise.resolve({ id: googleDraftId }) }
          )
        ).status
      ).toBe(404)
      expect(
        (
          await publishDraft(
            makeRequest(`/api/drafts/${googleDraftId}/publish`, { method: 'POST' }),
            { params: Promise.resolve({ id: googleDraftId }) }
          )
        ).status
      ).toBe(404)

      // Neither user can access, delete, or claim historical email-only draft automatically
      expect(
        (
          await getDraft(makeRequest(`/api/drafts/${legacyId.toHexString()}`), {
            params: Promise.resolve({ id: legacyId.toHexString() }),
          })
        ).status
      ).toBe(404)
      expect(
        (
          await deleteDraft(
            makeRequest(`/api/drafts/${legacyId.toHexString()}`, { method: 'DELETE' }),
            { params: Promise.resolve({ id: legacyId.toHexString() }) }
          )
        ).status
      ).toBe(404)
      expect(draftDocs).toHaveLength(2)
    })
  })

  describe('3. P1 — Stable authenticated ownership continuity & ambiguous session handling', () => {
    it('maintains identical ownerKey across initial login, refresh, update, and fresh login while failing closed on legacy provider-less sessions', async () => {
      const jwtCb = authOptions.callbacks!.jwt!
      const sessionCb = authOptions.callbacks!.session!

      // Initial login (Google)
      const initialToken = await jwtCb({
        token: { sub: 'gid-555', email: 'alex@example.com', name: 'Alex' },
        user: { id: 'gid-555', email: 'alex@example.com', name: 'Alex', role: 'user' },
        account: { provider: 'google', type: 'oauth', providerAccountId: 'g-sub-555' },
      })

      // Session refresh (no user/account)
      const refreshedToken = await jwtCb({
        token: { ...initialToken },
        user: undefined as unknown as Parameters<typeof jwtCb>[0]['user'],
        account: null,
      })

      // Client session.update attempting to spoof id/provider/role/email
      const updatedToken = await jwtCb({
        token: { ...refreshedToken },
        user: undefined as unknown as Parameters<typeof jwtCb>[0]['user'],
        account: null,
        trigger: 'update',
        session: {
          name: 'Alex Updated',
          id: 'victim-id',
          provider: 'credentials',
          role: 'admin',
          email: 'evil@example.com',
        } as unknown as Session,
      })

      const resolvedSession = await sessionCb({
        session: {
          user: { name: 'Alex Updated', email: 'alex@example.com' },
          expires: '2099-01-01T00:00:00.000Z',
        },
        token: updatedToken,
        user: { id: 'gid-555', email: 'alex@example.com', emailVerified: null },
        newSession: undefined,
        trigger: 'update',
      })

      const ownerAfterUpdate = resolveAuthenticatedOwner(resolvedSession as Session)
      expect(ownerAfterUpdate?.ownerKey).toBe('google:gid-555')
      expect(ownerAfterUpdate?.provider).toBe('google')

      // Fresh login later produces identical canonical ownerKey
      const freshLoginToken = await jwtCb({
        token: { sub: 'gid-555', email: 'alex@example.com', name: 'Alex Updated' },
        user: { id: 'gid-555', email: 'alex@example.com', name: 'Alex Updated', role: 'user' },
        account: { provider: 'google', type: 'oauth', providerAccountId: 'g-sub-555' },
      })
      const freshSession = await sessionCb({
        session: {
          user: { name: 'Alex Updated', email: 'alex@example.com' },
          expires: '2099-01-01T00:00:00.000Z',
        },
        token: freshLoginToken,
        user: { id: 'gid-555', email: 'alex@example.com', emailVerified: null },
        newSession: undefined,
        trigger: 'update',
      })
      expect(resolveAuthenticatedOwner(freshSession as Session)?.ownerKey).toBe('google:gid-555')

      // Legacy session without provider metadata -> ambiguous, fails closed everywhere
      const legacyProviderlessSession = makeSession({
        id: 'gid-555',
        email: 'alex@example.com',
        name: 'Alex',
      })
      expect(resolveSessionOwnershipState(legacyProviderlessSession).status).toBe('ambiguous')
      expect(resolveAuthenticatedOwner(legacyProviderlessSession)).toBeNull()

      currentSession = legacyProviderlessSession
      expect(await getCurrentUser()).toBeNull()

      // Authenticated-but-ambiguous session MUST NOT silently publish as anonymous
      const publishRes = await createWishBloom(
        makeRequest('/api/wishblooms', {
          method: 'POST',
          body: makeValidPublishPayload(),
        })
      )
      expect(publishRes.status).toBe(401)
      const publishJson = await publishRes.json()
      expect(publishJson.code).toBe('SESSION_RENEWAL_REQUIRED')
      expect(wishbloomDocs).toHaveLength(0)

      // Draft endpoints fail closed with 401 SESSION_RENEWAL_REQUIRED
      const draftPostRes = await saveDraft(
        makeRequest('/api/drafts', {
          method: 'POST',
          body: { step: 2, progress: 30, payload: {} },
        })
      )
      expect(draftPostRes.status).toBe(401)
      expect((await draftPostRes.json()).code).toBe('SESSION_RENEWAL_REQUIRED')

      // Dashboard redirects ambiguous session to sign-in with SessionRenewalRequired
      await expect(DashboardPage()).rejects.toThrow(
        'NEXT_REDIRECT:/auth/signin?error=SessionRenewalRequired&callbackUrl=/dashboard'
      )

      // Explicitly unauthenticated session still supports anonymous WishBloom creation
      currentSession = null
      const anonRes = await createWishBloom(
        makeRequest('/api/wishblooms', {
          method: 'POST',
          body: {
            ...makeValidPublishPayload(),
            creationId: `cr_${'7'.repeat(48)}`,
            creationCapability: `ap_${'8'.repeat(64)}`,
          },
        })
      )
      expect(anonRes.status).toBe(201)
      expect((await anonRes.json()).wishbloom.ownershipType).toBe('anonymous')
    })
  })

  describe('4. P1 — Contributor attribution integrity & narrowed PATCH surface', () => {
    it('unifies creator attribution in normalizeContributorsAndItems and preserves attribution on metadata PATCH while rejecting bulk item arrays', async () => {
      const payload = makeValidPublishPayload()
      const normalized = normalizeContributorsAndItems({
        createdByRawId: payload.createdBy.id,
        createdByName: payload.createdBy.name,
        memories: payload.memories as Parameters<typeof normalizeContributorsAndItems>[0]['memories'],
        messages: payload.messages as Parameters<typeof normalizeContributorsAndItems>[0]['messages'],
      })

      // Creator Neha + friend Karan = 2 contributors total (Neha NOT duplicated)
      expect(normalized.contributors).toHaveLength(2)
      const creatorContrib = normalized.contributors.find((c) => c.id === normalized.createdBy.id)
      expect(creatorContrib?.contributionCount).toBe(3) // 1 base + 1 memory + 1 message
      const friendContrib = normalized.contributors.find((c) => c.name === 'Karan')
      expect(friendContrib?.contributionCount).toBe(2)

      // Seed owned WishBloom with full attribution
      wishbloomDocs.push({
        _id: new mongoose.Types.ObjectId(),
        recipientName: 'Aarav',
        introMessage: payload.introMessage,
        uniqueUrl: 'attrbloom1',
        createdDate: new Date(),
        isArchived: false,
        viewCount: 0,
        ownership: {
          type: 'authenticated',
          ownerKey: 'google:creator-1',
          provider: 'google',
          accountId: 'creator-1',
        },
        createdBy: normalized.createdBy,
        contributors: normalized.contributors,
        memories: normalized.memories,
        messages: normalized.messages,
        celebrationWishPhrases: ['More joy'],
      })

      currentSession = makeSession({
        id: 'creator-1',
        email: 'neha@example.com',
        name: 'Neha',
        provider: 'google',
      })

      // Unsupported memory-only, message-only, and combined PATCH payloads are rejected cleanly (`400`)
      for (const blockedPatch of [
        { memories: payload.memories },
        { messages: payload.messages },
        { memories: payload.memories, messages: payload.messages },
      ]) {
        const res = await patchWishBloom(
          makeRequest('/api/wishblooms/attrbloom1', { method: 'PATCH', body: blockedPatch }),
          { params: Promise.resolve({ id: 'attrbloom1' }) }
        )
        expect(res.status).toBe(400)
      }

      // Allowed metadata PATCH preserves createdBy, contributors, memories, and messages intact
      const metaPatch = await patchWishBloom(
        makeRequest('/api/wishblooms/attrbloom1', {
          method: 'PATCH',
          body: { recipientName: 'Aarav V.' },
        }),
        { params: Promise.resolve({ id: 'attrbloom1' }) }
      )
      expect(metaPatch.status).toBe(200)
      const metaJson = await metaPatch.json()
      expect(metaJson.wishbloom.recipientName).toBe('Aarav V.')
      expect(metaJson.wishbloom.contributors).toHaveLength(2)
      expect(metaJson.wishbloom.memories).toHaveLength(3)
      expect(metaJson.wishbloom.messages).toHaveLength(1)
    })
  })

  describe('5. P1 — Service-worker cache privacy & logout cache purge', () => {
    it('deletes sensitive/obsolete CacheStorage buckets on SW activate and logout while keeping public caches intact', async () => {
      const existingCaches = new Set([
        'api-cache',
        'next-data',
        'start-url',
        'cloudinary-images',
        'google-fonts',
        'static-font-assets',
        'static-js-assets',
      ])

      const fakeCacheStorage = {
        keys: jest.fn(async () => Array.from(existingCaches)),
        delete: jest.fn(async (name: string) => existingCaches.delete(name)),
      } as unknown as CacheStorage

      const deleted = await handleSensitiveCacheCleanup(fakeCacheStorage)
      expect(deleted.sort()).toEqual(
        ['api-cache', 'cloudinary-images', 'next-data', 'start-url'].sort()
      )
      expect(Array.from(existingCaches).sort()).toEqual(
        ['google-fonts', 'static-font-assets', 'static-js-assets'].sort()
      )

      // Client logout path helper clears sensitive caches AND embedded /api/blog entries in other caches
      existingCaches.add('api-cache')
      const customEntries = new Map<string, string>([
        ['https://wishblooms.in/api/blog', '{}'],
        ['https://wishblooms.in/api/blog/draft-secret', '{}'],
        ['https://wishblooms.in/__keep_static', 'ok'],
      ])
      existingCaches.add('custom-static-bucket')
      const extendedCacheStorage = {
        keys: jest.fn(async () => Array.from(existingCaches)),
        delete: jest.fn(async (name: string) => existingCaches.delete(name)),
        open: jest.fn(async () => ({
          keys: async () => Array.from(customEntries.keys()).map((url) => ({ url })),
          delete: async (req: { url: string }) => customEntries.delete(req.url),
        })),
      } as unknown as CacheStorage
      const clientDeleted = await clearSensitiveBrowserCaches(extendedCacheStorage)
      expect(clientDeleted).toEqual(['api-cache'])
      expect(Array.from(customEntries.keys())).toEqual(['https://wishblooms.in/__keep_static'])

      const nextConfigSrc = fs.readFileSync(path.join(process.cwd(), 'next.config.mjs'), 'utf8')
      expect(nextConfigSrc).toContain('cacheStartUrl: false')
      expect(nextConfigSrc).toMatch(/urlPattern:\s*\/\\\/api\\\/\.\*\$\/i[\s\S]*?handler:\s*['"]NetworkOnly['"]/)
      expect(nextConfigSrc).toMatch(/urlPattern:\s*\/\\\/dashboard.*\/i[\s\S]*?handler:\s*['"]NetworkOnly['"]/)
      expect(nextConfigSrc).toMatch(/urlPattern:\s*\/\\\/_next\\\/data\\\/\.\*\$\/i[\s\S]*?handler:\s*['"]NetworkOnly['"]/)
      expect(nextConfigSrc).toMatch(/source:\s*['"]\/dashboard\/:path\*['"]/)
      expect(nextConfigSrc).not.toContain("cacheName: 'api-cache'")
      expect(nextConfigSrc).not.toContain("cacheName: 'next-data'")
      expect(nextConfigSrc).not.toContain("cacheName: 'cloudinary-images'")

      const navSrc = fs.readFileSync(
        path.join(process.cwd(), 'components/Navigation.tsx'),
        'utf8'
      )
      expect(navSrc).toContain('clearSensitiveBrowserCaches')
      expect(navSrc).toContain('handleSignOut')

      const findTestIdHandler = (node: unknown): (() => Promise<void>) | null => {
        if (!node || typeof node !== 'object') return null
        if (Array.isArray(node)) {
          for (const child of node) {
            const hit = findTestIdHandler(child)
            if (hit) return hit
          }
          return null
        }
        const el = node as { props?: { 'data-testid'?: string; onClick?: () => Promise<void>; children?: unknown } }
        if (el.props?.['data-testid'] === 'nav-signout-btn' && typeof el.props.onClick === 'function') {
          return el.props.onClick
        }
        return el.props?.children ? findTestIdHandler(el.props.children) : null
      }

      const useStateSpy = jest
        .spyOn(React, 'useState')
        .mockImplementation(((initial?: unknown) => [
          typeof initial === 'function' ? (initial as () => unknown)() : initial,
          jest.fn(),
        ]) as unknown as typeof React.useState)
      const useRefSpy = jest
        .spyOn(React, 'useRef')
        .mockImplementation(((initial?: unknown) => ({ current: initial })) as unknown as typeof React.useRef)
      const useEffectSpy = jest
        .spyOn(React, 'useEffect')
        .mockImplementation(() => undefined)
      const useSyncExternalStoreSpy = jest
        .spyOn(React, 'useSyncExternalStore')
        .mockImplementation(((_sub: unknown, getSnapshot: () => unknown) =>
          getSnapshot()) as unknown as typeof React.useSyncExternalStore)

      const origFetch = global.fetch
      const signoutFetchMock = jest.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ url: 'http://localhost:3000/' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
      )
      global.fetch = signoutFetchMock

      try {
        const navTree = Navigation()
        const signOutHandler = findTestIdHandler(navTree)
        expect(signOutHandler).toBeTruthy()
        await signOutHandler!()
        expect(mockGetCsrfToken).toHaveBeenCalledTimes(1)
        expect(signoutFetchMock).toHaveBeenCalledWith(
          '/api/auth/signout',
          expect.objectContaining({
            method: 'POST',
            credentials: 'include',
            cache: 'no-store',
          })
        )
        const calledInit = signoutFetchMock.mock.calls[0]?.[1]
        expect(String(calledInit?.body)).toContain('csrfToken=csrf_test_token_r1')
        expect(String(calledInit?.body)).toContain('json=true')
      } finally {
        global.fetch = origFetch
        useStateSpy.mockRestore()
        useRefSpy.mockRestore()
        useEffectSpy.mockRestore()
        useSyncExternalStoreSpy.mockRestore()
      }
    })
  })

  describe('6. P1 — CI/CD isolation & non-masking test scripts', () => {
    it('removes error-suppressing fallbacks and isolates CI jobs from production secrets', () => {
      const root = process.cwd()
      const ciYml = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8')
      expect(ciYml).not.toContain('|| echo')
      expect(ciYml).not.toContain('secrets.MONGODB_URI')
      expect(ciYml).not.toContain('secrets.CLOUDINARY_')
      expect(ciYml).not.toContain('secrets.BREVO_')
      expect(ciYml).not.toContain('secrets.NEXTAUTH_SECRET')
      expect(ciYml).toContain('image: mongo:7')

      const pkgJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
        scripts: Record<string, string>
      }
      expect(pkgJson.scripts['test:e2e']).toBe('playwright test tests/e2e')
      expect(pkgJson.scripts['test:a11y']).toBe('playwright test tests/accessibility')

      const pwConfig = fs.readFileSync(path.join(root, 'playwright.config.ts'), 'utf8')
      expect(pwConfig).toContain("testDir: './tests'")
      expect(pwConfig).toContain('assertIsolatedTestEnvironment')
    })
  })
})
