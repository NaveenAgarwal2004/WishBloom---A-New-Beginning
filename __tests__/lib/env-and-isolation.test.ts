import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const baseSyntheticEnv: Record<string, string | undefined> = {
  MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_ci_unit',
  DB_NAME: 'wishbloom_ci_unit',
  CLOUDINARY_CLOUD_NAME: 'ci-test-cloud',
  CLOUDINARY_API_KEY: 'ci-test-key',
  CLOUDINARY_API_SECRET: 'ci-test-secret',
  BREVO_API_KEY: 'ci-test-brevo-key',
  BREVO_SENDER_EMAIL: 'noreply@ci-test.invalid',
  BREVO_SENDER_NAME: 'WishBloom CI',
  NEXTAUTH_SECRET: 'ci-only-unit-test-secret-minimum-32-characters-long',
  NEXTAUTH_URL: 'http://localhost:3000',
  NEXT_PUBLIC_BASE_URL: 'http://localhost:3000',
  ALLOWED_ORIGINS: 'http://localhost:3000',
  NODE_ENV: 'test',
}

Object.assign(process.env, baseSyntheticEnv, {
  GEMINI_API_KEY: '',
  UPSTASH_REDIS_REST_URL: '',
  UPSTASH_REDIS_REST_TOKEN: '',
  GOOGLE_CLIENT_ID: '',
  GOOGLE_CLIENT_SECRET: '',
})

const mockGeminiGenerateContent = jest.fn()
const mockGoogleAIConstructor = jest.fn(() => ({
  getGenerativeModel: () => ({ generateContent: mockGeminiGenerateContent }),
}))

jest.mock('@google/generative-ai', () => ({
  __esModule: true,
  GoogleGenerativeAI: mockGoogleAIConstructor,
}))

jest.mock('@/lib/logger', () => ({
  __esModule: true,
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { parseEnv } from '@/lib/env'
import { validateIsolatedTestEnvironment } from '@/lib/e2e-isolation'
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit'
import { POST as generateAiMessage } from '@/app/api/ai/generate/route'

describe('WB-001 CI Stabilization: Optional Env Validation & DB Isolation', () => {
  const originalGeminiKey = process.env.GEMINI_API_KEY

  beforeEach(() => {
    mockGeminiGenerateContent.mockClear()
    mockGoogleAIConstructor.mockClear()
  })

  afterEach(() => {
    process.env.GEMINI_API_KEY = originalGeminiKey
  })

  describe('Task 1 — Optional environment variables & disabled AI/Redis state', () => {
    it('accepts missing, empty, and whitespace optional integration variables as disabled (undefined)', () => {
      const missingParsed = parseEnv({ ...baseSyntheticEnv })
      expect(missingParsed.GEMINI_API_KEY).toBeUndefined()
      expect(missingParsed.UPSTASH_REDIS_REST_URL).toBeUndefined()
      expect(missingParsed.UPSTASH_REDIS_REST_TOKEN).toBeUndefined()
      expect(missingParsed.GOOGLE_CLIENT_ID).toBeUndefined()
      expect(missingParsed.GOOGLE_CLIENT_SECRET).toBeUndefined()

      const emptyParsed = parseEnv({
        ...baseSyntheticEnv,
        GEMINI_API_KEY: '',
        UPSTASH_REDIS_REST_URL: '',
        UPSTASH_REDIS_REST_TOKEN: '',
        GOOGLE_CLIENT_ID: '',
        GOOGLE_CLIENT_SECRET: '',
      })
      expect(emptyParsed.GEMINI_API_KEY).toBeUndefined()
      expect(emptyParsed.UPSTASH_REDIS_REST_URL).toBeUndefined()
      expect(emptyParsed.UPSTASH_REDIS_REST_TOKEN).toBeUndefined()
      expect(emptyParsed.GOOGLE_CLIENT_ID).toBeUndefined()
      expect(emptyParsed.GOOGLE_CLIENT_SECRET).toBeUndefined()

      const whitespaceParsed = parseEnv({
        ...baseSyntheticEnv,
        GEMINI_API_KEY: '   ',
        UPSTASH_REDIS_REST_URL: '   ',
        UPSTASH_REDIS_REST_TOKEN: '   ',
      })
      expect(whitespaceParsed.GEMINI_API_KEY).toBeUndefined()
      expect(whitespaceParsed.UPSTASH_REDIS_REST_URL).toBeUndefined()
      expect(whitespaceParsed.UPSTASH_REDIS_REST_TOKEN).toBeUndefined()
    })

    it('preserves configured optional credentials while strictly enforcing required production variables', () => {
      const configured = parseEnv({
        ...baseSyntheticEnv,
        GEMINI_API_KEY: 'configured-synthetic-gemini-value',
        UPSTASH_REDIS_REST_URL: 'https://example-redis.upstash.io',
        UPSTASH_REDIS_REST_TOKEN: 'example-token',
      })
      expect(configured.GEMINI_API_KEY).toBe('configured-synthetic-gemini-value')
      expect(configured.UPSTASH_REDIS_REST_URL).toBe('https://example-redis.upstash.io')
      expect(configured.UPSTASH_REDIS_REST_TOKEN).toBe('example-token')

      expect(() =>
        parseEnv({
          ...baseSyntheticEnv,
          MONGODB_URI: '',
        })
      ).toThrow(/Environment validation failed/)

      expect(() =>
        parseEnv({
          ...baseSyntheticEnv,
          NEXTAUTH_SECRET: 'too-short',
        })
      ).toThrow(/Environment validation failed/)

      expect(() =>
        parseEnv({
          ...baseSyntheticEnv,
          UPSTASH_REDIS_REST_URL: 'not-a-valid-url',
        })
      ).toThrow(/Environment validation failed/)
    })

    it('keeps Gemini AI calls inactive and returns mock fallback when GEMINI_API_KEY is missing, empty, or whitespace', async () => {
      for (const value of [undefined, '', '   ']) {
        if (value === undefined) {
          delete process.env.GEMINI_API_KEY
        } else {
          process.env.GEMINI_API_KEY = value
        }

        const req = new Request('http://localhost:3000/api/ai/generate', {
          method: 'POST',
          headers: {
            origin: 'http://localhost:3000',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            recipientName: 'Emma',
            relationship: 'Friend',
            vibe: 'Sentimental',
          }),
        })

        const res = await generateAiMessage(req)
        expect(res.status).toBe(200)
        const data = (await res.json()) as { success: boolean; isMock?: boolean; message: string }
        expect(data.success).toBe(true)
        expect(data.isMock).toBe(true)
        expect(typeof data.message).toBe('string')
        expect(mockGoogleAIConstructor).not.toHaveBeenCalled()
      }
    })

    it('keeps Redis disabled and uses in-memory limiter when UPSTASH_* are empty', async () => {
      const req = new Request('http://localhost:3000/api/test', {
        headers: { 'x-forwarded-for': '203.0.113.42' },
      })
      const result = await checkRateLimit(req, rateLimiters.public)
      expect(result.success).toBe(true)
      expect(result.limit).toBe(100)
    })
  })

  describe('Task 2 — Effective DB_NAME isolation alongside MONGODB_URI', () => {
    it('rejects a local MONGODB_URI when DB_NAME is omitted, production wishbloom, or mismatched', () => {
      // Safe local URI + unsafe production DB_NAME
      expect(() =>
        validateIsolatedTestEnvironment({
          env: {
            WISHBLOOM_E2E_ISOLATED: 'true',
            MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_e2e_test',
            DB_NAME: 'wishbloom',
          },
          cwd: os.tmpdir(),
        })
      ).toThrow(/DB_NAME/)

      // Safe local URI + omitted DB_NAME (which would otherwise default to 'wishbloom' in lib/env.ts)
      expect(() =>
        validateIsolatedTestEnvironment({
          env: {
            WISHBLOOM_E2E_ISOLATED: 'true',
            MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_e2e_test',
          },
          cwd: os.tmpdir(),
        })
      ).toThrow(/DB_NAME/)

      // Safe local URI + mismatched isolated DB_NAME
      expect(() =>
        validateIsolatedTestEnvironment({
          env: {
            WISHBLOOM_E2E_ISOLATED: 'true',
            MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_e2e_test',
            DB_NAME: 'wishbloom_test',
          },
          cwd: os.tmpdir(),
        })
      ).toThrow(/does not match/)

      // .env.local specifying DB_NAME=wishbloom must be rejected if not overridden in process.env
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dbname-guard-'))
      try {
        fs.writeFileSync(path.join(tempDir, '.env.local'), 'DB_NAME=wishbloom\n', 'utf8')
        expect(() =>
          validateIsolatedTestEnvironment({
            env: {
              WISHBLOOM_E2E_ISOLATED: 'true',
              MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_e2e_test',
            },
            cwd: tempDir,
          })
        ).toThrow(/DB_NAME/)
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }

      // Matching local MONGODB_URI and isolated DB_NAME succeeds cleanly
      expect(() =>
        validateIsolatedTestEnvironment({
          env: {
            WISHBLOOM_E2E_ISOLATED: 'true',
            MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_e2e_test',
            DB_NAME: 'wishbloom_e2e_test',
          },
          cwd: os.tmpdir(),
        })
      ).not.toThrow()
    })
  })

  describe('WB-011 — Zod v4 schema migration boundaries', () => {
    it('preserves custom validation errors and rejects oversized constrained arrays under Zod 4.6.7', async () => {
      const { DeleteAccountSchema } = await import('@/lib/user-deletion')
      const { GuestbookEntrySchema } = await import('@/schemas/guestbook.schema')
      const { CreateWishBloomSchema } = await import('@/schemas/wishbloom.schema')

      const badDelete = DeleteAccountSchema.safeParse({ confirmation: 'NOPE' })
      expect(badDelete.success).toBe(false)
      if (!badDelete.success) {
        expect(badDelete.error.issues[0]?.message).toBe(
          'Please type DELETE to confirm account deletion'
        )
      }

      const badGuestbook = GuestbookEntrySchema.safeParse({
        name: 'Avery',
        message: 'Happy birthday!',
        color: 'invalidColor',
        wishbloomId: 'wb_123',
      })
      expect(badGuestbook.success).toBe(false)
      if (!badGuestbook.success) {
        expect(badGuestbook.error.issues[0]?.message).toBe('Please select a valid color')
      }

      // GHSA-mrhx-c7xc-m3w5 & boundary check: 200 valid memories accepted, 201 rejected on memories max
      const buildValidWishBloomPayload = (memoryCount: number) => ({
        recipientName: 'Alex',
        introMessage: 'Happy birthday to you and many wonderful memories ahead!',
        createdBy: { name: 'Sam' },
        memories: Array.from({ length: memoryCount }, (_, i) => ({
          title: `Memory ${i + 1}`,
          description: 'A cherished moment together.',
          date: '2026-01-01',
          contributor: { name: 'Sam' },
        })),
        messages: [
          {
            type: 'letter' as const,
            date: '2026-01-01',
            content: 'Wishing you a joyful birthday filled with laughter and warmth!',
            contributor: { name: 'Sam' },
          },
        ],
        celebrationWishPhrases: ['Best year yet!'],
      })

      const atLimit = CreateWishBloomSchema.safeParse(buildValidWishBloomPayload(200))
      expect(atLimit.success).toBe(true)

      const overLimit = CreateWishBloomSchema.safeParse(buildValidWishBloomPayload(201))
      expect(overLimit.success).toBe(false)
      if (!overLimit.success) {
        expect(overLimit.error.issues).toHaveLength(1)
        expect(overLimit.error.issues[0]?.code).toBe('too_big')
        expect(overLimit.error.issues[0]?.path).toEqual(['memories'])
        expect((overLimit.error.issues[0] as { maximum?: number }).maximum).toBe(200)
      }

      // Zod jitless configuration must be active before schema initialization (strict CSP without unsafe-eval)
      const { z } = await import('@/lib/zod')
      expect(z.config().jitless).toBe(true)
    })
  })

  describe('WB-011 — MongoDB database-name consistency & NextAuth v4 adapter contract', () => {
    it('parses standard, SRV, multi-host replica-set, and percent-encoded URIs without leaking secrets', async () => {
      const { parseMongoConnectionString, resolveVerifiedMongoDbName } = await import(
        '@/lib/mongodb-config'
      )

      // Standard single-host URI
      expect(
        resolveVerifiedMongoDbName({
          uri: 'mongodb://127.0.0.1:27017/wishbloom_ci_unit',
          configuredDbName: 'wishbloom_ci_unit',
        })
      ).toEqual({
        dbName: 'wishbloom_ci_unit',
        uriDbName: 'wishbloom_ci_unit',
        missingUriPath: false,
        isSrv: false,
      })

      // SRV URI with matching path DB
      expect(
        resolveVerifiedMongoDbName({
          uri: 'mongodb+srv://cluster.example.invalid/wishbloom?retryWrites=true&w=majority',
          configuredDbName: 'wishbloom',
        })
      ).toEqual({
        dbName: 'wishbloom',
        uriDbName: 'wishbloom',
        missingUriPath: false,
        isSrv: true,
      })

      // Multi-host replica set with percent-encoded credentials and DB name
      const multiHostUri =
        'mongodb://user%40org:s%3Ae%2Fc%23r%3Fet@host1.example.invalid:27017,host2.example.invalid:27017,host3.example.invalid:27017/wishbloom%20prod?replicaSet=rs0&authSource=admin'
      const parsedMulti = parseMongoConnectionString(multiHostUri)
      expect(parsedMulti.hosts).toHaveLength(3)
      expect(
        resolveVerifiedMongoDbName({
          uri: multiHostUri,
          configuredDbName: 'wishbloom prod',
        })
      ).toEqual({
        dbName: 'wishbloom prod',
        uriDbName: 'wishbloom prod',
        missingUriPath: false,
        isSrv: false,
      })

      // Missing URI path must fail closed (never silently switch between "test" and DB_NAME)
      expect(() =>
        resolveVerifiedMongoDbName({
          uri: 'mongodb+srv://cluster.example.invalid/?retryWrites=true',
          configuredDbName: 'wishbloom',
        })
      ).toThrow(/missing an explicit database path/i)

      // Disagreeing URI path and DB_NAME must fail closed
      expect(() =>
        resolveVerifiedMongoDbName({
          uri: 'mongodb+srv://cluster.example.invalid/wishbloom_legacy',
          configuredDbName: 'wishbloom',
        })
      ).toThrow(/database name mismatch/i)

      // Malformed URIs must fail closed WITHOUT leaking credentials, hostnames, or raw URI
      const secretToken = 'SUPER_SECRET_PASSWORD_999'
      const malformedUris = [
        `https://user:${secretToken}@evil.example.invalid/wishbloom`,
        `mongodb://user:${secretToken}@/wishbloom`,
        `mongodb://user:unencoded@pass:${secretToken}@host.example.invalid/wishbloom`,
        '',
      ]
      for (const badUri of malformedUris) {
        let errMessage = ''
        try {
          resolveVerifiedMongoDbName({ uri: badUri, configuredDbName: 'wishbloom' })
        } catch (err) {
          errMessage = err instanceof Error ? err.message : String(err)
        }
        expect(errMessage.length).toBeGreaterThan(0)
        expect(errMessage).not.toContain(secretToken)
        expect(errMessage).not.toContain('evil.example.invalid')
        expect(errMessage).not.toContain('host.example.invalid')
        if (badUri) expect(errMessage).not.toContain(badUri)
      }
    })

    it('validates accounts unique compound index strictly and rejects unsafe specs', async () => {
      const {
        ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME,
        isValidAccountsProviderUniqueIndex,
      } = await import('@/lib/auth-mongodb-adapter')

      const valid = {
        name: ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME,
        unique: true,
        key: { provider: 1, providerAccountId: 1 },
      }
      expect(isValidAccountsProviderUniqueIndex(valid)).toBe(true)
      expect(
        isValidAccountsProviderUniqueIndex({ ...valid, collation: { locale: 'simple' } })
      ).toBe(true)

      expect(isValidAccountsProviderUniqueIndex({ ...valid, name: 'wrong_name' })).toBe(false)
      expect(isValidAccountsProviderUniqueIndex({ ...valid, unique: false })).toBe(false)
      expect(isValidAccountsProviderUniqueIndex({ ...valid, sparse: true })).toBe(false)
      expect(isValidAccountsProviderUniqueIndex({ ...valid, hidden: true })).toBe(false)
      expect(isValidAccountsProviderUniqueIndex({ ...valid, expireAfterSeconds: 60 })).toBe(false)
      expect(
        isValidAccountsProviderUniqueIndex({
          ...valid,
          partialFilterExpression: { provider: { $type: 'string' } },
        })
      ).toBe(false)
      expect(
        isValidAccountsProviderUniqueIndex({
          ...valid,
          key: { providerAccountId: 1, provider: 1 },
        })
      ).toBe(false)
      expect(
        isValidAccountsProviderUniqueIndex({
          ...valid,
          collation: { locale: 'en', strength: 2 },
        })
      ).toBe(false)
    })

    it('preserves full @auth/mongodb-adapter contract with atomic linkAccount, strict index/reference checks, and explicit DB selection', async () => {
      const { ObjectId } = await import('mongodb')
      const {
        ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME,
        BINARY_COLLATION,
        AccountBindingConflictError,
        AccountIndexUnavailableError,
        InvalidAccountReferenceError,
        OAUTH_USERS_COLLECTION,
        WISHBLOOM_AUTH_COLLECTIONS,
        WishBloomMongoDBAdapter,
      } = await import('@/lib/auth-mongodb-adapter')
      const { evaluatePreflightReadiness, sanitizeDbError } = await import(
        '@/scripts/preflight-auth-integrity'
      )

      const collections = new Map<string, Array<Record<string, unknown>>>()
      let selectedDbName: string | null = null
      const observedCollations: Array<{ op: string; collation?: unknown }> = []
      let accountIndexes: Array<Record<string, unknown>> = [
        {
          name: ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME,
          unique: true,
          key: { provider: 1, providerAccountId: 1 },
          collation: { locale: 'simple' },
        },
      ]
      let throwOnIndexRead = false

      const getRows = (name: string) => {
        if (!collections.has(name)) collections.set(name, [])
        return collections.get(name)!
      }
      const matches = (doc: Record<string, unknown>, query: Record<string, unknown>) =>
        Object.entries(query).every(([k, v]) => {
          const cur = doc[k]
          if (v instanceof ObjectId && cur instanceof ObjectId) return cur.equals(v)
          return cur === v
        })

      const fakeClient = {
        db(name: string) {
          selectedDbName = name
          return {
            collection(colName: string) {
              return {
                async indexes() {
                  if (throwOnIndexRead) throw new Error('index metadata failure')
                  return colName === 'accounts' ? accountIndexes : []
                },
                async insertOne(doc: Record<string, unknown>) {
                  if (colName === 'accounts') {
                    const hasValidUnique = accountIndexes.some(
                      (idx) =>
                        idx.name === ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME && idx.unique === true
                    )
                    if (
                      hasValidUnique &&
                      getRows(colName).some(
                        (r) =>
                          r.provider === doc.provider &&
                          r.providerAccountId === doc.providerAccountId
                      )
                    ) {
                      const err = new Error('E11000 duplicate key') as Error & { code?: number }
                      err.code = 11000
                      throw err
                    }
                  }
                  getRows(colName).push({ ...doc })
                  return { insertedId: doc._id }
                },
                find(query: Record<string, unknown>, opts?: { collation?: unknown }) {
                  if (colName === 'accounts') observedCollations.push({ op: 'find', collation: opts?.collation })
                  const found = getRows(colName).filter((d) => matches(d, query))
                  return {
                    limit(n: number) {
                      return {
                        async toArray() {
                          return found.slice(0, n)
                        },
                      }
                    },
                  }
                },
                async findOne(query: Record<string, unknown>) {
                  return getRows(colName).find((d) => matches(d, query)) ?? null
                },
                async findOneAndUpdate(
                  query: Record<string, unknown>,
                  update: { $set?: Record<string, unknown> },
                  opts?: { returnDocument?: 'before' | 'after' }
                ) {
                  const row = getRows(colName).find((d) => matches(d, query))
                  if (!row) return null
                  const before = { ...row }
                  if (update.$set) Object.assign(row, update.$set)
                  return opts?.returnDocument === 'after' ? { ...row } : before
                },
                async findOneAndDelete(query: Record<string, unknown>, opts?: { collation?: unknown }) {
                  if (colName === 'accounts') observedCollations.push({ op: 'findOneAndDelete', collation: opts?.collation })
                  const rows = getRows(colName)
                  const idx = rows.findIndex((d) => matches(d, query))
                  if (idx === -1) return null
                  return rows.splice(idx, 1)[0]
                },
                async deleteOne(query: Record<string, unknown>) {
                  const rows = getRows(colName)
                  const idx = rows.findIndex((d) => matches(d, query))
                  if (idx !== -1) rows.splice(idx, 1)
                  return { deletedCount: idx === -1 ? 0 : 1 }
                },
                async deleteMany(query: Record<string, unknown>) {
                  const rows = getRows(colName)
                  const remaining = rows.filter((d) => !matches(d, query))
                  const deleted = rows.length - remaining.length
                  collections.set(colName, remaining)
                  return { deletedCount: deleted }
                },
              }
            },
          }
        },
      }

      expect(() =>
        WishBloomMongoDBAdapter(Promise.resolve(fakeClient as never), { databaseName: '   ' })
      ).toThrow(/explicit databaseName/)

      const adapter = WishBloomMongoDBAdapter(Promise.resolve(fakeClient as never), {
        databaseName: 'wishbloom_ci_unit',
      })

      const createdUser = await adapter.createUser!({
        name: 'Grace',
        email: 'grace@example.com',
        emailVerified: new Date('2026-01-01T00:00:00.000Z'),
      })
      const otherUser = await adapter.createUser!({
        name: 'Ada',
        email: 'ada@example.com',
        emailVerified: new Date('2026-01-01T00:00:00.000Z'),
      })
      expect(selectedDbName).toBe('wishbloom_ci_unit')
      expect(createdUser.id).toMatch(/^[a-f0-9]{24}$/)
      expect(await adapter.getUser!('not-an-object-id')).toBeNull()
      expect((await adapter.getUser!(createdUser.id))?.email).toBe('grace@example.com')
      expect((await adapter.getUserByEmail!('grace@example.com'))?.id).toBe(createdUser.id)

      const updated = await adapter.updateUser!({ id: createdUser.id, name: 'Grace Hopper' })
      expect(updated.name).toBe('Grace Hopper')
      await expect(
        adapter.updateUser!({ id: new ObjectId().toHexString(), name: 'Missing' })
      ).rejects.toThrow(/User not found/)

      // Reject malformed and nonexistent foreign userIds (never fabricate ObjectIds)
      await expect(
        adapter.linkAccount!({
          userId: 'not-a-valid-oid',
          type: 'oauth',
          provider: 'google',
          providerAccountId: 'bad-ref-1',
        })
      ).rejects.toBeInstanceOf(InvalidAccountReferenceError)
      await expect(
        adapter.linkAccount!({
          userId: new ObjectId().toHexString(),
          type: 'oauth',
          provider: 'google',
          providerAccountId: 'missing-user-1',
        })
      ).rejects.toBeInstanceOf(InvalidAccountReferenceError)
      await expect(
        adapter.createSession!({
          sessionToken: 'bad-sess',
          userId: 'not-a-valid-oid',
          expires: new Date('2027-01-01T00:00:00.000Z'),
        })
      ).rejects.toBeInstanceOf(InvalidAccountReferenceError)
      await expect(
        adapter.createSession!({
          sessionToken: 'orphan-sess',
          userId: new ObjectId().toHexString(),
          expires: new Date('2027-01-01T00:00:00.000Z'),
        })
      ).rejects.toBeInstanceOf(InvalidAccountReferenceError)

      // Link succeeds; idempotent same-owner retry succeeds without mutating binding
      const linked = await adapter.linkAccount!({
        userId: createdUser.id,
        type: 'oauth',
        provider: 'google',
        providerAccountId: 'google-sub-123',
      })
      expect((linked as { userId: string }).userId).toBe(createdUser.id)
      const idempotentRetry = await adapter.linkAccount!({
        userId: createdUser.id,
        type: 'oauth',
        provider: 'google',
        providerAccountId: 'google-sub-123',
      })
      expect((idempotentRetry as { userId: string }).userId).toBe(createdUser.id)
      expect(getRows('accounts')).toHaveLength(1)

      // Conflicting owner rejected without modifying original binding
      await expect(
        adapter.linkAccount!({
          userId: otherUser.id,
          type: 'oauth',
          provider: 'google',
          providerAccountId: 'google-sub-123',
        })
      ).rejects.toBeInstanceOf(AccountBindingConflictError)
      expect(
        (
          await adapter.getUserByAccount!({
            provider: 'google',
            providerAccountId: 'google-sub-123',
          })
        )?.id
      ).toBe(createdUser.id)

      // Missing/incompatible index and index-read errors fail closed
      const savedIndexes = accountIndexes
      accountIndexes = []
      await expect(
        adapter.getUserByAccount!({ provider: 'google', providerAccountId: 'google-sub-123' })
      ).rejects.toBeInstanceOf(AccountIndexUnavailableError)
      await expect(
        adapter.linkAccount!({
          userId: createdUser.id,
          type: 'oauth',
          provider: 'google',
          providerAccountId: 'google-sub-new',
        })
      ).rejects.toBeInstanceOf(AccountIndexUnavailableError)
      accountIndexes = savedIndexes
      throwOnIndexRead = true
      await expect(
        adapter.getUserByAccount!({ provider: 'google', providerAccountId: 'google-sub-123' })
      ).rejects.toBeInstanceOf(AccountIndexUnavailableError)
      throwOnIndexRead = false

      // Ambiguous legacy duplicate binding fails closed
      getRows('accounts').push({
        _id: new ObjectId(),
        userId: new ObjectId(otherUser.id),
        type: 'oauth',
        provider: 'google',
        providerAccountId: 'google-sub-123',
      })
      await expect(
        adapter.getUserByAccount!({ provider: 'google', providerAccountId: 'google-sub-123' })
      ).rejects.toBeInstanceOf(AccountBindingConflictError)
      await expect(
        adapter.linkAccount!({
          userId: createdUser.id,
          type: 'oauth',
          provider: 'google',
          providerAccountId: 'google-sub-123',
        })
      ).rejects.toBeInstanceOf(AccountBindingConflictError)
      getRows('accounts').pop()

      const session = await adapter.createSession!({
        sessionToken: 'tok-123',
        userId: createdUser.id,
        expires: new Date('2027-01-01T00:00:00.000Z'),
      })
      expect(session.userId).toBe(createdUser.id)
      expect((await adapter.getSessionAndUser!('tok-123'))?.user.id).toBe(createdUser.id)

      const updatedSession = await adapter.updateSession!({
        sessionToken: 'tok-123',
        expires: new Date('2027-02-01T00:00:00.000Z'),
      })
      expect(updatedSession?.expires.toISOString()).toBe('2027-02-01T00:00:00.000Z')
      expect((await adapter.deleteSession!('tok-123'))?.sessionToken).toBe('tok-123')
      expect(await adapter.getSessionAndUser!('tok-123')).toBeNull()

      await adapter.createVerificationToken!({
        identifier: 'grace@example.com',
        token: 'verify-xyz',
        expires: new Date('2027-01-01T00:00:00.000Z'),
      })
      expect(
        (await adapter.useVerificationToken!({ identifier: 'grace@example.com', token: 'verify-xyz' }))?.token
      ).toBe('verify-xyz')
      expect(
        await adapter.useVerificationToken!({ identifier: 'grace@example.com', token: 'verify-xyz' })
      ).toBeNull()

      expect(
        (await adapter.unlinkAccount!({ provider: 'google', providerAccountId: 'google-sub-123' }))?.providerAccountId
      ).toBe('google-sub-123')

      // Every accounts find / conflict-reconciliation / unlink call must specify binary collation
      expect(observedCollations.length).toBeGreaterThanOrEqual(4)
      for (const entry of observedCollations) {
        expect(entry.collation).toEqual(BINARY_COLLATION)
      }

      // Stored 24-hex string foreign userId in accounts fails closed (strict parity with preflight)
      getRows('accounts').push({
        _id: new ObjectId(),
        userId: createdUser.id, // string instead of BSON ObjectId
        type: 'oauth',
        provider: 'google',
        providerAccountId: 'legacy-str-oid-sub',
      })
      await expect(
        adapter.getUserByAccount!({ provider: 'google', providerAccountId: 'legacy-str-oid-sub' })
      ).rejects.toBeInstanceOf(InvalidAccountReferenceError)
      await expect(
        adapter.linkAccount!({
          userId: createdUser.id,
          type: 'oauth',
          provider: 'google',
          providerAccountId: 'legacy-str-oid-sub',
        })
      ).rejects.toBeInstanceOf(InvalidAccountReferenceError)
      getRows('accounts').pop()

      // Preflight readiness: unresolved DB selection, string-hex userId, missing oauth_users index,
      // cross-collection ObjectId collision, and legacy test DB block rollout.
      // Cross-collection email overlap between isolated `users` and `oauth_users` is allowed.
      expect(WISHBLOOM_AUTH_COLLECTIONS.Users).toBe(OAUTH_USERS_COLLECTION)
      expect(OAUTH_USERS_COLLECTION).toBe('oauth_users')

      const cleanAudit = {
        databaseLabel: 'DB_NAME' as const,
        inspectionError: null,
        usersCount: 1,
        oauthUsersCount: 1,
        accountsCount: 1,
        sessionsCount: 0,
        duplicateAccountGroups: 0,
        excessDuplicateAccountDocs: 0,
        stringHexAccountUserIds: 0,
        malformedAccountUserIds: 0,
        orphanAccountDocs: 0,
        missingProviderOrAccountIdDocs: 0,
        duplicateUserEmailGroups: 0,
        duplicateOauthUserEmailGroups: 0,
        crossCollectionEmailOverlapGroups: 5,
        crossCollectionObjectIdCollisions: 0,
        accountsCollectionCollationBinary: true,
        accountsUniqueIndexPresent: true,
        accountsUniqueIndexValid: true,
        usersEmailUniqueIndexValid: true,
        oauthUsersEmailUniqueIndexValid: true,
        wishbloomIdempotencyIndexValid: true,
        wishbloomUniqueUrlIndexValid: true,
        draftCreationIdIndexValid: true,
        authSessionTtlIndexValid: true,
        emailQuotaTtlIndexValid: true,
      }
      expect(
        evaluatePreflightReadiness({
          databaseSelectionResolved: false,
          configuredDbNameIsTest: false,
          audits: [cleanAudit],
        }).readyForDeployment
      ).toBe(false)
      expect(
        evaluatePreflightReadiness({
          databaseSelectionResolved: true,
          configuredDbNameIsTest: false,
          audits: [{ ...cleanAudit, stringHexAccountUserIds: 1 }],
        }).safeToProvisionAccountsUniqueIndex
      ).toBe(false)
      expect(
        evaluatePreflightReadiness({
          databaseSelectionResolved: true,
          configuredDbNameIsTest: false,
          audits: [{ ...cleanAudit, crossCollectionObjectIdCollisions: 1 }],
        }).safeToProvisionAccountsUniqueIndex
      ).toBe(false)
      expect(
        evaluatePreflightReadiness({
          databaseSelectionResolved: true,
          configuredDbNameIsTest: false,
          audits: [{ ...cleanAudit, oauthUsersEmailUniqueIndexValid: false }],
        }).readyForDeployment
      ).toBe(false)
      // Unresolved legacy test DB blocks rollout; verified retained legacy test DB stays visible & unblocked
      expect(
        evaluatePreflightReadiness({
          databaseSelectionResolved: true,
          configuredDbNameIsTest: false,
          audits: [
            cleanAudit,
            { ...cleanAudit, databaseLabel: 'DRIVER_DEFAULT_TEST', usersCount: 1, oauthUsersCount: 0, accountsCount: 1 },
          ],
          legacyReconciliation: {
            legacyUsersTotal: 1,
            legacyUsersMatchedInTarget: 0,
            legacyUsersUnresolved: 1,
            legacyAccountsTotal: 1,
            legacyAccountsMatchedInTarget: 0,
            legacyAccountsUnresolved: 1,
            unexpectedTargetOauthUsers: 0,
            unexpectedTargetAccounts: 0,
            allLegacyRecordsVerifiedInTarget: false,
          },
        })
      ).toMatchObject({
        legacyTestDbHasAuthRecords: true,
        legacyRetainedRecordsVerified: false,
        legacyUnresolvedRecordsPresent: true,
        legacyTestDbRetainedForRollback: false,
        readyForDeployment: false,
      })
      expect(
        evaluatePreflightReadiness({
          databaseSelectionResolved: true,
          configuredDbNameIsTest: false,
          audits: [
            cleanAudit,
            { ...cleanAudit, databaseLabel: 'DRIVER_DEFAULT_TEST', usersCount: 1, oauthUsersCount: 0, accountsCount: 1 },
          ],
          legacyReconciliation: {
            legacyUsersTotal: 1,
            legacyUsersMatchedInTarget: 1,
            legacyUsersUnresolved: 0,
            legacyAccountsTotal: 1,
            legacyAccountsMatchedInTarget: 1,
            legacyAccountsUnresolved: 0,
            unexpectedTargetOauthUsers: 0,
            unexpectedTargetAccounts: 0,
            allLegacyRecordsVerifiedInTarget: true,
          },
        })
      ).toMatchObject({
        legacyTestDbHasAuthRecords: true,
        legacyRetainedRecordsVerified: true,
        legacyUnresolvedRecordsPresent: false,
        legacyTestDbRetainedForRollback: true,
        readyForDeployment: true,
      })
      expect(
        evaluatePreflightReadiness({
          databaseSelectionResolved: true,
          configuredDbNameIsTest: false,
          audits: [cleanAudit],
        }).readyForDeployment
      ).toBe(true)

      // Preflight error sanitizer never leaks raw error message / credentials
      const sanitized = sanitizeDbError(
        Object.assign(new Error('mongodb+srv://user:SECRET@cluster.invalid/db failed'), {
          code: 13,
          codeName: 'Unauthorized',
        })
      )
      expect(sanitized).toEqual({ code: 13, category: 'insufficient_permissions' })
      expect(JSON.stringify(sanitized)).not.toContain('SECRET')
      expect(JSON.stringify(sanitized)).not.toContain('cluster.invalid')

      await adapter.deleteUser!(createdUser.id)
      expect(await adapter.getUser!(createdUser.id)).toBeNull()
    })
  })
})
