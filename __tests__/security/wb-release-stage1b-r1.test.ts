import crypto from 'node:crypto'
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'

const emailQuotaDocs: Array<Record<string, unknown>> = []
const wishbloomDocs: Array<Record<string, unknown>> = []
const capturedRateLimitIdentifiers: string[] = []
let mockSession: Record<string, unknown> | null = null

jest.mock('@/lib/mongodb', () => ({
  __esModule: true,
  default: jest.fn(async () => ({})),
}))

jest.mock('@/lib/auth', () => ({
  __esModule: true,
  authOptions: {},
}))

jest.mock('@/models/EmailQuota', () => ({
  __esModule: true,
  default: {
    updateOne: jest.fn(async (filter: { _id: string }, update: { $setOnInsert: Record<string, unknown> }) => {
      const existing = emailQuotaDocs.find((d) => d._id === filter._id)
      if (!existing) {
        emailQuotaDocs.push({ _id: filter._id, ...update.$setOnInsert })
      }
      return { acknowledged: true }
    }),
    findOneAndUpdate: jest.fn((filter: { _id: string; count?: { $lt?: number; $gt?: number } }, update: { $inc: { count: number } }) => {
      const doc = emailQuotaDocs.find((d) => d._id === filter._id)
      let matched: Record<string, unknown> | null = null
      if (doc) {
        const cur = Number(doc.count ?? 0)
        const ltOk = filter.count?.$lt === undefined || cur < filter.count.$lt
        const gtOk = filter.count?.$gt === undefined || cur > filter.count.$gt
        if (ltOk && gtOk) {
          doc.count = cur + update.$inc.count
          matched = { ...doc }
        }
      }
      return { lean: async () => matched }
    }),
  },
}))

jest.mock('@/models/WishBloom', () => ({
  __esModule: true,
  default: {
    exists: jest.fn(async (filter: Record<string, unknown>) => {
      const hit = wishbloomDocs.find(
        (d) =>
          d.uniqueUrl === filter.uniqueUrl &&
          d.isArchived !== true &&
          (!filter['ownership.ownerKey'] ||
            (d.ownership as { ownerKey?: string } | undefined)?.ownerKey ===
              filter['ownership.ownerKey'])
      )
      return hit ? { _id: 'wb-1' } : null
    }),
  },
}))

jest.mock('next-auth/next', () => ({
  __esModule: true,
  getServerSession: jest.fn(async () => mockSession),
}))

jest.mock('@/lib/email/brevo', () => ({
  __esModule: true,
  brevoEmailService: {
    sendWishBloomNotification: jest.fn(async () => ({ messageId: 'msg-stage1b-r1' })),
  },
}))

jest.mock('@/lib/rate-limit', () => ({
  __esModule: true,
  rateLimiters: {
    email: { id: 'ip' },
    emailPerPublication: { id: 'pub' },
    emailPerCreator: { id: 'creator' },
    emailPerCapability: { id: 'cap' },
  },
  withRateLimit: jest.fn(async (_req: Request, handler: () => Promise<Response>) => handler()),
  checkRateLimit: jest.fn(
    async (
      _req: Request,
      _limiter: unknown,
      options?: { identifier?: string; failClosed?: boolean }
    ) => {
      if (options?.identifier) {
        capturedRateLimitIdentifiers.push(options.identifier)
      }
      return { success: true, limit: 10, remaining: 9, reset: Date.now() + 60_000 }
    }
  ),
}))

jest.mock('next-auth/react', () => ({
  __esModule: true,
  getCsrfToken: jest.fn(async () => 'csrf-mock-stage1b-r1'),
  useSession: jest.fn(() => ({ data: null, status: 'unauthenticated', update: jest.fn() })),
  SessionProvider: ({ children }: { children: unknown }) => children,
  SessionContext: null,
}))

jest.mock('@/store/useWishBloomStore', () => ({
  __esModule: true,
  default: {
    getState: () => ({ resetStore: jest.fn() }),
    persist: { rehydrate: jest.fn() },
  },
}))

import { computeKeyedEmailIdentifier } from '@/lib/email-privacy'
import { consumeEmailQuotas } from '@/lib/email-quota'
import { issueEmailShareToken } from '@/lib/email-capability'
import { POST as sendEmail } from '@/app/api/email/route'
import { executeVerifiedSignOut } from '@/lib/client-signout'
import { classifyCrossTabInvalidation } from '@/components/Providers'
import {
  AUTH_VERIFICATION_STATE_KEY,
  clearAuthVerificationMarker,
  clearLocalDraftsOnSignOut,
  getAuthVerificationMarker,
  getScopedDraftKey,
  getScopedStorageKey,
  hashAccountScope,
  isClientSessionTagRevoked,
  resetStorageScopeCoordinatorForTesting,
  setAuthVerificationMarker,
  subscribeCrossTabScopeInvalidation,
} from '@/lib/local-draft-storage'

const ORIGINAL_SECRET = process.env.NEXTAUTH_SECRET

describe('Stage 1B-R1: Email Identifier Privacy, Sign-Out Verification & Cross-Tab Isolation', () => {
  beforeEach(() => {
    emailQuotaDocs.length = 0
    wishbloomDocs.length = 0
    capturedRateLimitIdentifiers.length = 0
    mockSession = null
    process.env.NEXTAUTH_SECRET = 'test-stage1b-r1-secret-key-at-least-32-chars'
    resetStorageScopeCoordinatorForTesting('loading')
  })

  afterEach(() => {
    if (ORIGINAL_SECRET === undefined) {
      delete process.env.NEXTAUTH_SECRET
    } else {
      process.env.NEXTAUTH_SECRET = ORIGINAL_SECRET
    }
    jest.restoreAllMocks()
  })

  describe('Task 1 — Domain-separated keyed HMAC-SHA256 email identifiers', () => {
    it('differs from unkeyed SHA-256, separates stores and namespaces, and rotates with NEXTAUTH_SECRET', () => {
      const slug = 'birthday-secret-aria-2026'
      const unkeyedSha = crypto.createHash('sha256').update(slug, 'utf8').digest('hex').slice(0, 32)

      const redisPub = computeKeyedEmailIdentifier({
        store: 'redis-ratelimit',
        namespace: 'pub',
        value: slug,
      })
      const mongoPub = computeKeyedEmailIdentifier({
        store: 'mongo-quota',
        namespace: 'pub',
        value: slug,
      })
      const redisCreator = computeKeyedEmailIdentifier({
        store: 'redis-ratelimit',
        namespace: 'creator',
        value: slug,
      })
      const redisCap = computeKeyedEmailIdentifier({
        store: 'redis-ratelimit',
        namespace: 'cap',
        value: slug,
      })

      expect(redisPub).toMatch(/^[a-f0-9]{32}$/)
      expect(redisPub).not.toBe(unkeyedSha)
      expect(redisPub).not.toBe(mongoPub)
      expect(redisPub).not.toBe(redisCreator)
      expect(redisPub).not.toBe(redisCap)
      expect(redisPub).not.toContain(slug)

      // Deterministic for same secret + store + namespace + value
      expect(
        computeKeyedEmailIdentifier({
          store: 'redis-ratelimit',
          namespace: 'pub',
          value: slug,
        })
      ).toBe(redisPub)

      // Secret rotation produces unlinkable new digests
      process.env.NEXTAUTH_SECRET = 'rotated-stage1b-r1-secret-key-at-least-32-chars'
      const rotatedRedisPub = computeKeyedEmailIdentifier({
        store: 'redis-ratelimit',
        namespace: 'pub',
        value: slug,
      })
      const rotatedMongoPub = computeKeyedEmailIdentifier({
        store: 'mongo-quota',
        namespace: 'pub',
        value: slug,
      })
      expect(rotatedRedisPub).not.toBe(redisPub)
      expect(rotatedMongoPub).not.toBe(mongoPub)
    })

    it('fails closed when NEXTAUTH_SECRET is missing or too short', async () => {
      process.env.NEXTAUTH_SECRET = 'short'
      expect(() =>
        computeKeyedEmailIdentifier({
          store: 'redis-ratelimit',
          namespace: 'pub',
          value: 'aria-bloom',
        })
      ).toThrow()

      const quotaRes = await consumeEmailQuotas({
        uniqueUrl: 'aria-bloom',
        creatorScope: 'google:user-1',
      })
      expect(quotaRes.allowed).toBe(false)
      if (!quotaRes.allowed) {
        expect(quotaRes.status).toBe(503)
        expect(quotaRes.code).toBe('EMAIL_QUOTA_UNAVAILABLE')
      }
      expect(emailQuotaDocs).toHaveLength(0)

      wishbloomDocs.push({
        uniqueUrl: 'aria-bloom',
        isArchived: false,
        ownership: { ownerKey: 'google:user-1' },
      })
      mockSession = {
        user: { id: 'user-1', provider: 'google', email: 'aria@example.com' },
      }
      const req = new Request('http://localhost:3000/api/email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({
          recipientEmail: 'friend@example.com',
          recipientName: 'Friend',
          senderName: 'Aria',
          wishbloomUrl: 'http://localhost:3000/aria-bloom',
        }),
      })
      const res = await sendEmail(req)
      expect(res.status).toBe(503)
      expect(capturedRateLimitIdentifiers).toHaveLength(0)
    })

    it('never passes raw slugs, creator keys, or capability IDs to Redis or MongoDB EmailQuota', async () => {
      const slug = 'ultra-private-slug-987654'
      const creatorOwnerKey = 'google:owner-secret-id-42'
      wishbloomDocs.push({
        uniqueUrl: slug,
        isArchived: false,
        ownership: { ownerKey: creatorOwnerKey },
      })

      const token = issueEmailShareToken({
        uniqueUrl: slug,
        scope: 'anonymous',
      })

      const req = new Request('http://localhost:3000/api/email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({
          recipientEmail: 'guest@example.com',
          recipientName: 'Maya',
          senderName: 'Riya',
          wishbloomUrl: `http://localhost:3000/${slug}`,
          shareToken: token,
        }),
      })

      const res = await sendEmail(req)
      expect(res.status).toBe(200)

      // Decode capability payload to verify jti never appears in raw form either
      const encodedPayload = token.split('.')[1]
      const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as {
        jti: string
      }

      expect(capturedRateLimitIdentifiers).toHaveLength(3)
      const expectedRedisPub = computeKeyedEmailIdentifier({
        store: 'redis-ratelimit',
        namespace: 'pub',
        value: slug,
      })
      expect(capturedRateLimitIdentifiers).toContain(`email:pub:${expectedRedisPub}`)
      for (const id of capturedRateLimitIdentifiers) {
        expect(id).not.toContain(slug)
        expect(id).not.toContain(creatorOwnerKey)
        expect(id).not.toContain(payload.jti)
        expect(id).not.toContain(`anon:${slug}`)
      }

      expect(emailQuotaDocs.length).toBeGreaterThanOrEqual(4)
      const expectedMongoPub = computeKeyedEmailIdentifier({
        store: 'mongo-quota',
        namespace: 'pub',
        value: slug,
      })
      expect(
        emailQuotaDocs.some((d) => String(d._id).startsWith(`pub:${expectedMongoPub}:`))
      ).toBe(true)
      for (const doc of emailQuotaDocs) {
        const id = String(doc._id)
        expect(id).not.toContain(slug)
        expect(id).not.toContain(creatorOwnerKey)
        expect(id).not.toContain(payload.jti)
        expect(id).not.toContain(`anon:${slug}`)
      }
    })
  })

  describe('Task 2 — Verified client sign-out error handling & retry semantics', () => {
    it('fails explicitly on HTTP 503, network error, missing CSRF, CSRF error URL, cross-origin URL, and ambiguous JSON, then succeeds on retry', async () => {
      const beforeHook = jest.fn()

      // 1) HTTP 503 revocation unavailable
      const res503 = await executeVerifiedSignOut({
        baseOrigin: 'http://localhost:3000',
        getCsrfToken: async () => 'csrf-1',
        onBeforeRequest: beforeHook,
        fetchImpl: jest.fn(
          async () =>
            new Response(
              JSON.stringify({
                success: false,
                code: 'SIGNOUT_REVOCATION_UNAVAILABLE',
                error: 'Revocation database unavailable.',
              }),
              { status: 503, headers: { 'Content-Type': 'application/json' } }
            )
        ) as unknown as typeof fetch,
      })
      expect(res503).toEqual({
        ok: false,
        code: 'REVOCATION_FAILED',
        status: 503,
        error: 'Revocation database unavailable.',
      })

      // 2) Network failure
      const resNet = await executeVerifiedSignOut({
        baseOrigin: 'http://localhost:3000',
        getCsrfToken: async () => 'csrf-2',
        fetchImpl: jest.fn(async () => {
          throw new TypeError('Failed to fetch')
        }) as unknown as typeof fetch,
      })
      expect(resNet.ok).toBe(false)
      if (!resNet.ok) expect(resNet.code).toBe('NETWORK_ERROR')

      // 3) Missing CSRF token
      const fetchNeverCalled = jest.fn()
      const resMissingCsrf = await executeVerifiedSignOut({
        baseOrigin: 'http://localhost:3000',
        getCsrfToken: async () => undefined,
        fetchImpl: fetchNeverCalled as unknown as typeof fetch,
      })
      expect(resMissingCsrf.ok).toBe(false)
      if (!resMissingCsrf.ok) expect(resMissingCsrf.code).toBe('CSRF_MISSING')
      expect(fetchNeverCalled).not.toHaveBeenCalled()

      // 4) NextAuth HTTP 200 CSRF mismatch redirect payload
      const resCsrfRedirect = await executeVerifiedSignOut({
        baseOrigin: 'http://localhost:3000',
        getCsrfToken: async () => 'stale-csrf',
        fetchImpl: jest.fn(
          async () =>
            new Response(
              JSON.stringify({ url: 'http://localhost:3000/api/auth/signin?csrf=true' }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
        ) as unknown as typeof fetch,
      })
      expect(resCsrfRedirect.ok).toBe(false)
      if (!resCsrfRedirect.ok) expect(resCsrfRedirect.code).toBe('CSRF_FAILED')

      // 5) Malformed / ambiguous 200 response
      const resAmbiguous = await executeVerifiedSignOut({
        baseOrigin: 'http://localhost:3000',
        getCsrfToken: async () => 'csrf-5',
        fetchImpl: jest.fn(
          async () => new Response('<html>oops</html>', { status: 200 })
        ) as unknown as typeof fetch,
      })
      expect(resAmbiguous.ok).toBe(false)
      if (!resAmbiguous.ok) expect(resAmbiguous.code).toBe('AMBIGUOUS_RESPONSE')

      // 6) Cross-origin redirect target rejected
      const resCrossOrigin = await executeVerifiedSignOut({
        baseOrigin: 'http://localhost:3000',
        getCsrfToken: async () => 'csrf-6',
        fetchImpl: jest.fn(
          async () =>
            new Response(JSON.stringify({ url: 'https://evil.example/' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
        ) as unknown as typeof fetch,
      })
      expect(resCrossOrigin.ok).toBe(false)
      if (!resCrossOrigin.ok) expect(resCrossOrigin.code).toBe('AMBIGUOUS_RESPONSE')

      // 6b) HTTP 200 without explicit server-side revoked:true MUST fail closed
      const resUnconfirmed = await executeVerifiedSignOut({
        baseOrigin: 'http://localhost:3000',
        expectedSessionTag: '0123456789abcdef',
        getCsrfToken: async () => 'csrf-unconfirmed',
        fetchImpl: jest.fn(
          async () =>
            new Response(JSON.stringify({ url: 'http://localhost:3000/' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
        ) as unknown as typeof fetch,
      })
      expect(resUnconfirmed.ok).toBe(false)
      if (!resUnconfirmed.ok) expect(resUnconfirmed.code).toBe('REVOCATION_FAILED')

      // 7) Recovery & retry with fresh CSRF and explicit server revocation confirmation succeeds
      const retryFetch = jest.fn(
        async () =>
          new Response(
            JSON.stringify({ url: 'http://localhost:3000/', success: true, revoked: true }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          )
      )
      const resOk = await executeVerifiedSignOut({
        baseOrigin: 'http://localhost:3000',
        getCsrfToken: async () => 'csrf-fresh-retry',
        onBeforeRequest: beforeHook,
        fetchImpl: retryFetch as unknown as typeof fetch,
      })
      expect(resOk).toEqual({ ok: true, redirectUrl: '/' })
      expect(beforeHook).toHaveBeenCalledTimes(2)
      const init = (retryFetch.mock.calls[0] as unknown as [string, RequestInit])[1]
      expect(String(init.body)).toContain('csrfToken=csrf-fresh-retry')
      expect(String(init.body)).toContain('json=true')
    })
  })

  describe('Task 3 — Cross-tab session isolation', () => {
    it('isolates delayed sign-out events, account switches, and storage-cleared events from active sessions', () => {
      const scopeA = hashAccountScope('google', 'user-a')
      const scopeB = hashAccountScope('google', 'user-b')

      // Delayed sign-out from old session MUST NOT suppress new active session
      expect(
        classifyCrossTabInvalidation({
          eventType: 'sign-out',
          meta: { revokedTag: 'tag_old_session', ts: 1000 },
          activeTag: 'tag_new_session',
          activeScope: scopeA,
          sessionObservedAt: 2000,
        })
      ).toEqual({ kind: 'revoke-stale-tag-only', revokedTag: 'tag_old_session' })

      // Matching sign-out DOES apply sign-out
      expect(
        classifyCrossTabInvalidation({
          eventType: 'sign-out',
          meta: { revokedTag: 'tag_new_session', ts: 2500 },
          activeTag: 'tag_new_session',
          activeScope: scopeA,
          sessionObservedAt: 2000,
        })
      ).toEqual({ kind: 'apply-signout', revokedTag: 'tag_new_session' })

      // Delayed untagged sign-out stamped before current session observation is ignored
      expect(
        classifyCrossTabInvalidation({
          eventType: 'sign-out',
          meta: { ts: 1500 },
          activeTag: 'tag_new_session',
          activeScope: scopeA,
          sessionObservedAt: 2000,
        })
      ).toEqual({ kind: 'ignore' })

      // Fresh untagged sign-out applies normally
      expect(
        classifyCrossTabInvalidation({
          eventType: 'sign-out',
          meta: { ts: 2500 },
          activeTag: 'tag_new_session',
          activeScope: scopeA,
          sessionObservedAt: 2000,
        })
      ).toEqual({ kind: 'apply-signout' })

      // Account switch only aborts in-flight drafts; never revokes session
      expect(
        classifyCrossTabInvalidation({
          eventType: 'account-switch',
          meta: { revokedTag: 'tag_new_session', ts: 2500 },
          activeTag: 'tag_new_session',
          activeScope: scopeA,
          sessionObservedAt: 2000,
        })
      ).toEqual({ kind: 'abort-drafts-only' })

      // Storage cleared on another scope key is ignored completely
      expect(
        classifyCrossTabInvalidation({
          eventType: 'storage-cleared',
          meta: { clearedKey: getScopedDraftKey(scopeB), ts: 2500 },
          activeTag: 'tag_new_session',
          activeScope: scopeA,
          sessionObservedAt: 2000,
        })
      ).toEqual({ kind: 'ignore' })

      // Storage cleared on active scope key only aborts drafts; never revokes session
      expect(
        classifyCrossTabInvalidation({
          eventType: 'storage-cleared',
          meta: { clearedKey: getScopedStorageKey(scopeA), ts: 2500 },
          activeTag: 'tag_new_session',
          activeScope: scopeA,
          sessionObservedAt: 2000,
        })
      ).toEqual({ kind: 'abort-drafts-only' })

      // Global localStorage.clear() (key === null) only aborts drafts; never revokes session
      expect(
        classifyCrossTabInvalidation({
          eventType: 'storage-cleared',
          meta: { clearedKey: null, ts: 2500 },
          activeTag: 'tag_new_session',
          activeScope: scopeA,
          sessionObservedAt: 2000,
        })
      ).toEqual({ kind: 'abort-drafts-only' })
    })

    it('only marks revokedTag on explicit sign-out events and passes clearedKey on storage-cleared', () => {
      const listeners = new Map<string, Array<(ev: MessageEvent) => void>>()
      const origBC = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel
      const origWindow = (globalThis as { window?: unknown }).window
      const windowListeners: Array<(ev: StorageEvent) => void> = []

      class MockBroadcastChannel {
        constructor() {}
        addEventListener(type: string, cb: (ev: MessageEvent) => void) {
          const arr = listeners.get(type) ?? []
          arr.push(cb)
          listeners.set(type, arr)
        }
        removeEventListener(type: string, cb: (ev: MessageEvent) => void) {
          const arr = listeners.get(type) ?? []
          listeners.set(
            type,
            arr.filter((fn) => fn !== cb)
          )
        }
        close() {}
      }

      Object.defineProperty(globalThis, 'BroadcastChannel', {
        configurable: true,
        writable: true,
        value: MockBroadcastChannel,
      })
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
          addEventListener: (type: string, cb: (ev: StorageEvent) => void) => {
            if (type === 'storage') windowListeners.push(cb)
          },
          removeEventListener: (_type: string, cb: (ev: StorageEvent) => void) => {
            const idx = windowListeners.indexOf(cb)
            if (idx >= 0) windowListeners.splice(idx, 1)
          },
        },
      })

      const events: Array<{ type: string; meta?: unknown }> = []
      const unsub = subscribeCrossTabScopeInvalidation((type, meta) => {
        events.push({ type, meta })
      })

      try {
        const msgListeners = listeners.get('message') ?? []
        // Non-sign-out event with revokedTag MUST NOT mark tag revoked
        msgListeners.forEach((fn) =>
          fn({
            data: {
              type: 'account-switch',
              senderId: 'other-tab',
              revokedTag: 'tag_should_stay_valid',
              ts: 1234,
            },
          } as MessageEvent)
        )
        expect(isClientSessionTagRevoked('tag_should_stay_valid')).toBe(false)

        // Explicit sign-out event DOES mark ONLY that tag revoked and forwards ts
        msgListeners.forEach((fn) =>
          fn({
            data: {
              type: 'sign-out',
              senderId: 'other-tab',
              revokedTag: 'tag_explicit_signout',
              ts: 5678,
            },
          } as MessageEvent)
        )
        expect(isClientSessionTagRevoked('tag_explicit_signout')).toBe(true)
        expect(isClientSessionTagRevoked('tag_should_stay_valid')).toBe(false)

        // Storage removal emits storage-cleared with clearedKey
        const keyRemoved = 'wishbloom-draft::acc-abc'
        windowListeners.forEach((fn) =>
          fn({ key: keyRemoved, newValue: null } as StorageEvent)
        )

        expect(events[0]).toEqual({
          type: 'account-switch',
          meta: { revokedTag: 'tag_should_stay_valid', ts: 1234 },
        })
        expect(events[1]).toEqual({
          type: 'sign-out',
          meta: { revokedTag: 'tag_explicit_signout', ts: 5678 },
        })
        expect(events[2]?.type).toBe('storage-cleared')
        expect((events[2]?.meta as { clearedKey?: string }).clearedKey).toBe(keyRemoved)
      } finally {
        unsub()
        Object.defineProperty(globalThis, 'BroadcastChannel', {
          configurable: true,
          writable: true,
          value: origBC,
        })
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          writable: true,
          value: origWindow,
        })
      }
    })

    it('persists non-PII session verification marker across outages and clears it on sign-out', () => {
      const storeMap = new Map<string, string>()
      const mockSessionStorage = {
        get length() {
          return storeMap.size
        },
        key: (i: number) => Array.from(storeMap.keys())[i] ?? null,
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storeMap.set(k, v)
        },
        removeItem: (k: string) => {
          storeMap.delete(k)
        },
        clear: () => {
          storeMap.clear()
        },
      }
      const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: { sessionStorage: mockSessionStorage, localStorage: mockSessionStorage },
      })

      try {
        expect(getAuthVerificationMarker()).toBeNull()
        setAuthVerificationMarker('active')
        expect(getAuthVerificationMarker()).toBe('active')
        expect(mockSessionStorage.getItem(AUTH_VERIFICATION_STATE_KEY)).toBe('active')

        // Consecutive outage updates marker to 'unverified' without storing any PII
        setAuthVerificationMarker('unverified')
        expect(getAuthVerificationMarker()).toBe('unverified')
        expect(mockSessionStorage.getItem(AUTH_VERIFICATION_STATE_KEY)).toBe('unverified')

        // Malformed/tampered marker values are ignored cleanly
        mockSessionStorage.setItem(AUTH_VERIFICATION_STATE_KEY, 'user@example.com')
        expect(getAuthVerificationMarker()).toBeNull()

        // Confirmed sign-out clears the verification marker alongside draft partitions
        setAuthVerificationMarker('unverified')
        clearLocalDraftsOnSignOut(mockSessionStorage)
        expect(getAuthVerificationMarker()).toBeNull()

        // Explicit clear helper works standalone (e.g., confirmed 200 {} unauthenticated)
        setAuthVerificationMarker('active')
        clearAuthVerificationMarker()
        expect(getAuthVerificationMarker()).toBeNull()
      } finally {
        if (origWindow) {
          Object.defineProperty(globalThis, 'window', origWindow)
        } else {
          delete (globalThis as { window?: unknown }).window
        }
      }
    })
  })
})
