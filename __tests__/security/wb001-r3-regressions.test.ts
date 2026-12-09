import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import mongoose from 'mongoose'
import type { Session } from 'next-auth'

// ---------------------------------------------------------------------------
// Stateful mocks & lightweight hook harness for WB-001-R3 regression coverage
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
    if (typeof rec.cleanup === 'function') rec.cleanup()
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
    if (prev && typeof prev.cleanup === 'function') prev.cleanup()
    const cleanup = item.create()
    const current = effectRecords.get(item.index)
    if (current) current.cleanup = cleanup
  }
}

function rerenderHook<T>(fn?: () => T): T | undefined {
  const target = fn ?? (currentRenderFn as (() => T) | null)
  if (!target) return undefined
  currentRenderFn = target
  hookCursor = 0
  const result = target()
  flushEffects()
  return result
}

type DocRecord = Record<string, unknown>
const wishbloomDocs: DocRecord[] = []
const draftDocs: DocRecord[] = []
let serverSession: Session | null = null
let clientSessionState: {
  data: Session | null
  status: 'loading' | 'authenticated' | 'unauthenticated'
} = {
  data: null,
  status: 'unauthenticated',
}
const mockToast = jest.fn()

jest.mock('react', () => {
  const actual = jest.requireActual('react') as typeof import('react')
  return {
    __esModule: true,
    ...actual,
    default: actual,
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

jest.mock('next-auth/next', () => ({
  __esModule: true,
  getServerSession: jest.fn(async () => serverSession),
}))

jest.mock('@/lib/auth', () => ({
  __esModule: true,
  authOptions: {},
}))

jest.mock('@/lib/logger', () => ({
  __esModule: true,
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

jest.mock('next-auth/react', () => ({
  __esModule: true,
  useSession: () => clientSessionState,
  signIn: jest.fn(),
  signOut: jest.fn(async () => ({ url: '/' })),
}))

jest.mock('@/hooks/use-toast', () => ({
  __esModule: true,
  useToast: () => ({ toast: mockToast }),
}))

jest.mock('zustand/shallow', () => ({
  __esModule: true,
  useShallow: <T>(selector: T) => selector,
}))

jest.mock('@/store/useWishBloomStore', () => {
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

jest.mock('@/lib/mongodb', () => ({
  __esModule: true,
  default: jest.fn(async () => ({})),
}))

jest.mock('@/lib/rate-limit', () => ({
  __esModule: true,
  withRateLimit: jest.fn(async (_req: Request, handler: () => Promise<Response>) => handler()),
  rateLimiters: {
    wishbloomCreationAuthenticated: 'auth',
    wishbloomCreationAnonymous: 'anon',
  },
}))

jest.mock('@/lib/moderation', () => ({
  __esModule: true,
  moderateWishBloomContent: jest.fn(() => ({ approved: true, issues: [] })),
}))

jest.mock('@/models/WishBloom', () => ({
  __esModule: true,
  default: {
    exists: jest.fn(async ({ uniqueUrl }: { uniqueUrl: string }) =>
      wishbloomDocs.some((d) => d.uniqueUrl === uniqueUrl) ? { _id: '1' } : null
    ),
    create: jest.fn(async (doc: DocRecord) => {
      const created = { ...doc, _id: new mongoose.Types.ObjectId(), createdDate: new Date() }
      wishbloomDocs.push(created)
      return created
    }),
    find: jest.fn(() => ({
      select: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn(async () => wishbloomDocs),
    })),
    countDocuments: jest.fn(async () => wishbloomDocs.length),
  },
}))

jest.mock('@/models/Draft', () => {
  const matchesFilter = (doc: DocRecord, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([k, v]) => {
      if (k === '_id') return String(doc._id) === String(v)
      if (k.includes('.')) {
        const [p1, p2] = k.split('.')
        return (doc[p1] as Record<string, unknown> | undefined)?.[p2] === v
      }
      return doc[k] === v
    })

  return {
    __esModule: true,
    default: {
      findOne: jest.fn((filter: Record<string, unknown>) => ({
        sort: jest.fn().mockReturnThis(),
        lean: jest.fn(async () => draftDocs.find((d) => matchesFilter(d, filter)) ?? null),
      })),
      find: jest.fn((filter: Record<string, unknown>) => ({
        sort: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn(async () => draftDocs.filter((d) => matchesFilter(d, filter))),
      })),
      findOneAndUpdate: jest.fn(
        (filter: Record<string, unknown>, update: { $set: DocRecord }) => ({
          lean: jest.fn(async () => {
            const doc = draftDocs.find((d) => matchesFilter(d, filter))
            if (!doc) return null
            Object.assign(doc, update.$set)
            return doc
          }),
        })
      ),
      create: jest.fn(async (doc: DocRecord) => {
        const created = {
          ...doc,
          _id: new mongoose.Types.ObjectId(),
          lastUpdated: new Date(),
        }
        draftDocs.push(created)
        return created
      }),
      findOneAndDelete: jest.fn((filter: Record<string, unknown>) => ({
        lean: jest.fn(async () => {
          const idx = draftDocs.findIndex((d) => matchesFilter(d, filter))
          if (idx === -1) return null
          const [removed] = draftDocs.splice(idx, 1)
          return removed
        }),
      })),
    },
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

function makeSession(opts: {
  id: string
  provider: 'google' | 'credentials'
  email?: string
  name?: string
}): Session {
  return {
    user: {
      id: opts.id,
      provider: opts.provider,
      email: opts.email ?? `${opts.id}@example.com`,
      name: opts.name ?? 'Tester',
    } as Session['user'],
    expires: '2099-01-01T00:00:00.000Z',
  }
}

function makeHttpRequest(
  urlPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
): Request {
  return new Request(`http://localhost:3000${urlPath}`, {
    method: opts.method ?? 'GET',
    headers: {
      origin: 'http://localhost:3000',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
}

import useWishBloomStore from '@/store/useWishBloomStore'
import { useAutoSave } from '@/hooks/useAutoSave'
import {
  ACCOUNT_SCOPE_HEADER,
  broadcastScopeInvalidation,
  consumeAnonymousDraftTransfer,
  getScopedDraftKey,
  hasPendingUnsyncedWork,
  hashAccountScope,
  peekAnonymousDraftTransfer,
  registerActiveRequestAbort,
  resetClientDraftsForSignOut,
  resetStorageScopeCoordinatorForTesting,
  sanitizeDraftForLocalStorage,
  stageAnonymousDraftTransfer,
} from '@/lib/local-draft-storage'
import { buildServerPublicationData, resolveAuthenticatedOwner } from '@/lib/ownership'
import { POST as createWishBloom, GET as listWishBlooms } from '@/app/api/wishblooms/route'
import { POST as saveDraftApi, GET as listDraftsApi } from '@/app/api/drafts/route'
import { GET as getDraftApi, DELETE as deleteDraftApi } from '@/app/api/drafts/[id]/route'
import { POST as publishDraftApi } from '@/app/api/drafts/[id]/publish/route'
import { validateIsolatedTestEnvironment } from '@/lib/e2e-isolation'

describe('WB-001-R3: Targeted Regressions & Release Safeguards', () => {
  let localMem: Storage
  let sessionMem: Storage

  beforeEach(() => {
    jest.useFakeTimers()
    resetReactHarness()
    wishbloomDocs.length = 0
    draftDocs.length = 0
    serverSession = null
    clientSessionState = { data: null, status: 'unauthenticated' }
    mockToast.mockClear()

    localMem = createMemoryStorage()
    sessionMem = createMemoryStorage()

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        localStorage: localMem,
        sessionStorage: sessionMem,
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

    resetStorageScopeCoordinatorForTesting('loading')
    useWishBloomStore.getState().resetStore()
  })

  afterEach(() => {
    resetReactHarness()
    jest.useRealTimers()
  })

  describe('Task 1 — Contributor attribution consistency without exposing auth IDs/emails', () => {
    it('preserves opaque draft presentation IDs across anonymous/auth reloads and avoids duplicate contributors or name-only merging', async () => {
      const flushHook = async () => {
        rerenderHook(() => useAutoSave())
        await jest.advanceTimersByTimeAsync(0)
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
        return rerenderHook(() => useAutoSave())!
      }

      globalThis.fetch = jest.fn(async () =>
        new Response(JSON.stringify({ success: true, draft: { id: 'd1' } }), { status: 200 })
      ) as unknown as typeof fetch

      const authSession = makeSession({
        id: 'mongo-secret-auth-id-77',
        provider: 'google',
        email: 'sarah-auth@example.com',
        name: 'Sarah Creator',
      })
      serverSession = authSession
      clientSessionState = { status: 'authenticated', data: authSession }
      await flushHook()

      // Creator shares ID across createdBy, 2 memories, and 1 message;
      // Two unrelated contributors BOTH named "Alex" carry distinct IDs;
      // Another entry has no ID at all.
      useWishBloomStore.getState().setRecipientName('Elena')
      useWishBloomStore.getState().setIntroMessage('Happy 30th birthday Elena! So many memories.')
      useWishBloomStore.getState().setCreatedBy({
        id: 'mongo-secret-auth-id-77',
        name: 'Sarah Creator',
        email: 'sarah-auth@example.com',
      })

      const mkMem = (id: string, title: string, contrib: { id: string; name: string; email?: string }) => ({
        id,
        title,
        description: 'Long enough memory description text for schema validation.',
        date: '2025-05-01',
        type: 'standard' as const,
        contributor: { ...contrib, contributionCount: 1 },
        tags: ['nostalgic' as const],
        rotation: 0,
        createdAt: new Date('2025-05-01T00:00:00.000Z'),
      })

      useWishBloomStore.getState().addMemory(
        mkMem('m1', 'Paris Trip', {
          id: 'mongo-secret-auth-id-77',
          name: 'Sarah Creator',
          email: 'sarah-auth@example.com',
        })
      )
      useWishBloomStore.getState().addMemory(
        mkMem('m2', 'Lake House', {
          id: 'mongo-secret-auth-id-77',
          name: 'Sarah Creator',
          email: 'sarah-auth@example.com',
        })
      )
      useWishBloomStore.getState().addMemory(
        mkMem('m3', 'College Alex One', {
          id: 'alex-college-id',
          name: 'Alex',
          email: 'alex1@example.com',
        })
      )
      useWishBloomStore.getState().addMemory(
        mkMem('m4', 'Work Alex Two', {
          id: 'alex-work-id',
          name: 'Alex',
          email: 'alex2@example.com',
        })
      )
      useWishBloomStore.getState().addMessage({
        id: 'msg1',
        type: 'letter',
        date: '2025-05-02',
        content: 'Wishing you the brightest year ahead surrounded by people who love you.',
        signature: 'Sarah',
        contributor: {
          id: 'mongo-secret-auth-id-77',
          name: 'Sarah Creator',
          email: 'sarah-auth@example.com',
          contributionCount: 1,
        },
        createdAt: new Date('2025-05-02T00:00:00.000Z'),
      })

      rerenderHook(() => useAutoSave())
      await jest.advanceTimersByTimeAsync(2100)

      const acctScope = hashAccountScope('google', 'mongo-secret-auth-id-77')
      const storedDraftRaw = localMem.getItem(getScopedDraftKey(acctScope)!)!
      expect(storedDraftRaw).toBeTruthy()
      // No auth IDs or emails in browser localStorage
      expect(storedDraftRaw).not.toContain('mongo-secret-auth-id-77')
      expect(storedDraftRaw).not.toContain('sarah-auth@example.com')
      expect(storedDraftRaw).not.toContain('alex1@example.com')

      const storedParsed = JSON.parse(storedDraftRaw) as {
        data: {
          createdBy: { id: string }
          memories: Array<{ contributor: { id?: string; name: string } }>
          messages: Array<{ contributor: { id?: string; name: string } }>
        }
      }
      expect(storedParsed.data.createdBy.id).toMatch(/^contrib_[a-f0-9]{16}$/)
      // Sarah's 2 memories & 1 message share the exact same opaque ID as createdBy
      expect(storedParsed.data.memories[0].contributor.id).toBe(storedParsed.data.createdBy.id)
      expect(storedParsed.data.memories[1].contributor.id).toBe(storedParsed.data.createdBy.id)
      expect(storedParsed.data.messages[0].contributor.id).toBe(storedParsed.data.createdBy.id)
      // Distinct Alex IDs stay distinct
      expect(storedParsed.data.memories[2].contributor.id).not.toBe(
        storedParsed.data.memories[3].contributor.id
      )

      // Reload & restore via hook
      resetReactHarness()
      resetStorageScopeCoordinatorForTesting('loading')
      useWishBloomStore.getState().resetStore()
      clientSessionState = { status: 'loading', data: null }
      rerenderHook(() => useAutoSave())
      clientSessionState = { status: 'authenticated', data: authSession }
      const reloadedHook = await flushHook()
      reloadedHook.restoreDraft()

      const restoredState = useWishBloomStore.getState()
      expect(restoredState.createdBy.id).toBe(storedParsed.data.createdBy.id)

      // Publish directly from restored state -> Sarah must NOT be duplicated!
      const owner = resolveAuthenticatedOwner(authSession)
      const pubDirect = buildServerPublicationData({
        data: {
          recipientName: restoredState.recipientName,
          introMessage: restoredState.introMessage,
          createdBy: { name: restoredState.createdBy.name, id: restoredState.createdBy.id },
          memories: restoredState.memories.map((m) => ({
            ...m,
            tags: m.tags as ('love' | 'milestone' | 'nostalgic' | 'celebration' | 'funny')[],
            createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : undefined,
          })),
          messages: restoredState.messages.map((m) => ({
            ...m,
            createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : undefined,
          })),
          celebrationWishPhrases: restoredState.celebrationWishPhrases,
        },
        owner,
        createdVia: 'direct',
        uniqueUrl: 'elena-test-1',
      })

      const sarahs = pubDirect.contributors!.filter((c) => c.name === 'Sarah Creator')
      const alexes = pubDirect.contributors!.filter((c) => c.name === 'Alex')
      expect(sarahs).toHaveLength(1)
      expect(sarahs[0].contributionCount).toBe(4) // 1 creator + 2 memories + 1 message
      expect(alexes).toHaveLength(2) // unrelated Alexes never merged by name
      expect(alexes[0].id).not.toBe(alexes[1].id)
      expect(pubDirect.contributors![0].id).not.toBe('mongo-secret-auth-id-77')
      expect(pubDirect.contributors![0].id).not.toBe(storedParsed.data.createdBy.id)
    })

    it('keeps idempotency when sanitizing already-encoded contrib_* IDs across repeated dashboard saves', () => {
      const first = sanitizeDraftForLocalStorage({
        recipientName: 'Mia',
        createdBy: { id: 'raw-user-id', name: 'Sam', email: 'sam@example.com' },
        memories: [
          { contributor: { id: 'raw-user-id', name: 'Sam', email: 'sam@example.com' } },
          { contributor: { id: undefined, name: 'NoId' } },
        ],
        messages: [],
      })
      const second = sanitizeDraftForLocalStorage(first)
      expect(second.createdBy.id).toBe(first.createdBy.id)
      expect(second.memories[0].contributor.id).toBe(first.createdBy.id)
      expect(second.memories[1].contributor.id).toBeUndefined()
    })
  })

  describe('Task 2 — AbortController cancellation, cross-tab sync & server context gating', () => {
    it('aborts in-flight autosave fetch with AbortController on rapid account switch and cross-tab invalidation', async () => {
      const flushHook = async () => {
        rerenderHook(() => useAutoSave())
        await jest.advanceTimersByTimeAsync(0)
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
        return rerenderHook(() => useAutoSave())!
      }

      const capturedSignals: AbortSignal[] = []
      const capturedHeaders: Array<Record<string, string>> = []
      globalThis.fetch = jest.fn((_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) capturedSignals.push(init.signal)
        if (init?.headers) capturedHeaders.push(init.headers as Record<string, string>)
        return new Promise<Response>(() => {
          // Intentionally stays pending until aborted
        })
      }) as unknown as typeof fetch

      const sessionA = makeSession({ id: 'user-a', provider: 'google', name: 'Alice' })
      clientSessionState = { status: 'authenticated', data: sessionA }
      await flushHook()

      useWishBloomStore.getState().setRecipientName('Alice Draft In Flight')
      rerenderHook(() => useAutoSave())
      await jest.advanceTimersByTimeAsync(2100)

      expect(capturedSignals).toHaveLength(1)
      expect(capturedSignals[0].aborted).toBe(false)
      expect(capturedHeaders[0][ACCOUNT_SCOPE_HEADER]).toBe(
        hashAccountScope('google', 'user-a')
      )

      // Rapid account switch to Account B while fetch is still pending -> MUST abort signal
      clientSessionState = {
        status: 'authenticated',
        data: makeSession({ id: 'user-b', provider: 'credentials', name: 'Bob' }),
      }
      await flushHook()

      expect(capturedSignals[0].aborted).toBe(true)
      expect(useWishBloomStore.getState().recipientName).toBe('')

      // Standalone registered AbortController also aborts on cross-tab sign-out broadcast/reset
      const tabController = new AbortController()
      registerActiveRequestAbort(tabController)
      broadcastScopeInvalidation('sign-out')
      resetClientDraftsForSignOut(() => useWishBloomStore.getState().resetStore())
      expect(tabController.signal.aborted).toBe(true)
    })

    it('rejects stale-tab requests with 409 ACCOUNT_CONTEXT_MISMATCH while still returning 401 when unauthenticated', async () => {
      const scopeA = hashAccountScope('google', 'user-a')
      const scopeB = hashAccountScope('google', 'user-b')

      // Even with a forged X-WishBloom-Account-Scope header, unauthenticated requests fail closed with 401 first
      serverSession = null
      expect(
        (
          await saveDraftApi(
            makeHttpRequest('/api/drafts', {
              method: 'POST',
              headers: { [ACCOUNT_SCOPE_HEADER]: scopeA },
              body: { step: 1, progress: 10, payload: { recipientName: 'Unauth' } },
            })
          )
        ).status
      ).toBe(401)
      expect(
        (
          await listDraftsApi(
            makeHttpRequest('/api/drafts', {
              headers: { [ACCOUNT_SCOPE_HEADER]: scopeA },
            })
          )
        ).status
      ).toBe(401)

      // Now Tab 2 switched session cookie to Account B while Tab 1 sends stale Account A context
      serverSession = makeSession({ id: 'user-b', provider: 'google', name: 'Bob' })

      const staleDraftSave = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          headers: { [ACCOUNT_SCOPE_HEADER]: scopeA },
          body: { step: 2, progress: 20, payload: { recipientName: 'Alice Data' } },
        })
      )
      expect(staleDraftSave.status).toBe(409)
      expect((await staleDraftSave.json()).code).toBe('ACCOUNT_CONTEXT_MISMATCH')
      expect(draftDocs).toHaveLength(0)

      const staleDirectPublish = await createWishBloom(
        makeHttpRequest('/api/wishblooms', {
          method: 'POST',
          headers: { [ACCOUNT_SCOPE_HEADER]: scopeA },
          body: {
            recipientName: 'Target',
            introMessage: 'Long enough intro message for validation test.',
            createdBy: { name: 'Alice' },
            memories: [],
            messages: [],
          },
        })
      )
      expect(staleDirectPublish.status).toBe(409)

      const staleList = await listWishBlooms(
        makeHttpRequest('/api/wishblooms', {
          headers: { [ACCOUNT_SCOPE_HEADER]: scopeA },
        })
      )
      expect(staleList.status).toBe(409)

      // Matching Account B header succeeds cleanly
      const validSave = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          headers: { [ACCOUNT_SCOPE_HEADER]: scopeB },
          body: { step: 2, progress: 20, payload: { recipientName: 'Bob Draft' } },
        })
      )
      expect(validSave.status).toBe(200)
      const draftId = (await validSave.json()).draft.id as string

      expect(
        (
          await getDraftApi(
            makeHttpRequest(`/api/drafts/${draftId}`, {
              headers: { [ACCOUNT_SCOPE_HEADER]: scopeA },
            }),
            { params: Promise.resolve({ id: draftId }) }
          )
        ).status
      ).toBe(409)
      expect(
        (
          await deleteDraftApi(
            makeHttpRequest(`/api/drafts/${draftId}`, {
              method: 'DELETE',
              headers: { [ACCOUNT_SCOPE_HEADER]: scopeA },
            }),
            { params: Promise.resolve({ id: draftId }) }
          )
        ).status
      ).toBe(409)
      expect(
        (
          await publishDraftApi(
            makeHttpRequest(`/api/drafts/${draftId}/publish`, {
              method: 'POST',
              headers: { [ACCOUNT_SCOPE_HEADER]: scopeA },
            }),
            { params: Promise.resolve({ id: draftId }) }
          )
        ).status
      ).toBe(409)
    })
  })

  describe('Task 3 — Unsynced draft protection & intentional anonymous handoff', () => {
    it('tracks unsynced dirty work until cloud sync succeeds and stages/consumes explicit single-tab anonymous transfer only', () => {
      const store = useWishBloomStore.getState()
      expect(hasPendingUnsyncedWork(store)).toBe(false)

      store.setRecipientName('Unsynced Draft Recipient')
      expect(hasPendingUnsyncedWork(useWishBloomStore.getState())).toBe(true)

      store.markCloudSynced()
      expect(hasPendingUnsyncedWork(useWishBloomStore.getState())).toBe(false)

      // Anonymous creator intentionally triggers sign-in transfer
      store.setRecipientName('Anonymous Intentional Transfer')
      store.setCreatedBy({ id: 'anon-local-id', name: 'Guest', email: 'guest@example.com' })
      expect(stageAnonymousDraftTransfer(useWishBloomStore.getState())).toBe(true)

      const peeked = peekAnonymousDraftTransfer<{
        recipientName: string
        createdBy: { id?: string; name: string; email?: string }
      }>()
      expect(peeked?.data.recipientName).toBe('Anonymous Intentional Transfer')
      expect(peeked?.data.createdBy.email).toBeUndefined()
      expect(peeked?.data.createdBy.id).toMatch(/^contrib_[a-f0-9]{16}$/)

      const consumed = consumeAnonymousDraftTransfer()
      expect(consumed).toBeTruthy()
      expect(peekAnonymousDraftTransfer()).toBeNull()

      // Explicit sign-out also purges any staged sessionStorage handoff
      stageAnonymousDraftTransfer({ recipientName: 'Leftover' })
      resetClientDraftsForSignOut(() => useWishBloomStore.getState().resetStore())
      expect(peekAnonymousDraftTransfer()).toBeNull()
    })
  })

  describe('Task 4 — E2E Next.js env-file precedence & server reuse protections', () => {
    it('enforces explicit WISHBLOOM_E2E_ISOLATED, real Next.js .env precedence, and reuseExistingServer=false', () => {
      const root = process.cwd()
      const pwConfigSrc = fs.readFileSync(path.join(root, 'playwright.config.ts'), 'utf8')
      expect(pwConfigSrc).toContain('reuseExistingServer: false')

      const ciYmlSrc = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8')
      expect(ciYmlSrc).toContain('fix/wb-001-security')
      expect(ciYmlSrc).toContain('CLEAR_SENSITIVE_CACHES')

      // Missing WISHBLOOM_E2E_ISOLATED / CI must block immediately
      expect(() =>
        validateIsolatedTestEnvironment({
          env: { MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_test' },
          cwd: os.tmpdir(),
        })
      ).toThrow(/WISHBLOOM_E2E_ISOLATED/)

      // Verify Next.js .env.development.local & .env.production.local precedence blocking
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-r3-env-'))
      try {
        fs.writeFileSync(
          path.join(tempDir, '.env.development.local'),
          'GEMINI_API_KEY=AIzaSyRealKeyFromDevLocal\n',
          'utf8'
        )
        expect(() =>
          validateIsolatedTestEnvironment({
            env: {
              WISHBLOOM_E2E_ISOLATED: 'true',
              MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_e2e_test',
              DB_NAME: 'wishbloom_e2e_test',
            },
            cwd: tempDir,
            serverMode: 'development',
          })
        ).toThrow(/GEMINI_API_KEY/)

        fs.writeFileSync(
          path.join(tempDir, '.env.production.local'),
          'UPSTASH_REDIS_REST_URL=https://real-prod.upstash.io\n',
          'utf8'
        )
        expect(() =>
          validateIsolatedTestEnvironment({
            env: {
              WISHBLOOM_E2E_ISOLATED: 'true',
              MONGODB_URI: 'mongodb://127.0.0.1:27017/wishbloom_e2e_test',
              DB_NAME: 'wishbloom_e2e_test',
              GEMINI_API_KEY: 'isolated-disabled',
            },
            cwd: tempDir,
            serverMode: 'production',
          })
        ).toThrow(/UPSTASH_REDIS_REST_URL/)
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    })
  })
})
