import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import mongoose from 'mongoose'
import type { Session } from 'next-auth'
import fs from 'node:fs'
import path from 'node:path'

// ---------------------------------------------------------------------------
// Mock infrastructure (never touches live MongoDB or external services)
// ---------------------------------------------------------------------------

type DocRecord = Record<string, unknown>

const wishbloomDocs: DocRecord[] = []
const authSessionDocs: DocRecord[] = []
let currentSession: Session | null = null

function getByPath(obj: unknown, dotPath: string): unknown {
  const parts = dotPath.split('.')
  let cur: unknown = obj
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function valuesEqual(a: unknown, b: unknown): boolean {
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
    lean() {
      return query
    },
    async exec() {
      return resolver()
    },
    then(onFulfilled: (val: unknown) => unknown, onRejected?: (err: unknown) => unknown) {
      return Promise.resolve().then(() => resolver()).then(onFulfilled, onRejected)
    },
  }
  return query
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

jest.mock('@/lib/mongodb', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}))

jest.mock('@/lib/mongodb-client', () => ({
  __esModule: true,
  resolvedMongoDbName: 'wishbloom_ssr_mock',
  default: Promise.resolve({}),
}))

jest.mock('@/lib/auth-mongodb-adapter', () => ({
  __esModule: true,
  WishBloomMongoDBAdapter: jest.fn(() => ({})),
}))

jest.mock('@/models/User', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}))

jest.mock('@/models/AuthSession', () => ({
  __esModule: true,
  default: {
    async create(doc: DocRecord) {
      const saved = { ...doc, createdAt: new Date(), updatedAt: new Date() }
      authSessionDocs.push(saved)
      return saved
    },
    findOne: (filter: Record<string, unknown>) =>
      makeQuery(() => authSessionDocs.find((d) => matchesFilter(d, filter)) || null),
  },
}))

jest.mock('next-auth/next', () => ({
  __esModule: true,
  getServerSession: jest.fn(async () => currentSession),
}))

jest.mock('@/models/WishBloom', () => ({
  __esModule: true,
  default: {
    find: (filter: Record<string, unknown>) =>
      makeQuery(() => wishbloomDocs.filter((d) => matchesFilter(d, filter))),
    findOne: (filter: Record<string, unknown>) =>
      makeQuery(() => wishbloomDocs.find((d) => matchesFilter(d, filter)) || null),
    updateOne: () => makeQuery(() => ({ matchedCount: 1, modifiedCount: 1 })),
  },
}))

const mockNotFound = jest.fn(() => {
  const err = new Error('NEXT_NOT_FOUND') as Error & { digest?: string }
  err.digest = 'NEXT_NOT_FOUND'
  throw err
})

const mockRedirect = jest.fn((url: string) => {
  const err = new Error(`NEXT_REDIRECT:${url}`) as Error & { digest?: string }
  err.digest = `NEXT_REDIRECT;${url}`
  throw err
})

jest.mock('next/navigation', () => ({
  __esModule: true,
  notFound: () => mockNotFound(),
  redirect: (url: string) => mockRedirect(url),
}))

jest.mock('@/components/ErrorBoundary', () => ({
  __esModule: true,
  default: ({ children }: { children: unknown }) => children,
}))

jest.mock('@/app/[id]/WishBloomView', () => ({
  __esModule: true,
  default: jest.fn(() => null),
}))

jest.mock('@/app/dashboard/DashboardClient', () => ({
  __esModule: true,
  default: jest.fn(() => null),
}))

import { authOptions, getCurrentUser } from '@/lib/auth'
import {
  buildIdentifierFilter,
  buildDashboardOwnerFilter,
  resolveAuthenticatedOwner,
} from '@/lib/ownership'
import { serializePublicWishBloom, serializeDashboardWishBloom } from '@/lib/wishbloom-serializer'
import { verifySameOrigin, NO_CACHE_HEADERS, AUTH_NO_CACHE_HEADERS } from '@/lib/http-security'
import WishBloomPage, { generateMetadata } from '@/app/[id]/page'
import DashboardPage from '@/app/dashboard/page'

beforeEach(() => {
  wishbloomDocs.length = 0
  authSessionDocs.length = 0
  currentSession = null
  jest.clearAllMocks()
})

describe('WB-001 Auth, SSR Serialization & HTTP Security Suite', () => {
  describe('lib/auth.ts getCurrentUser & provider namespace callbacks', () => {
    it('returns null when unauthenticated and verified user when session is valid', async () => {
      currentSession = null
      expect(await getCurrentUser()).toBeNull()

      currentSession = {
        user: {
          id: 'google-oauth-id-123',
          email: '  Alice@Example.com ',
          name: 'Alice',
          role: 'user',
          provider: 'google',
        } as Session['user'],
        expires: '2099-01-01T00:00:00.000Z',
      }

      const current = await getCurrentUser()
      expect(current).toEqual({
        id: 'google-oauth-id-123',
        email: 'alice@example.com',
        name: 'Alice',
        role: 'user',
        provider: 'google',
      })
    })

    it('propagates account.provider from jwt callback into session callback', async () => {
      const jwtCb = authOptions.callbacks!.jwt!
      const sessionCb = authOptions.callbacks!.session!

      const token = await jwtCb({
        token: { sub: 'sub-999', name: 'Bob', email: 'bob@example.com' },
        user: { id: 'usr-999', email: 'bob@example.com', name: 'Bob', role: 'user' },
        account: {
          provider: 'credentials',
          type: 'credentials',
          providerAccountId: 'usr-999',
        },
      })

      expect(token.provider).toBe('credentials')
      expect(token.id).toBe('usr-999')

      const session = await sessionCb({
        session: {
          user: { name: 'Bob', email: 'bob@example.com' },
          expires: '2099-01-01T00:00:00.000Z',
        },
        token,
        user: { id: 'usr-999', email: 'bob@example.com', emailVerified: null },
        newSession: undefined,
        trigger: 'update',
      })

      expect((session.user as { id?: string; provider?: string })).toMatchObject({
        id: 'usr-999',
        provider: 'credentials',
      })
    })
  })

  describe('lib/ownership.ts & lib/http-security.ts edge cases', () => {
    it('safely validates identifiers and rejects malformed ObjectIds/slugs without throws', () => {
      const oid = new mongoose.Types.ObjectId().toHexString()
      expect(buildIdentifierFilter(oid)).toHaveProperty('$or')
      expect(buildIdentifierFilter('valid_Slug-123')).toEqual({ uniqueUrl: 'valid_Slug-123' })
      expect(buildIdentifierFilter('')).toBeNull()
      expect(buildIdentifierFilter('x')).toBeNull()
      expect(buildIdentifierFilter('invalid space')).toBeNull()
      expect(buildIdentifierFilter('../etc/passwd')).toBeNull()
      expect(buildIdentifierFilter('a'.repeat(65))).toBeNull()
    })

    it('enforces Origin / Referer / Sec-Fetch-Site checks accurately', () => {
      expect(
        verifySameOrigin(
          new Request('https://wishblooms.in/api/wishblooms', {
            method: 'POST',
            headers: { origin: 'https://wishblooms.in' },
          })
        ).ok
      ).toBe(true)

      expect(
        verifySameOrigin(
          new Request('https://wishblooms.in/api/wishblooms', {
            method: 'POST',
            headers: { origin: 'https://evil.example' },
          })
        ).ok
      ).toBe(false)

      expect(
        verifySameOrigin(
          new Request('https://wishblooms.in/api/wishblooms', {
            method: 'POST',
            headers: { 'sec-fetch-site': 'cross-site' },
          })
        ).ok
      ).toBe(false)

      expect(
        verifySameOrigin(
          new Request('https://wishblooms.in/api/wishblooms', {
            method: 'POST',
            headers: { cookie: 'next-auth.session-token=abc' },
          })
        ).ok
      ).toBe(false)

      expect(
        verifySameOrigin(
          new Request('https://wishblooms.in/api/wishblooms', {
            method: 'POST',
            headers: { referer: 'https://wishblooms.in/create' },
          })
        ).ok
      ).toBe(true)

      expect(NO_CACHE_HEADERS['Cache-Control']).toContain('no-store')
      expect(AUTH_NO_CACHE_HEADERS.Vary).toContain('Cookie')
    })

    it('isolates Google and Credentials identities in resolveAuthenticatedOwner & buildDashboardOwnerFilter', () => {
      const gOwner = resolveAuthenticatedOwner({
        user: { id: '42', email: 'a@example.com', name: 'A', provider: 'google' } as Session['user'],
        expires: '2099-01-01',
      })
      const cOwner = resolveAuthenticatedOwner({
        user: {
          id: '42',
          email: 'a@example.com',
          name: 'A',
          provider: 'credentials',
        } as Session['user'],
        expires: '2099-01-01',
      })

      expect(gOwner?.ownerKey).toBe('google:42')
      expect(cOwner?.ownerKey).toBe('credentials:42')
      expect(resolveAuthenticatedOwner({ user: { name: 'NoId' } as Session['user'], expires: '2099-01-01' })).toBeNull()

      const filter = buildDashboardOwnerFilter(gOwner!)
      expect(JSON.stringify(filter)).toContain('google:42')
      expect(JSON.stringify(filter)).toContain('"$exists":false')
    })
  })

  describe('lib/wishbloom-serializer.ts & app/[id]/page.tsx SSR safety', () => {
    it('serializes strict public DTO without emails, _id, ownership, viewCount, or isArchived', () => {
      const dto = serializePublicWishBloom({
        _id: new mongoose.Types.ObjectId(),
        recipientName: 'Zara',
        introMessage: 'Happy birthday Zara!',
        uniqueUrl: 'zarabloom1',
        createdDate: new Date('2026-03-10'),
        viewCount: 88,
        isArchived: false,
        ownership: {
          type: 'authenticated',
          ownerKey: 'google:secret-uid',
          accountId: 'secret-uid',
          provider: 'google',
        },
        createdBy: {
          id: 'secret-uid',
          name: 'Kiran',
          email: 'kiran-private@example.com',
          contributionCount: 1,
        },
        contributors: [
          { id: 'secret-uid', name: 'Kiran', email: 'kiran-private@example.com', contributionCount: 2 },
          { id: 'raw-friend-1', name: 'Sam', email: 'sam-private@example.com', contributionCount: 1 },
        ],
        memories: [
          {
            id: 'mem1',
            title: 'Beach',
            description: 'Sunset at the cove.',
            date: '2025-01-01',
            type: 'standard',
            tags: [],
            rotation: 0,
            createdAt: new Date('2026-03-10'),
            contributor: { id: 'raw-friend-1', name: 'Sam', email: 'sam-private@example.com', contributionCount: 1 },
          },
        ],
        messages: [
          {
            id: 'msg1',
            type: 'letter',
            content: 'Best wishes!',
            signature: 'Kiran',
            date: '2025-01-02',
            createdAt: new Date('2026-03-10'),
            contributor: { id: 'secret-uid', name: 'Kiran', email: 'kiran-private@example.com', contributionCount: 1 },
          },
        ],
        celebrationWishPhrases: ['Joy'],
      })

      const json = JSON.stringify(dto)
      expect(json).not.toContain('secret-uid')
      expect(json).not.toContain('raw-friend-1')
      expect(json).not.toContain('kiran-private@example.com')
      expect(json).not.toContain('sam-private@example.com')
      expect(json).not.toContain('viewCount')
      expect(json).not.toContain('isArchived')
      expect(json).not.toContain('ownership')
      expect((dto as unknown as Record<string, unknown>)._id).toBeUndefined()
      expect(dto.createdBy.id).toBe('contributor-1')
      expect(dto.messages[0].contributor.id).toBe('contributor-1')
      expect(dto.memories[0].contributor.id).toBe('contributor-2')
    })

    it('SSR WishBloomPage & generateMetadata exclude archived/malformed docs and serialize clean props', async () => {
      wishbloomDocs.push(
        {
          _id: new mongoose.Types.ObjectId(),
          recipientName: 'Sora',
          introMessage: 'Hello Sora!',
          uniqueUrl: 'sorabloom1',
          createdDate: new Date('2026-04-01'),
          viewCount: 9,
          isArchived: false,
          ownership: { type: 'authenticated', ownerKey: 'google:hidden-sub', accountId: 'hidden-sub' },
          createdBy: { id: 'hidden-sub', name: 'Yuki', email: 'yuki-hidden@example.com', contributionCount: 1 },
          contributors: [],
          memories: [],
          messages: [],
          celebrationWishPhrases: ['Joy'],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          recipientName: 'Archived Sora',
          uniqueUrl: 'archsora1',
          isArchived: true,
          createdBy: { id: 'x', name: 'Yuki', contributionCount: 1 },
          memories: [],
          messages: [],
        }
      )

      // Malformed & archived IDs trigger notFound and noindex metadata
      await expect(WishBloomPage({ params: Promise.resolve({ id: 'bad!id' }) })).rejects.toThrow('NEXT_NOT_FOUND')
      await expect(WishBloomPage({ params: Promise.resolve({ id: 'archsora1' }) })).rejects.toThrow('NEXT_NOT_FOUND')

      const badMeta = await generateMetadata({ params: Promise.resolve({ id: 'bad!id' }) })
      expect(badMeta.title).toBe('WishBloom Not Found')
      expect(badMeta.robots).toEqual({ index: false, follow: false })

      const archMeta = await generateMetadata({ params: Promise.resolve({ id: 'archsora1' }) })
      expect(archMeta.title).toBe('WishBloom Not Found')

      // Active page passes sanitized PublicWishBloomDTO over RSC boundary
      const element = await WishBloomPage({ params: Promise.resolve({ id: 'sorabloom1' }) })
      const serializedTree = JSON.stringify(element)
      expect(serializedTree).toContain('sorabloom1')
      expect(serializedTree).not.toContain('hidden-sub')
      expect(serializedTree).not.toContain('yuki-hidden@example.com')
      expect(serializedTree).not.toContain('viewCount')
      expect(serializedTree).not.toContain('isArchived')

      const validMeta = await generateMetadata({ params: Promise.resolve({ id: 'sorabloom1' }) })
      expect(validMeta.robots).toEqual({ index: false, follow: false })
      expect(JSON.stringify(validMeta)).not.toContain('yuki-hidden@example.com')
    })
  })

  describe('app/dashboard/page.tsx SSR ownership boundaries & legacy compatibility', () => {
    it('redirects unauthenticated visitors and separates verified vs legacy-unverified blooms', async () => {
      currentSession = null
      await expect(DashboardPage()).rejects.toThrow('NEXT_REDIRECT:/api/auth/signin?callbackUrl=/dashboard')

      wishbloomDocs.push(
        {
          _id: new mongoose.Types.ObjectId(),
          recipientName: 'Verified Google Bloom',
          uniqueUrl: 'vgoog1',
          createdDate: new Date('2026-04-02'),
          viewCount: 4,
          isArchived: false,
          memories: [],
          messages: [],
          ownership: {
            type: 'authenticated',
            ownerKey: 'google:shared-id-7',
            provider: 'google',
            accountId: 'shared-id-7',
          },
          createdBy: { id: 'pres-1', name: 'Neha', email: 'neha-secret@example.com' },
        },
        {
          _id: new mongoose.Types.ObjectId(),
          recipientName: 'Legacy Bloom',
          uniqueUrl: 'legacy7',
          createdDate: new Date('2025-12-01'),
          viewCount: 15,
          isArchived: false,
          memories: [],
          messages: [],
          createdBy: { id: 'shared-id-7', name: 'Neha', email: 'neha-secret@example.com' },
        },
        {
          _id: new mongoose.Types.ObjectId(),
          recipientName: 'Credentials Collision Target',
          uniqueUrl: 'cred7',
          createdDate: new Date('2026-04-03'),
          viewCount: 99,
          isArchived: false,
          memories: [],
          messages: [],
          ownership: {
            type: 'authenticated',
            ownerKey: 'credentials:shared-id-7',
            provider: 'credentials',
            accountId: 'shared-id-7',
          },
        }
      )

      currentSession = {
        user: {
          id: 'shared-id-7',
          email: 'neha-secret@example.com',
          name: 'Neha',
          provider: 'google',
        } as Session['user'],
        expires: '2099-01-01T00:00:00.000Z',
      }

      const dashboardTree = await DashboardPage()
      const treeJson = JSON.stringify(dashboardTree)

      expect(treeJson).toContain('vgoog1')
      expect(treeJson).toContain('legacy7')
      expect(treeJson).not.toContain('cred7')
      expect(treeJson).not.toContain('google:shared-id-7')
      expect(treeJson).not.toContain('ownership":{"type')

      const verifiedDto = serializeDashboardWishBloom(wishbloomDocs[0], 'google:shared-id-7')
      const legacyDto = serializeDashboardWishBloom(wishbloomDocs[1], 'google:shared-id-7')
      expect(verifiedDto.ownershipStatus).toBe('verified')
      expect(legacyDto.ownershipStatus).toBe('legacy-unverified')
    })
  })

  describe('UI privacy copy, AccountDeletionSection gate & next.config.mjs SW isolation', () => {
    it('disables /api/ caching in next.config.mjs Workbox config and pauses self-serve deletion in UI', () => {
      const root = process.cwd()
      const nextConfigSrc = fs.readFileSync(path.join(root, 'next.config.mjs'), 'utf8')
      expect(nextConfigSrc).toMatch(/urlPattern:\s*\/\\\/api\\\/\.\*\$\/i[\s\S]*?handler:\s*['"]NetworkOnly['"]/)
      expect(nextConfigSrc).not.toContain("cacheName: 'api-cache'")

      const deletionUiSrc = fs.readFileSync(
        path.join(root, 'components/dashboard/AccountDeletionSection.tsx'),
        'utf8'
      )
      expect(deletionUiSrc).not.toContain('/api/user/delete')
      expect(deletionUiSrc).toContain('Self-Serve Deletion Paused')
      expect(deletionUiSrc).toContain('agarwalnaveen9001@gmail.com')

      const privacySrc = fs.readFileSync(path.join(root, 'app/privacy/page.tsx'), 'utf8')
      expect(privacySrc).toContain('temporarily paused')
      expect(privacySrc).toContain('agarwalnaveen9001@gmail.com')
      expect(privacySrc).not.toContain('You can delete your account and associated personal data directly')
    })
  })
})
