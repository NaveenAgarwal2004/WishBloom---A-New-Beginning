import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import type { Session } from 'next-auth'

type DocRecord = Record<string, unknown>

const wishbloomDocs: DocRecord[] = []
const emailQuotaDocs: DocRecord[] = []
let currentSession: Session | null = null
let injectQuotaErrorOnce: Error | null = null
let simulateDuplicateKeyRaceOnce = false

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T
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

function matchesFilter(doc: DocRecord, filter: Record<string, unknown>): boolean {
  for (const [key, condition] of Object.entries(filter)) {
    const actual = getByPath(doc, key)
    if (condition !== null && typeof condition === 'object' && !Array.isArray(condition)) {
      const ops = condition as Record<string, unknown>
      if ('$ne' in ops && actual === ops.$ne) return false
      if ('$lt' in ops && !(Number(actual ?? 0) < Number(ops.$lt))) return false
      if ('$gt' in ops && !(Number(actual ?? 0) > Number(ops.$gt))) return false
    } else if (actual !== condition) {
      return false
    }
  }
  return true
}

jest.mock('@/lib/env', () => ({
  __esModule: true,
  isDev: false,
  env: {
    MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_stage1a_r1_mock',
    DB_NAME: 'wishbloom_stage1a_r1_mock',
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: 'test-key',
    CLOUDINARY_API_SECRET: 'test-secret',
    BREVO_API_KEY: 'test-brevo-key',
    BREVO_SENDER_EMAIL: 'noreply@wishbloom.app',
    BREVO_SENDER_NAME: 'WishBloom',
    NEXTAUTH_SECRET: 'stage1a-r1-test-nextauth-secret-min-32-chars',
    NEXTAUTH_URL: 'https://wishblooms.in',
    ALLOWED_ORIGINS: 'https://wishblooms.in',
    NEXT_PUBLIC_BASE_URL: 'https://wishblooms.in',
    ADMIN_OWNER_KEYS: 'google:trusted-admin-user-id',
    GEMINI_API_KEY: '',
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    NODE_ENV: 'test',
  },
  getEnv: () => ({
    MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_stage1a_r1_mock',
    DB_NAME: 'wishbloom_stage1a_r1_mock',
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
  default: {
    exists(filter: Record<string, unknown>) {
      return Promise.resolve(wishbloomDocs.some((d) => matchesFilter(d, filter)) ? { _id: '1' } : null)
    },
  },
}))

jest.mock('@/models/EmailQuota', () => ({
  __esModule: true,
  default: {
    async updateOne(
      filter: { _id: string },
      update: { $setOnInsert?: Record<string, unknown> },
      options: { upsert?: boolean } = {}
    ) {
      if (injectQuotaErrorOnce) {
        const err = injectQuotaErrorOnce
        injectQuotaErrorOnce = null
        throw err
      }

      if (simulateDuplicateKeyRaceOnce && options.upsert) {
        simulateDuplicateKeyRaceOnce = false
        const existingIdx = emailQuotaDocs.findIndex((d) => d._id === filter._id)
        if (existingIdx === -1) {
          emailQuotaDocs.push({
            _id: filter._id,
            ...(update.$setOnInsert ? deepClone(update.$setOnInsert) : {}),
            count: 0,
          })
        }
        const dupErr = new Error('E11000 duplicate key error collection: emailquotas') as Error & {
          code?: number
        }
        dupErr.code = 11000
        throw dupErr
      }

      const idx = emailQuotaDocs.findIndex((d) => d._id === filter._id)
      if (idx === -1 && options.upsert) {
        emailQuotaDocs.push({
          _id: filter._id,
          ...(update.$setOnInsert ? deepClone(update.$setOnInsert) : {}),
          count: Number(update.$setOnInsert?.count ?? 0),
        })
      }
      return { acknowledged: true }
    },
    findOneAndUpdate(
      filter: { _id: string; count?: { $lt?: number; $gt?: number } },
      update: { $inc?: { count?: number }; $setOnInsert?: Record<string, unknown> },
      options: { upsert?: boolean; new?: boolean } = {}
    ) {
      const execute = async () => {
        if (injectQuotaErrorOnce) {
          const err = injectQuotaErrorOnce
          injectQuotaErrorOnce = null
          throw err
        }

        const idx = emailQuotaDocs.findIndex((d) => d._id === filter._id)
        if (idx === -1) {
          if (!options.upsert) return null
          const doc: DocRecord = {
            _id: filter._id,
            ...(update.$setOnInsert ? deepClone(update.$setOnInsert) : {}),
            count: Number(update.$inc?.count ?? 0),
          }
          emailQuotaDocs.push(doc)
          return deepClone(doc)
        }

        const current = emailQuotaDocs[idx]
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

      const promise = execute()
      return Object.assign(promise, {
        lean: () => promise,
      })
    },
  },
}))

import {
  MemoryRateLimiter,
  buildRateLimiter,
  checkRateLimit,
  parseWindowMs,
  rateLimiters,
  withRateLimit,
} from '@/lib/rate-limit'
import { verifySameOrigin } from '@/lib/http-security'
import {
  extractTrustedWishBloomSlug,
  inspectEmailShareToken,
  issueEmailShareToken,
} from '@/lib/email-capability'
import { DEFAULT_EMAIL_QUOTA_LIMITS, consumeEmailQuotas } from '@/lib/email-quota'
import { POST as sendEmail } from '@/app/api/email/route'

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

function makeEmailRequest(
  body: Record<string, unknown>,
  headersOverride: Record<string, string> = {}
): Request {
  const headers = new Headers({
    'content-type': 'application/json',
    origin: 'https://wishblooms.in',
    ...headersOverride,
  })
  return new Request('https://wishblooms.in/api/email', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

function resetInMemoryLimiters() {
  for (const limiter of Object.values(rateLimiters)) {
    if (limiter instanceof MemoryRateLimiter) {
      limiter.reset()
    }
  }
}

describe('WishBloom Stage 1A-R1 Security & Consent Hardening', () => {
  const originalFetch = global.fetch

  beforeEach(() => {
    wishbloomDocs.length = 0
    emailQuotaDocs.length = 0
    currentSession = null
    injectQuotaErrorOnce = null
    simulateDuplicateKeyRaceOnce = false
    resetInMemoryLimiters()
  })

  afterEach(() => {
    jest.restoreAllMocks()
    global.fetch = originalFetch
  })

  describe('Task 1A — Real Rate-Limiter Limits, Windows & Fail-Closed Handling', () => {
    it('honors configured limits and window durations instead of defaulting to 100 req / 1 min', async () => {
      expect(parseWindowMs('15 m')).toBe(900_000)
      expect(parseWindowMs('1 h')).toBe(3_600_000)
      expect(parseWindowMs('2 s')).toBe(2_000)

      let now = 1_700_000_000_000
      jest.spyOn(Date, 'now').mockImplementation(() => now)

      const limiter = buildRateLimiter('15 m', 3)
      expect((await limiter.limit('ip-1')).success).toBe(true)
      expect((await limiter.limit('ip-1')).success).toBe(true)
      expect((await limiter.limit('ip-1')).success).toBe(true)
      const fourth = await limiter.limit('ip-1')
      expect(fourth.success).toBe(false)
      expect(fourth.limit).toBe(3)
      expect(fourth.remaining).toBe(0)

      // Still blocked at +14m
      now += 14 * 60_000
      expect((await limiter.limit('ip-1')).success).toBe(false)

      // Resets cleanly after configured 15m window elapses
      now += 60_001
      const afterReset = await limiter.limit('ip-1')
      expect(afterReset.success).toBe(true)
      expect(afterReset.remaining).toBe(2)
    })

    it('fails closed on security limiter errors or timeouts while keeping unrelated routes unchanged', async () => {
      const req = new Request('https://wishblooms.in/api/email', { method: 'POST' })
      const throwingLimiter = {
        limit: async () => {
          throw new Error('Redis socket connection refused')
        },
      }

      // Unrelated route default preserves fail-open
      const openHandler = jest.fn(async () => new Response('ok', { status: 200 }))
      const openRes = await withRateLimit(req, openHandler, throwingLimiter)
      expect(openRes.status).toBe(200)
      expect(openHandler).toHaveBeenCalledTimes(1)

      // Fail-closed security check rejects with 503 and never invokes handler
      const closedHandler = jest.fn(async () => new Response('should-not-run', { status: 200 }))
      const closedRes = await withRateLimit(req, closedHandler, throwingLimiter, { failClosed: true })
      expect(closedRes.status).toBe(503)
      expect(closedHandler).not.toHaveBeenCalled()

      // Hung Redis call times out and fails closed
      const hangingLimiter = {
        limit: () => new Promise<never>(() => {}),
      }
      const timeoutCheck = await checkRateLimit(req, hangingLimiter, {
        failClosed: true,
        timeoutMs: 25,
      })
      expect(timeoutCheck.success).toBe(false)
      expect(timeoutCheck.unavailable).toBe(true)
    })
  })

  describe('Task 1B — Trusted Origin Validation Without Forwarded Headers & HKDF Capabilities', () => {
    it('rejects attacker X-Forwarded-Host / X-Forwarded-Proto / Host spoofing', () => {
      const spoofedReq = new Request('https://evil-phish.example/api/email', {
        method: 'POST',
        headers: {
          origin: 'https://evil-phish.example',
          host: 'evil-phish.example',
          'x-forwarded-host': 'evil-phish.example',
          'x-forwarded-proto': 'https',
        },
      })

      expect(verifySameOrigin(spoofedReq).ok).toBe(false)
      expect(extractTrustedWishBloomSlug('https://evil-phish.example/my-slug', spoofedReq)).toBeNull()
      expect(extractTrustedWishBloomSlug('https://wishblooms.in/my-slug', spoofedReq)).toEqual({
        slug: 'my-slug',
        canonicalUrl: 'https://wishblooms.in/my-slug',
      })
    })

    it('uses HKDF domain-separated keys and enforces strict expiration & claim validation', () => {
      const now = 1_700_000_000_000
      const token = issueEmailShareToken({
        uniqueUrl: 'slug-alpha',
        scope: 'anonymous',
        nowMs: now,
      })

      const validCheck = inspectEmailShareToken({
        token,
        uniqueUrl: 'slug-alpha',
        authState: { status: 'anonymous' },
        nowMs: now + 1000,
      })
      expect(validCheck.valid).toBe(true)
      if (validCheck.valid) {
        expect(validCheck.payload.jti.length).toBeGreaterThanOrEqual(8)
      }

      // Raw NEXTAUTH_SECRET HMAC (without HKDF domain separation) is rejected
      const legacyPayload = Buffer.from(
        JSON.stringify({
          v: 1,
          jti: 'legacyjti1234',
          uniqueUrl: 'slug-alpha',
          scope: 'anonymous',
          iat: now,
          exp: now + 3600_000,
        }),
        'utf8'
      ).toString('base64url')
      const legacySig = crypto
        .createHmac('sha256', 'stage1a-r1-test-nextauth-secret-min-32-chars')
        .update(legacyPayload)
        .digest('base64url')
      expect(
        inspectEmailShareToken({
          token: `wb_email_v1.${legacyPayload}.${legacySig}`,
          uniqueUrl: 'slug-alpha',
          authState: { status: 'anonymous' },
          nowMs: now + 1000,
        }).valid
      ).toBe(false)

      // Exact expiration boundary and over-expired tokens fail closed
      expect(
        inspectEmailShareToken({
          token,
          uniqueUrl: 'slug-alpha',
          authState: { status: 'anonymous' },
          nowMs: now + 24 * 60 * 60 * 1000,
        }).valid
      ).toBe(false)

      // Malformed / wrong owner / cross-publication all fail
      expect(
        inspectEmailShareToken({
          token: 'wb_email_v1.bad',
          uniqueUrl: 'slug-alpha',
          authState: { status: 'anonymous' },
        }).valid
      ).toBe(false)
      expect(
        inspectEmailShareToken({
          token,
          uniqueUrl: 'slug-beta',
          authState: { status: 'anonymous' },
          nowMs: now + 1000,
        }).valid
      ).toBe(false)
      expect(
        inspectEmailShareToken({
          token,
          uniqueUrl: 'slug-alpha',
          authState: {
            status: 'authenticated',
            owner: { ownerKey: 'google:someone', provider: 'google', accountId: 'someone' },
          },
          nowMs: now + 1000,
        }).valid
      ).toBe(false)
    })
  })

  describe('Task 1C — Durable /api/email Quotas, Concurrency, Global Budget & Fail-Closed Guarantees', () => {
    it('caps capability reuse even across rotated IPs and protects publication & creator quotas cleanly', async () => {
      const fetchMock = jest.fn(async () => new Response(JSON.stringify({ messageId: 'ok' }), { status: 201 }))
      global.fetch = fetchMock as unknown as typeof fetch

      wishbloomDocs.push({
        uniqueUrl: 'anon-bloom-1',
        isArchived: false,
      })

      const token = issueEmailShareToken({
        uniqueUrl: 'anon-bloom-1',
        scope: 'anonymous',
      })

      // Rotate x-forwarded-for every request -> perCapability limit (5) still triggers durably!
      for (let i = 0; i < DEFAULT_EMAIL_QUOTA_LIMITS.perCapability; i++) {
        const res = await sendEmail(
          makeEmailRequest(
            {
              recipientEmail: `friend${i}@example.com`,
              recipientName: 'Priya',
              wishbloomUrl: 'https://wishblooms.in/anon-bloom-1',
              senderName: 'Asha',
              shareToken: token,
            },
            { 'x-forwarded-for': `203.0.113.${i + 1}` }
          )
        )
        expect(res.status).toBe(200)
      }

      const overCapRes = await sendEmail(
        makeEmailRequest(
          {
            recipientEmail: 'friend99@example.com',
            recipientName: 'Priya',
            wishbloomUrl: 'https://wishblooms.in/anon-bloom-1',
            senderName: 'Asha',
            shareToken: token,
          },
          { 'x-forwarded-for': '203.0.113.99' }
        )
      )
      expect(overCapRes.status).toBe(429)
      expect((await overCapRes.json()).code).toBe('EMAIL_CAPABILITY_QUOTA_EXCEEDED')
      expect(fetchMock).toHaveBeenCalledTimes(DEFAULT_EMAIL_QUOTA_LIMITS.perCapability)
    })

    it('enforces per-publication, per-creator, and global budget guards with atomic rollback on downstream exhaustion', async () => {
      const now = new Date('2026-12-18T10:00:00.000Z')
      const smallLimits = {
        perCapability: 5,
        perPublicationDaily: 3,
        perCreatorDaily: 4,
        globalHourly: 5,
        globalDaily: 6,
      }

      // Send 3 on slug-1 (hits perPublicationDaily = 3)
      for (let i = 0; i < 3; i++) {
        const ok = await consumeEmailQuotas({
          uniqueUrl: 'slug-1',
          creatorScope: 'google:creator-a',
          limits: smallLimits,
          now,
        })
        expect(ok.allowed).toBe(true)
      }

      const pubExhausted = await consumeEmailQuotas({
        uniqueUrl: 'slug-1',
        creatorScope: 'google:creator-a',
        limits: smallLimits,
        now,
      })
      expect(pubExhausted.allowed).toBe(false)
      if (!pubExhausted.allowed) {
        expect(pubExhausted.code).toBe('EMAIL_PUBLICATION_QUOTA_EXCEEDED')
      }

      // Now creator-a uses slug-2 -> succeeds (creator count goes 3 -> 4), next hits creatorDaily = 4
      const slug2Ok = await consumeEmailQuotas({
        uniqueUrl: 'slug-2',
        creatorScope: 'google:creator-a',
        limits: smallLimits,
        now,
      })
      expect(slug2Ok.allowed).toBe(true)

      const creatorExhausted = await consumeEmailQuotas({
        uniqueUrl: 'slug-2',
        creatorScope: 'google:creator-a',
        limits: smallLimits,
        now,
      })
      expect(creatorExhausted.allowed).toBe(false)
      if (!creatorExhausted.allowed) {
        expect(creatorExhausted.code).toBe('EMAIL_CREATOR_QUOTA_EXCEEDED')
      }

      // Unrelated creator-b sends 1 more (globalHourly reaches 5/5); next hits globalHourly and rolls back publication & creator counts!
      const bOk = await consumeEmailQuotas({
        uniqueUrl: 'slug-3',
        creatorScope: 'google:creator-b',
        limits: smallLimits,
        now,
      })
      expect(bOk.allowed).toBe(true)

      const bGlobalHit = await consumeEmailQuotas({
        uniqueUrl: 'slug-3',
        creatorScope: 'google:creator-b',
        limits: smallLimits,
        now,
      })
      expect(bGlobalHit.allowed).toBe(false)
      if (!bGlobalHit.allowed) {
        expect(bGlobalHit.code).toBe('EMAIL_GLOBAL_BUDGET_EXCEEDED')
      }

      // Verify slug-3 remained at 1 (rolled back cleanly when global guard rejected)
      // and MongoDB EmailQuota stores only HMAC-SHA256 digests, never raw slugs.
      const { computeKeyedEmailIdentifier } = await import('@/lib/email-privacy')
      const slug3Digest = computeKeyedEmailIdentifier({
        store: 'mongo-quota',
        namespace: 'pub',
        value: 'slug-3',
      })
      const slug3Bucket = emailQuotaDocs.find((d) => String(d._id).startsWith(`pub:${slug3Digest}:`))
      expect(slug3Bucket?.count).toBe(1)
      expect(emailQuotaDocs.some((d) => String(d._id).includes('slug-3'))).toBe(false)
    })

    it('enforces exact concurrency bounds (including E11000 upsert retries) without quota overrun', async () => {
      const fetchMock = jest.fn(async () => new Response(JSON.stringify({ messageId: 'conc' }), { status: 201 }))
      global.fetch = fetchMock as unknown as typeof fetch

      wishbloomDocs.push({
        uniqueUrl: 'conc-bloom',
        isArchived: false,
      })

      const token = issueEmailShareToken({
        uniqueUrl: 'conc-bloom',
        scope: 'anonymous',
      })

      const responses = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          sendEmail(
            makeEmailRequest(
              {
                recipientEmail: `user${idx}@example.com`,
                recipientName: 'Priya',
                wishbloomUrl: 'https://wishblooms.in/conc-bloom',
                senderName: 'Asha',
                shareToken: token,
              },
              { 'x-forwarded-for': `198.51.100.${idx + 10}` }
            )
          )
        )
      )

      const statuses = responses.map((r) => r.status)
      expect(statuses.filter((s) => s === 200)).toHaveLength(DEFAULT_EMAIL_QUOTA_LIMITS.perCapability)
      expect(statuses.filter((s) => s === 429)).toHaveLength(10 - DEFAULT_EMAIL_QUOTA_LIMITS.perCapability)
      expect(fetchMock).toHaveBeenCalledTimes(DEFAULT_EMAIL_QUOTA_LIMITS.perCapability)

      // Verify E11000 concurrent initial-upsert contention recovers cleanly on retry
      simulateDuplicateKeyRaceOnce = true
      const dupRetryResult = await consumeEmailQuotas({
        uniqueUrl: 'dup-race-bloom',
        creatorScope: 'google:dup-user',
        limits: {
          perCapability: 5,
          perPublicationDaily: 5,
          perCreatorDaily: 5,
          globalHourly: 10,
          globalDaily: 10,
        },
      })
      expect(dupRetryResult.allowed).toBe(true)
      const { computeKeyedEmailIdentifier } = await import('@/lib/email-privacy')
      const dupDigest = computeKeyedEmailIdentifier({
        store: 'mongo-quota',
        namespace: 'pub',
        value: 'dup-race-bloom',
      })
      const dupBucket = emailQuotaDocs.find((d) => String(d._id).startsWith(`pub:${dupDigest}:`))
      expect(dupBucket?.count).toBe(1)
      expect(emailQuotaDocs.some((d) => String(d._id).includes('dup-race-bloom'))).toBe(false)
    })

    it('fails closed on quota backend or rate-limiter outages, blocks archived blooms, and preserves legitimate owner shares', async () => {
      const fetchMock = jest.fn(async () => new Response(JSON.stringify({ messageId: 'owner-ok' }), { status: 201 }))
      global.fetch = fetchMock as unknown as typeof fetch

      wishbloomDocs.push(
        {
          uniqueUrl: 'owner-bloom',
          isArchived: false,
          ownership: {
            type: 'authenticated',
            ownerKey: 'google:owner-1',
            provider: 'google',
            accountId: 'owner-1',
            createdVia: 'direct',
          },
        },
        {
          uniqueUrl: 'archived-bloom',
          isArchived: true,
          ownership: {
            type: 'authenticated',
            ownerKey: 'google:owner-1',
            provider: 'google',
            accountId: 'owner-1',
            createdVia: 'direct',
          },
        }
      )

      currentSession = makeSession({
        id: 'owner-1',
        email: 'owner1@example.com',
        name: 'Owner One',
        provider: 'google',
      })

      // Archived bloom blocked before quota burn -> 404
      const archRes = await sendEmail(
        makeEmailRequest({
          recipientEmail: 'friend@example.com',
          recipientName: 'Priya',
          wishbloomUrl: 'https://wishblooms.in/archived-bloom',
          senderName: 'Owner One',
        })
      )
      expect(archRes.status).toBe(404)
      expect(emailQuotaDocs).toHaveLength(0)

      // Quota DB failure -> 503 fail closed, 0 emails sent
      injectQuotaErrorOnce = new Error('Mongo quota connection timeout')
      const quotaFailRes = await sendEmail(
        makeEmailRequest({
          recipientEmail: 'friend@example.com',
          recipientName: 'Priya',
          wishbloomUrl: 'https://wishblooms.in/owner-bloom',
          senderName: 'Owner One',
        })
      )
      expect(quotaFailRes.status).toBe(503)
      expect(fetchMock).not.toHaveBeenCalled()

      // Redis burst limiter outage -> 503 fail closed
      jest.spyOn(rateLimiters.email, 'limit').mockRejectedValueOnce(new Error('Upstash down'))
      const limiterFailRes = await sendEmail(
        makeEmailRequest({
          recipientEmail: 'friend@example.com',
          recipientName: 'Priya',
          wishbloomUrl: 'https://wishblooms.in/owner-bloom',
          senderName: 'Owner One',
        })
      )
      expect(limiterFailRes.status).toBe(503)
      expect(fetchMock).not.toHaveBeenCalled()

      // Legitimate owner share within quota -> 200
      const ownerOkRes = await sendEmail(
        makeEmailRequest({
          recipientEmail: 'friend@example.com',
          recipientName: 'Priya',
          wishbloomUrl: 'https://wishblooms.in/owner-bloom',
          senderName: 'Owner One',
        })
      )
      expect(ownerOkRes.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('Task 3 — Preview Isolation & Operator Runbook Verification', () => {
    it('disables preview deployments for fix/wb-release-stage1a-r1 and updates runbooks for session user.id & telemetry caveats', () => {
      const root = process.cwd()

      const vercelJson = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8')) as {
        git?: { deploymentEnabled?: Record<string, boolean> }
      }
      expect(vercelJson.git?.deploymentEnabled?.['fix/wb-release-stage1a-r1']).toBe(false)
      expect(vercelJson.git?.deploymentEnabled?.['fix/wb-release-stage1a']).toBe(false)
      expect(vercelJson.git?.deploymentEnabled?.main).toBe(true)

      const ciYml = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8')
      expect(ciYml).toContain('fix/wb-release-stage1a-r1')

      const deployMd = fs.readFileSync(path.join(root, 'deploy.md'), 'utf8')
      expect(deployMd).toContain('session.user.id')
      expect(deployMd).toContain('providerAccountId')
      expect(deployMd).toContain('INP')
      expect(deployMd).toContain('CLS')
      expect(deployMd).toContain('/api/analytics/vitals')

      const readmeMd = fs.readFileSync(path.join(root, 'README.md'), 'utf8')
      expect(readmeMd).toContain('ADMIN_OWNER_KEYS')
      expect(readmeMd).toContain('session.user.id')
      expect(readmeMd).not.toContain('verify Google session emails on the server')
    })
  })
})
