import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ---------------------------------------------------------------------------
// Minimal deterministic React + Browser Storage test harness (Node test env)
// ---------------------------------------------------------------------------

interface HookCell {
  value: unknown
}

interface EffectRecord {
  deps: readonly unknown[] | undefined
  cleanup?: (() => void) | void
}

const hookCells: HookCell[] = []
const effectRecords = new Map<number, EffectRecord>()
const pendingEffects: Array<{ index: number; create: () => void | (() => void) }> = []
let hookCursor = 0
let currentRenderFn: (() => unknown) | null = null

function resetReactHarness() {
  for (const rec of effectRecords.values()) {
    if (typeof rec.cleanup === 'function') {
      rec.cleanup()
    }
  }
  hookCells.length = 0
  effectRecords.clear()
  pendingEffects.length = 0
  hookCursor = 0
  currentRenderFn = null
}

function flushEffects() {
  const queue = pendingEffects.splice(0, pendingEffects.length)
  for (const item of queue) {
    const prev = effectRecords.get(item.index)
    if (prev && typeof prev.cleanup === 'function') {
      prev.cleanup()
    }
    const cleanup = item.create()
    const current = effectRecords.get(item.index)
    if (current) {
      current.cleanup = cleanup
    }
  }
}

function rerenderCurrentHarness<T>(fn?: () => T): T | undefined {
  const target = fn ?? (currentRenderFn as (() => T) | null)
  if (!target) return undefined
  currentRenderFn = target
  hookCursor = 0
  const result = target()
  flushEffects()
  return result
}

let mockSessionState: {
  data: {
    user?: {
      id?: string
      email?: string | null
      name?: string | null
      provider?: 'google' | 'credentials' | string
      role?: string
    }
    sessionTag?: string
  } | null
  status: 'loading' | 'authenticated' | 'unauthenticated'
} = {
  data: null,
  status: 'unauthenticated',
}

const mockToastFn = jest.fn()
const mockSignOutFn = jest.fn(async (...args: unknown[]) => ({ url: '/', args }))
const mockGetCsrfTokenFn = jest.fn(async () => 'csrf_test_token_r2')

jest.mock('react', () => {
  const actual = jest.requireActual('react') as typeof import('react')
  return {
    __esModule: true,
    ...actual,
    default: actual,
    useSyncExternalStore: <T>(_sub: unknown, getSnapshot: () => T) => getSnapshot(),
    useState: <S>(initial: S | (() => S)) => {
      const idx = hookCursor++
      if (idx >= hookCells.length) {
        const val = typeof initial === 'function' ? (initial as () => S)() : initial
        hookCells.push({ value: val })
      }
      const setState = (next: S | ((prev: S) => S)) => {
        const prev = hookCells[idx].value as S
        const resolved = typeof next === 'function' ? (next as (p: S) => S)(prev) : next
        hookCells[idx].value = resolved
      }
      return [hookCells[idx].value as S, setState] as const
    },
    useRef: <T>(initial: T) => {
      const idx = hookCursor++
      if (idx >= hookCells.length) {
        hookCells.push({ value: { current: initial } })
      }
      return hookCells[idx].value as { current: T }
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = hookCursor++
      const prev = effectRecords.get(idx)
      const depsChanged =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]))

      if (depsChanged) {
        effectRecords.set(idx, { deps, cleanup: prev?.cleanup })
        pendingEffects.push({ index: idx, create })
      }
    },
  }
})

jest.mock('next-auth/react', () => ({
  __esModule: true,
  useSession: () => mockSessionState,
  signIn: jest.fn(),
  signOut: (...args: unknown[]) => mockSignOutFn(...args),
  getCsrfToken: () => mockGetCsrfTokenFn(),
  SessionProvider: ({ children }: { children: unknown }) => children,
}))

jest.mock('next/navigation', () => ({
  __esModule: true,
  usePathname: () => '/create',
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children: unknown }) => children,
}))

jest.mock('next/image', () => ({
  __esModule: true,
  default: () => null,
}))

jest.mock('@/hooks/use-toast', () => ({
  __esModule: true,
  useToast: () => ({ toast: mockToastFn }),
}))

// Bypass zustand/react's own useSyncExternalStore caching during custom hook harness tests
jest.mock('zustand/shallow', () => ({
  __esModule: true,
  useShallow: <T>(selector: T) => selector,
}))

jest.mock('@/store/useWishBloomStore', () => {
  // Re-evaluate store with real zustand create() while ensuring hooks use simple selector call
  const actual = jest.requireActual('@/store/useWishBloomStore') as typeof import('@/store/useWishBloomStore')
  const realStore = actual.default
  const wrapped = (<U>(selector?: (s: ReturnType<typeof realStore.getState>) => U) => {
    const state = realStore.getState()
    return selector ? selector(state) : state
  }) as typeof realStore
  Object.assign(wrapped, realStore)
  return {
    __esModule: true,
    default: wrapped,
  }
})

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key)
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value))
    },
  }
}

import useWishBloomStore from '@/store/useWishBloomStore'
import { useAutoSave } from '@/hooks/useAutoSave'
import Navigation from '@/components/Navigation'
import {
  LEGACY_DRAFT_KEY,
  LEGACY_STORAGE_KEY,
  LOCAL_DRAFT_RECOVERY_NOTICE,
  getScopedDraftKey,
  getScopedStorageKey,
  hashAccountScope,
  resetStorageScopeCoordinatorForTesting,
  resolveSessionStorageScope,
  syncClientDraftScope,
} from '@/lib/local-draft-storage'
import { validateIsolatedTestEnvironment } from '@/lib/e2e-isolation'
import { SENSITIVE_CACHE_NAMES } from '@/lib/cache-cleanup'

describe('WB-001-R2: Browser-Local Draft Privacy & CI Safeguards', () => {
  let memoryStorage: Storage
  let deletedCacheNames: string[]

  beforeEach(() => {
    jest.useFakeTimers()
    resetReactHarness()
    resetStorageScopeCoordinatorForTesting('loading')
    useWishBloomStore.getState().resetStore()
    mockToastFn.mockClear()
    mockSignOutFn.mockClear()
    mockGetCsrfTokenFn.mockClear()
    mockSessionState = { data: null, status: 'unauthenticated' }

    memoryStorage = createMemoryStorage()
    deletedCacheNames = []

    const mockCacheStorage = {
      keys: jest.fn(async () => [...SENSITIVE_CACHE_NAMES, 'google-fonts-cache']),
      delete: jest.fn(async (name: string) => {
        deletedCacheNames.push(name)
        return true
      }),
    }

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        localStorage: memoryStorage,
        caches: mockCacheStorage,
      },
    })

    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: (cb: FrameRequestCallback) => {
        cb(0)
        return 1
      },
    })
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      configurable: true,
      writable: true,
      value: () => {},
    })

    globalThis.fetch = jest.fn(async () =>
      new Response(JSON.stringify({ success: true, draft: { id: 'draft-1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    ) as unknown as typeof fetch
  })

  afterEach(() => {
    resetReactHarness()
    jest.useRealTimers()
  })

  describe('Task A — Account-scoped local draft isolation', () => {
    it('fails closed for loading, ambiguous, and email-only sessions without fallback to anonymous', () => {
      expect(resolveSessionStorageScope(null, 'loading')).toBe('loading')
      expect(
        resolveSessionStorageScope(
          { user: { email: 'user@example.com', name: 'No ID or Provider' } },
          'authenticated'
        )
      ).toBe('ambiguous')
      expect(
        resolveSessionStorageScope(
          { user: { id: '507f1f77bcf86cd799439011', email: 'user@example.com' } },
          'authenticated'
        )
      ).toBe('ambiguous')
      expect(
        resolveSessionStorageScope(
          { user: { id: '', email: 'user@example.com', provider: 'google' } },
          'authenticated'
        )
      ).toBe('ambiguous')
      expect(resolveSessionStorageScope(null, 'authenticated')).toBe('ambiguous')
      expect(resolveSessionStorageScope(null, 'unauthenticated')).toBe('anonymous')

      expect(getScopedStorageKey('loading')).toBeNull()
      expect(getScopedDraftKey('loading')).toBeNull()
      expect(getScopedStorageKey('ambiguous')).toBeNull()
      expect(getScopedDraftKey('ambiguous')).toBeNull()
    })

    it('derives non-PII opaque keys and separates different providers even with identical email and accountId', () => {
      const googleScope = hashAccountScope('google', 'shared-123')
      const credScope = hashAccountScope('credentials', 'shared-123')

      expect(googleScope).toMatch(/^acct_[a-f0-9]{32}$/)
      expect(credScope).toMatch(/^acct_[a-f0-9]{32}$/)
      expect(googleScope).not.toBe(credScope)

      const storageKey = getScopedStorageKey(googleScope)!
      const draftKey = getScopedDraftKey(googleScope)!
      expect(storageKey).not.toContain('shared-123')
      expect(storageKey).not.toContain('google')
      expect(draftKey).not.toContain('shared-123')
      expect(draftKey).not.toContain('@')
    })

    it('isolates Account A and Account B on a shared browser without wiping Account A storage or leaking memory', async () => {
      // 1. Account A logs in and builds a draft
      mockSessionState = {
        status: 'authenticated',
        data: {
          user: {
            id: 'account-a-oid',
            email: 'alice@example.com',
            name: 'Alice',
            provider: 'google',
          },
        },
      }
      await syncClientDraftScope({
        nextScope: resolveSessionStorageScope(mockSessionState.data, 'authenticated'),
        resetInMemoryStore: () => useWishBloomStore.getState().resetStore(),
        rehydrateStore: () => useWishBloomStore.persist.rehydrate(),
      })

      useWishBloomStore.getState().setRecipientName('Secret For Bob')
      useWishBloomStore.getState().setIntroMessage('Private letter that Account B must never see.')
      useWishBloomStore.getState().setCreatedBy({
        id: 'account-a-oid',
        name: 'Alice',
        email: 'alice@example.com',
      })
      useWishBloomStore.getState().addMemory({
        id: 'mem-a1',
        title: 'Private Trip',
        description: 'Only for Alice & Bob',
        date: '2026-01-01',
        type: 'standard',
        contributor: {
          id: 'c1',
          name: 'Alice',
          email: 'alice-private@example.com',
          contributionCount: 1,
        },
        tags: ['nostalgic'],
        rotation: 0,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      })

      const hookA = rerenderCurrentHarness(() => useAutoSave())!
      await jest.advanceTimersByTimeAsync(2100)
      expect(hookA.recoveryNotice).toBe(LOCAL_DRAFT_RECOVERY_NOTICE)

      const scopeA = hashAccountScope('google', 'account-a-oid')
      const scopeAStorageKey = getScopedStorageKey(scopeA)!
      const scopeADraftKey = getScopedDraftKey(scopeA)!

      const rawStoreA = memoryStorage.getItem(scopeAStorageKey)
      const rawDraftA = memoryStorage.getItem(scopeADraftKey)
      expect(rawStoreA).toBeTruthy()
      expect(rawDraftA).toBeTruthy()

      // Verify zero PII emails or raw DB user IDs stored in browser localStorage keys or values
      expect(rawStoreA).not.toContain('alice@example.com')
      expect(rawStoreA).not.toContain('alice-private@example.com')
      expect(rawStoreA).not.toContain('account-a-oid')
      expect(rawDraftA).not.toContain('alice@example.com')
      expect(rawDraftA).not.toContain('alice-private@example.com')
      expect(rawDraftA).not.toContain('account-a-oid')
      expect(memoryStorage.getItem(LEGACY_STORAGE_KEY)).toBeNull()
      expect(memoryStorage.getItem(LEGACY_DRAFT_KEY)).toBeNull()

      // 2. Shared browser switches session to Account B (same email, different provider)
      mockSessionState = {
        status: 'authenticated',
        data: {
          user: {
            id: 'account-b-oid',
            email: 'alice@example.com',
            name: 'Alice Credentials',
            provider: 'credentials',
          },
        },
      }
      const flushHook = async () => {
        rerenderCurrentHarness(() => useAutoSave())
        await jest.advanceTimersByTimeAsync(0)
        for (let i = 0; i < 5; i += 1) {
          await Promise.resolve()
        }
        return rerenderCurrentHarness(() => useAutoSave())!
      }

      const hookBAfterSync = await flushHook()

      expect(useWishBloomStore.getState().recipientName).toBe('')
      expect(useWishBloomStore.getState().memories).toHaveLength(0)
      expect(useWishBloomStore.getState().createdBy.email).toBe('')
      expect(hookBAfterSync.hasDraft).toBe(false)

      // Calling restoreDraft under Account B does nothing and does NOT touch Account A
      hookBAfterSync.restoreDraft()
      expect(useWishBloomStore.getState().recipientName).toBe('')

      // Account A's persisted partition was NOT clobbered by reset during switch
      expect(memoryStorage.getItem(scopeAStorageKey)).toBe(rawStoreA)
      expect(memoryStorage.getItem(scopeADraftKey)).toBe(rawDraftA)

      // 3. Reload back as Account A -> restores strictly Account A's own local store & draft
      mockSessionState = {
        status: 'loading',
        data: null,
      }
      rerenderCurrentHarness(() => useAutoSave())
      await Promise.resolve()

      mockSessionState = {
        status: 'authenticated',
        data: {
          user: {
            id: 'account-a-oid',
            email: 'alice@example.com',
            name: 'Alice',
            provider: 'google',
          },
        },
      }
      const hookAReloaded = await flushHook()

      expect(useWishBloomStore.getState().recipientName).toBe('Secret For Bob')
      expect(useWishBloomStore.getState().memories).toHaveLength(1)
      expect(useWishBloomStore.getState().sessionPublishInitiated).toBe(false)
      expect(hookAReloaded.hasDraft).toBe(true)

      hookAReloaded.restoreDraft()
      expect(useWishBloomStore.getState().memories).toHaveLength(1)
    })

    it('supports anonymous creation & reload while never promoting anonymous or legacy unscoped drafts into authenticated accounts', async () => {
      // Seed legacy unscoped drafts created before WB-001-R2
      memoryStorage.setItem(
        LEGACY_STORAGE_KEY,
        JSON.stringify({ state: { recipientName: 'Legacy Shared Secret' }, version: 0 })
      )
      memoryStorage.setItem(
        LEGACY_DRAFT_KEY,
        JSON.stringify({
          timestamp: new Date().toISOString(),
          data: { recipientName: 'Legacy Shared Draft', memories: [], messages: [] },
        })
      )

      const flushHook = async () => {
        rerenderCurrentHarness(() => useAutoSave())
        await jest.advanceTimersByTimeAsync(0)
        for (let i = 0; i < 5; i += 1) {
          await Promise.resolve()
        }
        return rerenderCurrentHarness(() => useAutoSave())!
      }

      // 1. Anonymous session starts cleanly without inheriting legacy unscoped drafts
      mockSessionState = { status: 'unauthenticated', data: null }
      const anonHook = await flushHook()

      expect(useWishBloomStore.getState().recipientName).toBe('')
      expect(anonHook.hasLegacyUnscopedDraft).toBe(true)
      expect(anonHook.hasDraft).toBe(false)

      // Anonymous user creates a birthday draft
      useWishBloomStore.getState().setRecipientName('Anon Birthday')
      useWishBloomStore.getState().setCreatedBy({
        name: 'Anon Friend',
        email: 'anon-typed@example.com',
      })
      rerenderCurrentHarness(() => useAutoSave())
      await jest.advanceTimersByTimeAsync(2100)

      const anonDraftRaw = memoryStorage.getItem(getScopedDraftKey('anonymous')!)
      expect(anonDraftRaw).toBeTruthy()
      expect(anonDraftRaw).toContain('Anon Birthday')
      expect(anonDraftRaw).not.toContain('anon-typed@example.com')

      // Anonymous reload restores scoped anonymous work
      resetReactHarness()
      resetStorageScopeCoordinatorForTesting('loading')
      useWishBloomStore.getState().resetStore()
      mockSessionState = { status: 'loading', data: null }
      rerenderCurrentHarness(() => useAutoSave())
      await Promise.resolve()
      mockSessionState = { status: 'unauthenticated', data: null }
      const anonReloaded = await flushHook()

      expect(useWishBloomStore.getState().recipientName).toBe('Anon Birthday')
      expect(anonReloaded.hasDraft).toBe(true)

      // 2. Subsequent authenticated user signing in on the same shared browser must NOT inherit anonymous or legacy drafts
      mockSessionState = {
        status: 'authenticated',
        data: {
          user: {
            id: 'fresh-user-99',
            email: 'bob@example.com',
            name: 'Bob',
            provider: 'credentials',
          },
        },
      }
      const bobHook = await flushHook()

      expect(useWishBloomStore.getState().recipientName).toBe('')
      expect(bobHook.hasDraft).toBe(false)
      expect(bobHook.hasLegacyUnscopedDraft).toBe(true)
    })

    it('resets in-memory state and refuses reads/writes when an authenticated session expires or becomes ambiguous', async () => {
      mockSessionState = {
        status: 'authenticated',
        data: {
          user: { id: 'user-1', email: 'u1@example.com', name: 'U1', provider: 'google' },
        },
      }
      rerenderCurrentHarness(() => useAutoSave())
      await Promise.resolve()

      useWishBloomStore.getState().setRecipientName('Active Auth Draft')
      rerenderCurrentHarness(() => useAutoSave())
      await jest.advanceTimersByTimeAsync(2100)

      // Transition to ambiguous session (e.g., stale cookie missing provider)
      mockSessionState = {
        status: 'authenticated',
        data: {
          user: { id: 'user-1', email: 'u1@example.com', name: 'U1' },
        },
      }
      const ambiguousHook = rerenderCurrentHarness(() => useAutoSave())!
      await Promise.resolve()
      await Promise.resolve()

      expect(ambiguousHook.storageScope).toBe('ambiguous')
      expect(useWishBloomStore.getState().recipientName).toBe('')

      // Even if UI sets text under ambiguous session, auto-save refuses to persist anywhere
      useWishBloomStore.getState().setRecipientName('Should Not Persist Anywhere')
      rerenderCurrentHarness(() => useAutoSave())
      await jest.advanceTimersByTimeAsync(2100)

      expect(memoryStorage.getItem(getScopedDraftKey('anonymous')!)).toBeNull()
      expect(memoryStorage.getItem(getScopedStorageKey('anonymous')!)).toBeNull()
    })

    it('wipes in-memory store, ALL local draft keys, and sensitive CacheStorage on Navigation sign-out', async () => {
      const scopeA = hashAccountScope('google', 'user-a')
      const scopeB = hashAccountScope('credentials', 'user-b')

      memoryStorage.setItem(LEGACY_STORAGE_KEY, '{"stale":1}')
      memoryStorage.setItem(LEGACY_DRAFT_KEY, '{"stale":2}')
      memoryStorage.setItem(getScopedStorageKey('anonymous')!, '{"anon":1}')
      memoryStorage.setItem(getScopedDraftKey('anonymous')!, '{"anon":2}')
      memoryStorage.setItem(getScopedStorageKey(scopeA)!, '{"a":1}')
      memoryStorage.setItem(getScopedDraftKey(scopeA)!, '{"a":2}')
      memoryStorage.setItem(getScopedStorageKey(scopeB)!, '{"b":1}')
      memoryStorage.setItem('unrelated-preference', 'keep-me')

      mockSessionState = {
        status: 'authenticated',
        data: {
          user: { id: 'user-a', email: 'a@example.com', name: 'Alice', provider: 'google' },
          sessionTag: '0123456789abcdef',
        },
      }

      useWishBloomStore.getState().setRecipientName('Unsaved Sensitive Name')

      const findSignOutClick = (node: unknown): (() => Promise<void>) | null => {
        if (!node || typeof node !== 'object') return null
        if (Array.isArray(node)) {
          for (const item of node) {
            const found = findSignOutClick(item)
            if (found) return found
          }
          return null
        }
        const el = node as { props?: { 'data-testid'?: string; onClick?: () => Promise<void>; children?: unknown } }
        if (el.props?.['data-testid'] === 'nav-signout-btn' && typeof el.props.onClick === 'function') {
          return el.props.onClick
        }
        return el.props?.children ? findSignOutClick(el.props.children) : null
      }

      const origFetch = global.fetch
      const signoutFetchMock = jest.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({ url: 'http://localhost:3000/', success: true, revoked: true }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          )
      )
      global.fetch = signoutFetchMock

      try {
        const tree = Navigation()
        const handleSignOut = findSignOutClick(tree)
        expect(handleSignOut).toBeTruthy()
        await handleSignOut!()

        expect(mockGetCsrfTokenFn).toHaveBeenCalledTimes(1)
        expect(signoutFetchMock).toHaveBeenCalledWith(
          '/api/auth/signout',
          expect.objectContaining({
            method: 'POST',
            credentials: 'include',
            cache: 'no-store',
          })
        )
        const calledInit = signoutFetchMock.mock.calls[0]?.[1]
        expect(String(calledInit?.body)).toContain('csrfToken=csrf_test_token_r2')
        expect(String(calledInit?.body)).toContain('json=true')
      } finally {
        global.fetch = origFetch
      }

      expect(useWishBloomStore.getState().recipientName).toBe('')
      expect(memoryStorage.getItem(LEGACY_STORAGE_KEY)).toBeNull()
      expect(memoryStorage.getItem(LEGACY_DRAFT_KEY)).toBeNull()
      expect(memoryStorage.getItem(getScopedStorageKey('anonymous')!)).toBeNull()
      expect(memoryStorage.getItem(getScopedDraftKey('anonymous')!)).toBeNull()
      expect(memoryStorage.getItem(getScopedStorageKey(scopeA)!)).toBeNull()
      expect(memoryStorage.getItem(getScopedDraftKey(scopeA)!)).toBeNull()
      expect(memoryStorage.getItem(getScopedStorageKey(scopeB)!)).toBeNull()
      expect(memoryStorage.getItem('unrelated-preference')).toBe('keep-me')

      expect(deletedCacheNames).toEqual(expect.arrayContaining([...SENSITIVE_CACHE_NAMES]))
    })
  })

  describe('Task E — Playwright & CI isolation hardening', () => {
    it('removes ALLOW_NON_ISOLATED_E2E bypass and rejects remote DBs, prod URLs, and live external service keys', () => {
      const root = process.cwd()
      const pwConfigSrc = fs.readFileSync(path.join(root, 'playwright.config.ts'), 'utf8')
      expect(pwConfigSrc).not.toContain('ALLOW_NON_ISOLATED_E2E')

      // Safe local environment succeeds even if legacy bypass var is forced
      expect(() =>
        validateIsolatedTestEnvironment({
          env: {
            WISHBLOOM_E2E_ISOLATED: 'true',
            ALLOW_NON_ISOLATED_E2E: 'true',
            MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_test',
            DB_NAME: 'wishbloom_test',
            NEXTAUTH_URL: 'http://localhost:3000',
            NEXT_PUBLIC_BASE_URL: 'http://localhost:3000',
            ALLOWED_ORIGINS: 'http://localhost:3000',
            CLOUDINARY_CLOUD_NAME: 'test-cloud',
            CLOUDINARY_API_KEY: 'test-key',
            CLOUDINARY_API_SECRET: 'test-secret',
            BREVO_API_KEY: 'test-brevo',
            GEMINI_API_KEY: '',
            UPSTASH_REDIS_REST_URL: '',
          },
          cwd: os.tmpdir(),
        })
      ).not.toThrow()

      // Live credentials in process.env must be rejected even with ALLOW_NON_ISOLATED_E2E=true
      expect(() =>
        validateIsolatedTestEnvironment({
          env: {
            WISHBLOOM_E2E_ISOLATED: 'true',
            ALLOW_NON_ISOLATED_E2E: 'true',
            MONGODB_URI: 'mongodb+srv://cluster0.mongodb.net/prod',
            DB_NAME: 'wishbloom_test',
          },
          cwd: os.tmpdir(),
        })
      ).toThrow(/MONGODB_URI/)

      expect(() =>
        validateIsolatedTestEnvironment({
          env: {
            WISHBLOOM_E2E_ISOLATED: 'true',
            MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_test',
            DB_NAME: 'wishbloom_test',
            UPSTASH_REDIS_REST_URL: 'https://live-instance.upstash.io',
          },
          cwd: os.tmpdir(),
        })
      ).toThrow(/UPSTASH_REDIS_REST_URL/)

      const secretGemini = 'AIzaSyFakeLiveLookingSecretValue12345'
      let thrownMsg = ''
      try {
        validateIsolatedTestEnvironment({
          env: {
            WISHBLOOM_E2E_ISOLATED: 'true',
            MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_test',
            DB_NAME: 'wishbloom_test',
            GEMINI_API_KEY: secretGemini,
          },
          cwd: os.tmpdir(),
        })
      } catch (err) {
        thrownMsg = err instanceof Error ? err.message : String(err)
      }
      expect(thrownMsg).toMatch(/GEMINI_API_KEY/)
      expect(thrownMsg).not.toContain(secretGemini)

      // .env.local containing live Brevo key must still block when MONGODB_URI was overridden locally
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-e2e-guard-'))
      try {
        fs.writeFileSync(
          path.join(tempDir, '.env.local'),
          'BREVO_API_KEY=xkeysib-real-secret-token\n',
          'utf8'
        )
        expect(() =>
          validateIsolatedTestEnvironment({
            env: {
              WISHBLOOM_E2E_ISOLATED: 'true',
              MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_test',
              DB_NAME: 'wishbloom_test',
            },
            cwd: tempDir,
          })
        ).toThrow(/BREVO_API_KEY/)
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    })

    it('clears optional live service credentials in CI workflows', () => {
      const ciYml = fs.readFileSync(
        path.join(process.cwd(), '.github/workflows/ci.yml'),
        'utf8'
      )
      expect(ciYml).toContain("GEMINI_API_KEY: ''")
      expect(ciYml).toContain("UPSTASH_REDIS_REST_URL: ''")
      expect(ciYml).toContain("UPSTASH_REDIS_REST_TOKEN: ''")
      expect(ciYml).toContain('image: mongo:7')
    })

    it('fails CI production npm audit gate on high/critical advisories or invalid audit payloads', () => {
      const ciYml = fs.readFileSync(
        path.join(process.cwd(), '.github/workflows/ci.yml'),
        'utf8'
      )
      expect(ciYml).not.toContain('npm audit --omit=dev --json > audit-prod.json || true')
      expect(ciYml).toContain('auditReportVersion !== 2')
      expect(ciYml).toContain('prod.high > 0 || prod.critical > 0')

      const match = ciYml.match(/PROD_EXIT="\$PROD_EXIT" FULL_EXIT="\$FULL_EXIT" node -e '\r?\n([\s\S]*?)\r?\n\s*'/)
      expect(match).not.toBeNull()
      const gateScript = match![1]

      const runGate = (prodRaw: string, prodExit: number, fullRaw?: string, fullExit = 0) => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-audit-gate-'))
        try {
          fs.writeFileSync(path.join(tmp, 'audit-prod.json'), prodRaw, 'utf8')
          fs.writeFileSync(
            path.join(tmp, 'audit-full.json'),
            fullRaw ?? JSON.stringify({
              auditReportVersion: 2,
              vulnerabilities: {},
              metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } },
            }),
            'utf8'
          )
          return spawnSync(process.execPath, ['-e', gateScript], {
            cwd: tmp,
            env: { ...process.env, PROD_EXIT: String(prodExit), FULL_EXIT: String(fullExit) },
            encoding: 'utf8',
          })
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true })
        }
      }

      const validZero = JSON.stringify({
        auditReportVersion: 2,
        vulnerabilities: {},
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } },
      })
      const withHigh = JSON.stringify({
        auditReportVersion: 2,
        vulnerabilities: { pkg: {} },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 } },
      })
      const withCritical = JSON.stringify({
        auditReportVersion: 2,
        vulnerabilities: { pkg: {} },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 1, total: 1 } },
      })

      expect(runGate(validZero, 0).status).toBe(0)
      expect(runGate(withHigh, 1).status).not.toBe(0)
      expect(runGate(withCritical, 1).status).not.toBe(0)
      expect(runGate(JSON.stringify({ error: { code: 'E403', summary: 'Forbidden' } }), 1).status).not.toBe(0)
      expect(runGate('', 1).status).not.toBe(0)
      expect(runGate('{not-json', 0).status).not.toBe(0)
      expect(runGate(JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} }), 0).status).not.toBe(0)
      expect(runGate(validZero, 1).status).not.toBe(0)
      // Inconsistent severity sum vs total
      expect(
        runGate(
          JSON.stringify({
            auditReportVersion: 2,
            vulnerabilities: { pkg: { severity: 'moderate' } },
            metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 2 } },
          }),
          1
        ).status
      ).not.toBe(0)
      // total=0 but vulnerabilities map non-empty
      expect(
        runGate(
          JSON.stringify({
            auditReportVersion: 2,
            vulnerabilities: { pkg: { severity: 'low' } },
            metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } },
          }),
          0
        ).status
      ).not.toBe(0)
      // total>0 but vulnerabilities map empty
      expect(
        runGate(
          JSON.stringify({
            auditReportVersion: 2,
            vulnerabilities: {},
            metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 } },
          }),
          1
        ).status
      ).not.toBe(0)
      // Map has high severity contradicting metadata counts
      expect(
        runGate(
          JSON.stringify({
            auditReportVersion: 2,
            vulnerabilities: { pkg: { severity: 'high' } },
            metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 } },
          }),
          1
        ).status
      ).not.toBe(0)
      // Unexpected exit=0 with total>0 and unexpected exit=2 with total=0
      expect(
        runGate(
          JSON.stringify({
            auditReportVersion: 2,
            vulnerabilities: { pkg: { severity: 'moderate' } },
            metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 } },
          }),
          0
        ).status
      ).not.toBe(0)
      expect(runGate(validZero, 2).status).not.toBe(0)
    })

    it('disables unguarded next-pwa auto-registration and degrades cleanly when SW registration is blocked', async () => {
      const nextCfg = fs.readFileSync(path.join(process.cwd(), 'next.config.mjs'), 'utf8')
      expect(nextCfg).toContain('register: false')
      expect(nextCfg).toContain('reloadOnOnline: false')

      const origEnv = process.env.NODE_ENV
      const origWindow = (global as Record<string, unknown>).window
      const origDocument = (global as Record<string, unknown>).document
      const origNavigator = (global as Record<string, unknown>).navigator

      try {
        ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
        const { registerServiceWorkerSafely } = await import('@/components/Providers')

        const mockWindow = { addEventListener: jest.fn() }
        ;(global as Record<string, unknown>).window = mockWindow
        ;(global as Record<string, unknown>).document = { readyState: 'complete' }

        // Normal registration
        const okRegister = jest.fn<(...args: unknown[]) => Promise<unknown>>(() => Promise.resolve({}))
        Object.defineProperty(global, 'navigator', {
          configurable: true,
          value: { serviceWorker: { register: okRegister } },
        })
        expect(() => registerServiceWorkerSafely()).not.toThrow()
        expect(okRegister).toHaveBeenCalledWith('/sw.js', { scope: '/', updateViaCache: 'none' })

        // Rejected promise (e.g., SecurityError / policy block)
        Object.defineProperty(global, 'navigator', {
          configurable: true,
          value: { serviceWorker: { register: jest.fn(() => Promise.reject(new Error('SW blocked'))) } },
        })
        expect(() => registerServiceWorkerSafely()).not.toThrow()
        await Promise.resolve()
        await Promise.resolve()

        // Undefined return (Playwright serviceWorkers: 'block')
        Object.defineProperty(global, 'navigator', {
          configurable: true,
          value: { serviceWorker: { register: jest.fn(() => undefined) } },
        })
        expect(() => registerServiceWorkerSafely()).not.toThrow()

        // Synchronous throw (private browsing restrictions)
        Object.defineProperty(global, 'navigator', {
          configurable: true,
          value: { serviceWorker: { register: jest.fn(() => { throw new Error('Disabled') }) } },
        })
        expect(() => registerServiceWorkerSafely()).not.toThrow()

        // Absent navigator.serviceWorker
        Object.defineProperty(global, 'navigator', {
          configurable: true,
          value: {},
        })
        expect(() => registerServiceWorkerSafely()).not.toThrow()

        // Throwing getter on navigator.serviceWorker (restricted iframes/privacy contexts)
        const throwingNav = {}
        Object.defineProperty(throwingNav, 'serviceWorker', {
          configurable: true,
          get() {
            throw new Error('SecurityError: access to serviceWorker denied')
          },
        })
        Object.defineProperty(global, 'navigator', {
          configurable: true,
          value: throwingNav,
        })
        expect(() => registerServiceWorkerSafely()).not.toThrow()

        // Throwing getter on document.readyState
        Object.defineProperty(global, 'navigator', {
          configurable: true,
          value: { serviceWorker: { register: okRegister } },
        })
        const throwingDoc = {}
        Object.defineProperty(throwingDoc, 'readyState', {
          configurable: true,
          get() {
            throw new Error('SecurityError: document access denied')
          },
        })
        ;(global as Record<string, unknown>).document = throwingDoc
        expect(() => registerServiceWorkerSafely()).not.toThrow()
      } finally {
        ;(process.env as Record<string, string | undefined>).NODE_ENV = origEnv
        ;(global as Record<string, unknown>).window = origWindow
        ;(global as Record<string, unknown>).document = origDocument
        Object.defineProperty(global, 'navigator', { configurable: true, value: origNavigator })
      }
    })
  })
})
