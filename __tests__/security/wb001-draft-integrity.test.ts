import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import mongoose from 'mongoose'
import type { Session } from 'next-auth'

// ---------------------------------------------------------------------------
// Stateful hook harness & isolated mocks for Draft Integrity & Lifecycle tests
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

function rerenderCurrent<T>(fn?: () => T): T | undefined {
  const target = fn ?? (currentRenderFn as (() => T) | null)
  if (!target) return undefined
  currentRenderFn = target
  hookCursor = 0
  const result = target()
  flushEffects()
  return result
}

type DocRecord = Record<string, unknown>
const draftDocs: DocRecord[] = []
let simulateDuplicateKeyRaceOnce = false
let simulatedDuplicateRacePayload: Record<string, unknown> | null = null
let simulateServerSnapshot = false
let serverSession: Session | null = null
let clientSessionState: {
  data: Session | null
  status: 'loading' | 'authenticated' | 'unauthenticated'
} = {
  data: null,
  status: 'unauthenticated',
}
const mockToast = jest.fn()
const mockPush = jest.fn()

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
  return Object.entries(filter).every(([k, v]) => {
    if (k === '$or' && Array.isArray(v)) {
      return v.some((subFilter) =>
        matchesFilter(doc, subFilter as Record<string, unknown>)
      )
    }
    const actual = k === '_id' ? String(doc._id) : getByPath(doc, k)
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof mongoose.Types.ObjectId)) {
      const ops = v as Record<string, unknown>
      if ('$exists' in ops) {
        const exists = actual !== undefined
        return ops.$exists ? exists : !exists
      }
    }
    const expected = k === '_id' ? String(v) : v
    if (expected === null) {
      return actual === null || actual === undefined
    }
    return actual === expected
  })
}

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
    useSyncExternalStore: <T>(
      _subscribe: () => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T
    ) => (simulateServerSnapshot && getServerSnapshot ? getServerSnapshot() : getSnapshot()),
  }
})

jest.mock('framer-motion', () => ({
  __esModule: true,
  motion: {
    div: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) => {
      const clean = { ...props }
      delete clean.initial
      delete clean.animate
      delete clean.transition
      delete clean.exit
      return React.createElement('div', clean, children)
    },
    button: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) => {
      const clean = { ...props }
      delete clean.whileHover
      delete clean.whileTap
      delete clean.initial
      delete clean.animate
      delete clean.transition
      return React.createElement('button', clean, children)
    },
  },
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...props }: { href: string; children?: React.ReactNode; [key: string]: unknown }) =>
    React.createElement('a', { href, ...props }, children),
}))

jest.mock('next/image', () => ({
  __esModule: true,
  default: ({ alt, src, ...props }: { alt?: string; src?: string; [key: string]: unknown }) =>
    React.createElement('img', { alt, src, ...props }),
}))

jest.mock('@/components/ui/dialog', () => ({
  __esModule: true,
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? React.createElement('div', { 'data-mock-dialog': 'open' }, children) : null,
  DialogContent: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
  DialogDescription: ({ children }: { children: React.ReactNode }) =>
    React.createElement('p', null, children),
  DialogFooter: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
  DialogHeader: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
  DialogTitle: ({ children }: { children: React.ReactNode }) =>
    React.createElement('h2', null, children),
}))

jest.mock('next-auth/next', () => ({
  __esModule: true,
  getServerSession: jest.fn(async () => serverSession),
}))

jest.mock('@/lib/auth', () => ({
  __esModule: true,
  authOptions: {},
}))

jest.mock('next-auth/react', () => ({
  __esModule: true,
  useSession: () => clientSessionState,
  signIn: jest.fn(),
  signOut: jest.fn(async () => ({ url: '/' })),
}))

jest.mock('next/navigation', () => ({
  __esModule: true,
  useRouter: () => ({ push: mockPush, refresh: jest.fn() }),
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams('callbackUrl=/dashboard'),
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

jest.mock('@/models/Draft', () => {
  return {
    __esModule: true,
    default: {
      findOne: jest.fn((filter: Record<string, unknown>) => {
        let sortDir = 1
        const q = {
          sort(spec: Record<string, number>) {
            sortDir = spec.updatedAt ?? -1
            return q
          },
          lean: jest.fn(async () => {
            const matched = draftDocs.filter((d) => matchesFilter(d, filter))
            if (matched.length === 0) return null
            matched.sort((a, b) => {
              const ta = (a.updatedAt as Date)?.getTime?.() ?? 0
              const tb = (b.updatedAt as Date)?.getTime?.() ?? 0
              return sortDir >= 0 ? ta - tb : tb - ta
            })
            return matched[0]
          }),
        }
        return q
      }),
      find: jest.fn((filter: Record<string, unknown>) => {
        const q = {
          sort() {
            return q
          },
          limit() {
            return q
          },
          lean: jest.fn(async () =>
            draftDocs
              .filter((d) => matchesFilter(d, filter))
              .sort(
                (a, b) =>
                  ((b.updatedAt as Date)?.getTime?.() ?? 0) -
                  ((a.updatedAt as Date)?.getTime?.() ?? 0)
              )
          ),
        }
        return q
      }),
      findOneAndUpdate: jest.fn(
        (filter: Record<string, unknown>, update: { $set: DocRecord }) => ({
          lean: jest.fn(async () => {
            const doc = draftDocs.find((d) => matchesFilter(d, filter))
            if (!doc) return null
            Object.assign(doc, update.$set, { updatedAt: new Date() })
            return doc
          }),
        })
      ),
      create: jest.fn(async (doc: DocRecord) => {
        if (simulateDuplicateKeyRaceOnce) {
          simulateDuplicateKeyRaceOnce = false
          const winningPayload = simulatedDuplicateRacePayload ?? (doc.payload as Record<string, unknown>)
          simulatedDuplicateRacePayload = null
          draftDocs.push({
            ...doc,
            payload: winningPayload,
            _id: new mongoose.Types.ObjectId(),
            revision: 1,
            lastUpdated: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          const dupErr = new Error('E11000 duplicate key error') as Error & { code: number }
          dupErr.code = 11000
          throw dupErr
        }
        const created = {
          ...doc,
          _id: new mongoose.Types.ObjectId(),
          createdAt: new Date(),
          updatedAt: new Date(),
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
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => {
      map.delete(k)
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v))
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

function findTestIdProps(node: unknown, testId: string): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findTestIdProps(child, testId)
      if (hit) return hit
    }
    return null
  }
  const el = node as { props?: Record<string, unknown> }
  if (el.props?.['data-testid'] === testId) {
    return el.props
  }
  return findTestIdProps(el.props?.children, testId)
}

import useWishBloomStore from '@/store/useWishBloomStore'
import { useAutoSave } from '@/hooks/useAutoSave'
import DraftsSection from '@/components/dashboard/DraftsSection'
import DraftTransitionModals, {
  requestIntentionalAnonymousSignIn,
  requestProtectedSignOut,
} from '@/components/DraftTransitionModals'
import {
  ACCOUNT_SCOPE_HEADER,
  broadcastScopeInvalidation,
  createDraftCreationId,
  getActiveStorageScope,
  hashAccountScope,
  isHydratedScopeReady,
  peekAnonymousDraftTransfer,
  registerActiveRequestAbort,
  resetClientDraftsForSignOut,
  resetStorageScopeCoordinatorForTesting,
  subscribeCrossTabScopeInvalidation,
  syncClientDraftScope,
} from '@/lib/local-draft-storage'
import { POST as saveDraftApi, GET as listDraftsApi } from '@/app/api/drafts/route'
import SignInPage from '@/app/auth/signin/SignInPage'

describe('WB-001 Draft Integrity, Idempotency & Dashboard Lifecycle Regressions', () => {
  let localMem: Storage
  let sessionMem: Storage

  beforeEach(() => {
    jest.useFakeTimers()
    resetReactHarness()
    draftDocs.length = 0
    simulateDuplicateKeyRaceOnce = false
    simulatedDuplicateRacePayload = null
    simulateServerSnapshot = false
    serverSession = null
    clientSessionState = { data: null, status: 'unauthenticated' }
    mockToast.mockClear()
    mockPush.mockClear()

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

  describe('1. Persistent draft identity, idempotency & conflict protections (API)', () => {
    it('updates ONLY the targeted draftId when multiple drafts exist and never overwrites newer drafts', async () => {
      serverSession = makeSession({ id: 'user-a', provider: 'credentials' })
      const ownerKey = 'credentials:user-a'
      const olderId = new mongoose.Types.ObjectId('675000000000000000000101')
      const newerId = new mongoose.Types.ObjectId('675000000000000000000102')

      draftDocs.push(
        {
          _id: olderId,
          userId: ownerKey,
          ownership: {
            type: 'authenticated',
            ownerKey,
            provider: 'credentials',
            accountId: 'user-a',
            verifiedAt: new Date('2026-01-01T00:00:00Z'),
          },
          creationId: 'cr_older_draft_101',
          revision: 2,
          step: 2,
          progress: 33,
          payload: { recipientName: 'Older Draft Name' },
          updatedAt: new Date('2026-02-01T00:00:00Z'),
        },
        {
          _id: newerId,
          userId: ownerKey,
          ownership: {
            type: 'authenticated',
            ownerKey,
            provider: 'credentials',
            accountId: 'user-a',
            verifiedAt: new Date('2026-01-01T00:00:00Z'),
          },
          creationId: 'cr_newer_draft_102',
          revision: 4,
          step: 4,
          progress: 70,
          payload: { recipientName: 'Newer Untouched Draft' },
          updatedAt: new Date('2026-03-01T00:00:00Z'),
        }
      )

      const res = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: olderId.toHexString(),
            creationId: 'cr_older_draft_101',
            expectedRevision: 2,
            step: 3,
            progress: 50,
            payload: { recipientName: 'Older Draft Updated Safely' },
          },
        })
      )
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.draft.id).toBe(olderId.toHexString())
      expect(json.draft.revision).toBe(3)

      expect((draftDocs[0].payload as Record<string, unknown>).recipientName).toBe(
        'Older Draft Updated Safely'
      )
      expect(draftDocs[0].revision).toBe(3)
      expect((draftDocs[1].payload as Record<string, unknown>).recipientName).toBe(
        'Newer Untouched Draft'
      )
      expect(draftDocs[1].revision).toBe(4)
    })

    it('creates a separate draft for fresh creationId even when existing drafts exist, and deduplicates lost-response retries & E11000 races', async () => {
      serverSession = makeSession({ id: 'user-a', provider: 'credentials' })
      const ownerKey = 'credentials:user-a'
      const existingId = new mongoose.Types.ObjectId('675000000000000000000201')
      draftDocs.push({
        _id: existingId,
        userId: ownerKey,
        ownership: {
          type: 'authenticated',
          ownerKey,
          provider: 'credentials',
          accountId: 'user-a',
          verifiedAt: new Date(),
        },
        creationId: 'cr_existing_account_draft',
        revision: 1,
        step: 3,
        progress: 60,
        payload: { recipientName: 'Existing Cloud Work' },
        updatedAt: new Date(),
      })

      const importCreationId = createDraftCreationId()
      const firstImport = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: null,
            creationId: importCreationId,
            expectedRevision: 0,
            step: 2,
            progress: 33,
            payload: { recipientName: 'Imported Guest Draft' },
          },
        })
      )
      expect(firstImport.status).toBe(200)
      const firstBody = await firstImport.json()
      expect(firstBody.draft.id).not.toBe(existingId.toHexString())
      expect(draftDocs).toHaveLength(2)

      // Equivalent replay after simulated lost response (draftId still null, same creationId & identical payload) -> 200 idempotent replay, zero duplicate
      const retryImport = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: null,
            creationId: importCreationId,
            expectedRevision: 0,
            step: 2,
            progress: 33,
            payload: { recipientName: 'Imported Guest Draft' },
          },
        })
      )
      expect(retryImport.status).toBe(200)
      const retryBody = await retryImport.json()
      expect(retryBody.draft.id).toBe(firstBody.draft.id)
      expect(retryBody.idempotentReplay).toBe(true)
      expect(retryBody.draft.revision).toBe(1)
      expect(draftDocs).toHaveLength(2)

      // Divergent retry at expectedRevision 0 against same creationId -> explicit 409 DRAFT_CONFLICT without overwriting
      const divergentRetry = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: null,
            creationId: importCreationId,
            expectedRevision: 0,
            step: 2,
            progress: 33,
            payload: { recipientName: 'Imported Guest Draft Divergent' },
          },
        })
      )
      expect(divergentRetry.status).toBe(409)
      const divergentBody = await divergentRetry.json()
      expect(divergentBody.code).toBe('DRAFT_CONFLICT')
      expect(divergentBody.currentDraft?.id).toBe(firstBody.draft.id)
      expect((draftDocs[1].payload as Record<string, unknown>).recipientName).toBe(
        'Imported Guest Draft'
      )
      expect((draftDocs[0].payload as Record<string, unknown>).recipientName).toBe(
        'Existing Cloud Work'
      )

      // Concurrent initial creation race (E11000 duplicate key recovery with matching payload) -> 1 record
      const raceCreationId = createDraftCreationId()
      simulateDuplicateKeyRaceOnce = true
      const raceRes = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: null,
            creationId: raceCreationId,
            expectedRevision: 0,
            step: 1,
            progress: 17,
            payload: { recipientName: 'Concurrent Race Winner' },
          },
        })
      )
      expect(raceRes.status).toBe(200)
      expect(draftDocs).toHaveLength(3)
      expect(draftDocs.filter((d) => d.creationId === raceCreationId)).toHaveLength(1)
    })

    it('rejects stale expectedRevision: 0 creation replays after later edits, divergent E11000 races, and concurrent legacy unversioned updates', async () => {
      const authSession = makeSession({ id: 'stale-guard-user', provider: 'credentials' })
      serverSession = authSession

      const cid = createDraftCreationId()
      const createRes = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: null,
            creationId: cid,
            expectedRevision: 0,
            step: 1,
            progress: 20,
            payload: { recipientName: 'Payload A' },
          },
        })
      )
      expect(createRes.status).toBe(200)
      const createdId = (await createRes.json()).draft.id as string

      // Advance draft to revision 2 with Payload B
      const editRes = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: createdId,
            creationId: cid,
            expectedRevision: 1,
            step: 2,
            progress: 40,
            payload: { recipientName: 'Payload B Newer' },
          },
        })
      )
      expect(editRes.status).toBe(200)
      expect((await editRes.json()).draft.revision).toBe(2)

      // Replay original initial creation request (expectedRevision: 0, Payload A) -> MUST NOT overwrite Payload B!
      const staleReplayViaNullId = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: null,
            creationId: cid,
            expectedRevision: 0,
            step: 1,
            progress: 20,
            payload: { recipientName: 'Payload A' },
          },
        })
      )
      expect(staleReplayViaNullId.status).toBe(409)
      expect((await staleReplayViaNullId.json()).code).toBe('DRAFT_CONFLICT')

      const staleReplayViaDraftId = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: createdId,
            creationId: cid,
            expectedRevision: 0,
            step: 1,
            progress: 20,
            payload: { recipientName: 'Payload A' },
          },
        })
      )
      expect(staleReplayViaDraftId.status).toBe(409)
      expect((await staleReplayViaDraftId.json()).code).toBe('DRAFT_CONFLICT')
      expect((draftDocs.find((d) => String(d._id) === createdId)?.payload as Record<string, unknown>).recipientName).toBe(
        'Payload B Newer'
      )

      // Divergent E11000 race: winning row holds "Concurrent Race Winner", loser sends different payload -> 409 conflict
      const raceDivergentCid = createDraftCreationId()
      simulateDuplicateKeyRaceOnce = true
      simulatedDuplicateRacePayload = { recipientName: 'Concurrent Race Winner' }
      const divergentRaceRes = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: null,
            creationId: raceDivergentCid,
            expectedRevision: 0,
            step: 1,
            progress: 17,
            payload: { recipientName: 'Concurrent Race Loser Divergent' },
          },
        })
      )
      expect(divergentRaceRes.status).toBe(409)
      expect((await divergentRaceRes.json()).code).toBe('DRAFT_CONFLICT')
      expect(
        (draftDocs.find((d) => d.creationId === raceDivergentCid)?.payload as Record<string, unknown>).recipientName
      ).toBe('Concurrent Race Winner')

      // Legacy verified-owner draft with absent revision: only first updater initializes revision: 2; second loses atomically
      const legacyId = new mongoose.Types.ObjectId('675000000000000000000888')
      draftDocs.push({
        _id: legacyId,
        userId: 'credentials:stale-guard-user',
        ownership: {
          type: 'authenticated',
          ownerKey: 'credentials:stale-guard-user',
          provider: 'credentials',
          accountId: 'stale-guard-user',
          verifiedAt: new Date(),
        },
        step: 2,
        progress: 40,
        payload: { recipientName: 'Legacy Verified Draft' },
        updatedAt: new Date(),
      })

      const legacyWinner = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: legacyId.toHexString(),
            expectedRevision: 1,
            step: 2,
            progress: 45,
            payload: { recipientName: 'Legacy First Update' },
          },
        })
      )
      expect(legacyWinner.status).toBe(200)
      expect((await legacyWinner.json()).draft.revision).toBe(2)

      const legacyLoser = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: legacyId.toHexString(),
            expectedRevision: 1,
            step: 2,
            progress: 50,
            payload: { recipientName: 'Legacy Second Conflicting Update' },
          },
        })
      )
      expect(legacyLoser.status).toBe(409)
      expect((await legacyLoser.json()).code).toBe('DRAFT_CONFLICT')
      expect(
        (draftDocs.find((d) => String(d._id) === legacyId.toHexString())?.payload as Record<string, unknown>).recipientName
      ).toBe('Legacy First Update')
    })

    it('rejects invalid, deleted, cross-account, identity-mismatched, and stale-revision draftId writes without fallback', async () => {
      const aliceSession = makeSession({ id: 'alice-1', provider: 'google' })
      const aliceOwnId = new mongoose.Types.ObjectId('675000000000000000000301')
      const bobOwnId = new mongoose.Types.ObjectId('675000000000000000000302')

      draftDocs.push(
        {
          _id: aliceOwnId,
          userId: 'google:alice-1',
          ownership: {
            type: 'authenticated',
            ownerKey: 'google:alice-1',
            provider: 'google',
            accountId: 'alice-1',
            verifiedAt: new Date(),
          },
          creationId: 'cr_alice_safe',
          revision: 3,
          step: 2,
          progress: 30,
          payload: { recipientName: 'Alice Protected' },
          updatedAt: new Date(),
        },
        {
          _id: bobOwnId,
          userId: 'google:bob-2',
          ownership: {
            type: 'authenticated',
            ownerKey: 'google:bob-2',
            provider: 'google',
            accountId: 'bob-2',
            verifiedAt: new Date(),
          },
          creationId: 'cr_bob_target',
          revision: 1,
          step: 2,
          progress: 30,
          payload: { recipientName: 'Bob Private' },
          updatedAt: new Date(),
        }
      )

      serverSession = aliceSession

      const badIdRes = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: { draftId: 'not-an-object-id', payload: { recipientName: 'Hijack' } },
        })
      )
      expect(badIdRes.status).toBe(400)
      expect((await badIdRes.json()).code).toBe('INVALID_DRAFT_ID')

      const crossUserRes = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: { draftId: bobOwnId.toHexString(), payload: { recipientName: 'Cross Overwrite' } },
        })
      )
      expect(crossUserRes.status).toBe(404)
      expect((await crossUserRes.json()).code).toBe('DRAFT_NOT_FOUND')

      const missingId = new mongoose.Types.ObjectId().toHexString()
      const deletedRes = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: { draftId: missingId, expectedRevision: 1, payload: { recipientName: 'Deleted' } },
        })
      )
      expect(deletedRes.status).toBe(404)

      const conflictRes = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: aliceOwnId.toHexString(),
            creationId: 'cr_alice_safe',
            expectedRevision: 2,
            payload: { recipientName: 'Stale Write' },
          },
        })
      )
      expect(conflictRes.status).toBe(409)
      expect((await conflictRes.json()).code).toBe('DRAFT_CONFLICT')

      const mismatchRes = await saveDraftApi(
        makeHttpRequest('/api/drafts', {
          method: 'POST',
          body: {
            draftId: aliceOwnId.toHexString(),
            creationId: 'cr_different_creation',
            expectedRevision: 3,
            payload: { recipientName: 'Mismatch Write' },
          },
        })
      )
      expect(mismatchRes.status).toBe(409)
      expect((await mismatchRes.json()).code).toBe('DRAFT_IDENTITY_MISMATCH')

      expect(draftDocs).toHaveLength(2)
      expect((draftDocs[0].payload as Record<string, unknown>).recipientName).toBe('Alice Protected')
      expect((draftDocs[1].payload as Record<string, unknown>).recipientName).toBe('Bob Private')
    })
  })

  describe('2. Client store stale-response protection, logout save identity & conflict preservation', () => {
    it('discards slow in-flight responses if user switched drafts mid-flight and preserves dirty state when newer edits happen', async () => {
      let resolveFetch!: (val: Response) => void
      globalThis.fetch = jest.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve
          })
      ) as unknown as typeof fetch

      const authSession = makeSession({ id: 'user-switch', provider: 'credentials', name: 'Sam' })
      serverSession = authSession
      clientSessionState = { status: 'authenticated', data: authSession }

      const flushHook = async () => {
        rerenderCurrent(() => useAutoSave())
        await jest.advanceTimersByTimeAsync(0)
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
        return rerenderCurrent(() => useAutoSave())!
      }

      await flushHook()
      useWishBloomStore.getState().setRecipientName('Initial Creation One')
      const originalCreationId = useWishBloomStore.getState().creationId
      rerenderCurrent(() => useAutoSave())
      await jest.advanceTimersByTimeAsync(2100)

      expect(globalThis.fetch).toHaveBeenCalledTimes(1)

      // Before server responds for Draft 1, user switches to existing Draft 2
      useWishBloomStore.getState().loadDraftSnapshot({
        draftId: '675000000000000000000999',
        creationId: 'cr_resumed_two',
        cloudRevision: 5,
        recipientName: 'Resumed Draft Two',
        markDirty: false,
      })

      resolveFetch(
        new Response(
          JSON.stringify({
            success: true,
            draft: { id: '675000000000000000000111', creationId: originalCreationId, revision: 1 },
          }),
          { status: 200 }
        )
      )
      await Promise.resolve()
      await Promise.resolve()

      const storeAfterLate = useWishBloomStore.getState()
      expect(storeAfterLate.draftId).toBe('675000000000000000000999')
      expect(storeAfterLate.creationId).toBe('cr_resumed_two')
      expect(storeAfterLate.cloudRevision).toBe(5)
      expect(storeAfterLate.recipientName).toBe('Resumed Draft Two')

      // Newer edit on SAME draft during in-flight initial save binds draftId but preserves dirty flag
      useWishBloomStore.getState().resetStore()
      useWishBloomStore.getState().setRecipientName('Same Draft Edit 1')
      const cid = useWishBloomStore.getState().creationId
      const seq1 = useWishBloomStore.getState().syncEditSeq
      useWishBloomStore.getState().setRecipientName('Same Draft Edit 2')
      useWishBloomStore.getState().markCloudSynced({
        draftId: '675000000000000000000555',
        creationId: cid,
        revision: 1,
        syncedEditSeq: seq1,
      })
      expect(useWishBloomStore.getState().draftId).toBe('675000000000000000000555')
      expect(useWishBloomStore.getState().isDirtyForCloudSync).toBe(true)
    })

    it('preserves unsaved local content on 404/409 and sends explicit draftId/creationId on Save-and-Sign-Out', async () => {
      const authSession = makeSession({ id: 'user-modal', provider: 'credentials', name: 'Ava' })
      const scope = hashAccountScope('credentials', 'user-modal')
      await syncClientDraftScope({
        nextScope: scope,
        resetInMemoryStore: () => useWishBloomStore.getState().resetStore(),
      })

      let sentSignOutBody: Record<string, unknown> | null = null
      globalThis.fetch = jest.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        sentSignOutBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            success: true,
            draft: {
              id: '675000000000000000000888',
              creationId: 'cr_targeted_draft',
              revision: 3,
            },
          }),
          { status: 200 }
        )
      }) as unknown as typeof fetch

      clientSessionState = { status: 'authenticated', data: authSession }
      const runModals = () => DraftTransitionModals()
      rerenderCurrent(runModals)

      useWishBloomStore.getState().loadDraftSnapshot({
        draftId: '675000000000000000000888',
        creationId: 'cr_targeted_draft',
        cloudRevision: 2,
        recipientName: 'Targeted Before Edit',
        markDirty: false,
      })
      useWishBloomStore.getState().setRecipientName('Targeted Unsynced SignOut Edit')

      const onConfirmLogout = jest.fn(async () => {})
      expect(requestProtectedSignOut(onConfirmLogout)).toBe(true)

      const signOutDialog = rerenderCurrent(runModals) as React.ReactElement
      const saveAndContinueBtn = findTestIdProps(signOutDialog, 'signout-save-and-continue')
      expect(saveAndContinueBtn).toBeTruthy()

      await (saveAndContinueBtn!.onClick as () => Promise<void>)()
      expect(sentSignOutBody).toMatchObject({
        draftId: '675000000000000000000888',
        creationId: 'cr_targeted_draft',
        expectedRevision: 2,
      })
      expect(onConfirmLogout).toHaveBeenCalledTimes(1)

      // Anonymous guest transfer staging always clears draftId and allocates fresh creationId
      useWishBloomStore.getState().loadDraftSnapshot({
        draftId: null,
        creationId: 'cr_guest_orig',
        recipientName: 'Guest Transfer Book',
        createdBy: { id: 'g1', name: 'Guest', email: 'guest-pii@example.com' },
        markDirty: true,
      })
      const proceedSignIn = jest.fn()
      expect(requestIntentionalAnonymousSignIn(proceedSignIn)).toBe(true)
      const anonDialog = rerenderCurrent(runModals) as React.ReactElement
      const bringBtn = findTestIdProps(anonDialog, 'signin-transfer-draft-btn')
      expect(bringBtn).toBeTruthy()
      ;(bringBtn!.onClick as () => void)()
      expect(proceedSignIn).toHaveBeenCalledTimes(1)

      const staged = peekAnonymousDraftTransfer<{
        draftId?: string | null
        creationId?: string
        cloudRevision?: number
        createdBy?: { email?: string }
      }>()
      expect(staged?.data.draftId).toBeNull()
      expect(staged?.data.cloudRevision).toBe(0)
      expect(staged?.data.creationId).toBeTruthy()
      expect(staged?.data.creationId).not.toBe('cr_guest_orig')
      expect(staged?.data.createdBy?.email).toBeUndefined()
    })

    it('enters conflict state on 404 without losing edits and supports explicit detach via Save as New Draft', async () => {
      globalThis.fetch = jest.fn(async () =>
        new Response(
          JSON.stringify({
            success: false,
            code: 'DRAFT_NOT_FOUND',
            error: 'Draft no longer exists.',
          }),
          { status: 404 }
        )
      ) as unknown as typeof fetch

      const authSession = makeSession({ id: 'user-conflict', provider: 'google', name: 'Ava' })
      clientSessionState = { status: 'authenticated', data: authSession }

      const flushHook = async () => {
        rerenderCurrent(() => useAutoSave())
        await jest.advanceTimersByTimeAsync(0)
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
        return rerenderCurrent(() => useAutoSave())!
      }

      await flushHook()
      useWishBloomStore.getState().loadDraftSnapshot({
        draftId: '675000000000000000000888',
        creationId: 'cr_deleted_draft',
        cloudRevision: 2,
        recipientName: 'Keep My Unsaved Text',
        markDirty: true,
      })

      rerenderCurrent(() => useAutoSave())
      await jest.advanceTimersByTimeAsync(2100)
      for (let i = 0; i < 6; i += 1) await Promise.resolve()

      const hookResult = rerenderCurrent(() => useAutoSave())!
      expect(hookResult.syncStatus).toBe('conflict')
      expect(hookResult.syncError).toContain('Draft no longer exists')
      expect(useWishBloomStore.getState().isDirtyForCloudSync).toBe(true)
      expect(useWishBloomStore.getState().recipientName).toBe('Keep My Unsaved Text')
      expect(useWishBloomStore.getState().draftId).toBe('675000000000000000000888')

      hookResult.saveAsNewDraft()
      expect(useWishBloomStore.getState().draftId).toBeNull()
      expect(useWishBloomStore.getState().creationId).not.toBe('cr_deleted_draft')
      expect(useWishBloomStore.getState().recipientName).toBe('Keep My Unsaved Text')
      expect(useWishBloomStore.getState().isDirtyForCloudSync).toBe(true)
    })
  })

  describe('3. Dashboard DraftsSection self-abort fix & scope coordinator lifecycle', () => {
    it('coalesces concurrent same-scope syncClientDraftScope calls without self-aborting fetches', async () => {
      const acctScope = hashAccountScope('credentials', 'sync-user')
      const controller = new AbortController()
      registerActiveRequestAbort(controller)
      let resetCalls = 0
      let rehydrateCalls = 0

      const syncPromiseA = syncClientDraftScope({
        nextScope: acctScope,
        resetInMemoryStore: () => {
          resetCalls += 1
          useWishBloomStore.getState().resetStore()
        },
        rehydrateStore: async () => {
          rehydrateCalls += 1
          await Promise.resolve()
        },
      })
      const syncPromiseB = syncClientDraftScope({
        nextScope: acctScope,
        resetInMemoryStore: () => {
          resetCalls += 1
          useWishBloomStore.getState().resetStore()
        },
        rehydrateStore: async () => {
          rehydrateCalls += 1
          await Promise.resolve()
        },
      })

      await Promise.all([syncPromiseA, syncPromiseB])
      expect(resetCalls).toBe(1)
      expect(rehydrateCalls).toBe(1)
      expect(isHydratedScopeReady(acctScope)).toBe(true)
      expect(getActiveStorageScope()).toBe(acctScope)
      // Pre-transition fetch controller WAS aborted once for the initial transition,
      // while subsequent same-scope DraftsSection registrations never self-abort:
      expect(controller.signal.aborted).toBe(true)

      const postSyncController = new AbortController()
      registerActiveRequestAbort(postSyncController)
      await syncClientDraftScope({
        nextScope: acctScope,
        resetInMemoryStore: () => {
          resetCalls += 1
        },
        rehydrateStore: async () => {
          rehydrateCalls += 1
        },
      })
      expect(postSyncController.signal.aborted).toBe(false)
      expect(resetCalls).toBe(1)
      expect(rehydrateCalls).toBe(1)
    })

    it('loads DraftsSection cleanly after sign-out and sign-in, supports retry on error, and clears cards on account switch', async () => {
      const authSession = makeSession({ id: 'dash-user-1', provider: 'credentials', name: 'Nora' })
      const ownerKey = 'credentials:dash-user-1'
      const acctScope = hashAccountScope('credentials', 'dash-user-1')
      serverSession = authSession

      draftDocs.push({
        _id: new mongoose.Types.ObjectId('675000000000000000000777'),
        userId: ownerKey,
        ownership: {
          type: 'authenticated',
          ownerKey,
          provider: 'credentials',
          accountId: 'dash-user-1',
          verifiedAt: new Date(),
        },
        creationId: 'cr_dash_draft',
        revision: 2,
        step: 3,
        progress: 50,
        payload: { recipientName: 'Restored Post-Signout Draft' },
        lastUpdated: new Date('2026-04-01T00:00:00Z'),
        expiresAt: new Date('2099-01-01T00:00:00Z'),
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      })

      resetClientDraftsForSignOut(() => useWishBloomStore.getState().resetStore())
      expect(getActiveStorageScope()).toBe('anonymous')

      let fetchAttempt = 0
      globalThis.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
        fetchAttempt += 1
        expect(String(url)).toBe('/api/drafts')
        expect(init?.signal?.aborted).toBe(false)
        expect((init?.headers as Record<string, string>)?.[ACCOUNT_SCOPE_HEADER]).toBe(acctScope)
        if (fetchAttempt === 1) {
          throw new Error('Transient network drop')
        }
        return listDraftsApi(
          makeHttpRequest('/api/drafts', { headers: init?.headers as Record<string, string> })
        )
      }) as unknown as typeof fetch

      clientSessionState = { status: 'authenticated', data: authSession }
      const runDraftsHook = () => DraftsSection()

      // First mount fails with network error -> settles loading=false & shows Retry error UI
      let tree = rerenderCurrent(runDraftsHook) as React.ReactElement
      await jest.advanceTimersByTimeAsync(0)
      for (let i = 0; i < 8; i += 1) await Promise.resolve()
      tree = rerenderCurrent(runDraftsHook) as React.ReactElement

      const errorHtml = renderToStaticMarkup(tree)
      expect(errorHtml).not.toContain('Loading drafts...')
      expect(errorHtml).toContain('drafts-error-state')
      expect(errorHtml).toContain('retry-drafts-btn')

      const retryProps = findTestIdProps(tree, 'retry-drafts-btn')
      expect(retryProps).toBeTruthy()
      ;(retryProps!.onClick as () => void)()

      tree = rerenderCurrent(runDraftsHook) as React.ReactElement
      await jest.advanceTimersByTimeAsync(0)
      for (let i = 0; i < 8; i += 1) await Promise.resolve()
      tree = rerenderCurrent(runDraftsHook) as React.ReactElement

      const loadedHtml = renderToStaticMarkup(tree)
      expect(loadedHtml).not.toContain('Loading drafts...')
      expect(loadedHtml).toContain('Restored Post-Signout Draft')
      expect(loadedHtml).toContain('Resume Painting')

      // Account switch to empty account immediately clears stale cards and displays empty state
      const emptyAuth = makeSession({ id: 'dash-user-2', provider: 'google', name: 'Leo' })
      serverSession = emptyAuth
      clientSessionState = { status: 'authenticated', data: emptyAuth }
      globalThis.fetch = jest.fn(async (_url: string | URL | Request, init?: RequestInit) =>
        listDraftsApi(
          makeHttpRequest('/api/drafts', { headers: init?.headers as Record<string, string> })
        )
      ) as unknown as typeof fetch

      tree = rerenderCurrent(runDraftsHook) as React.ReactElement
      const transitioningHtml = renderToStaticMarkup(tree)
      expect(transitioningHtml).not.toContain('Restored Post-Signout Draft')

      await jest.advanceTimersByTimeAsync(0)
      for (let i = 0; i < 8; i += 1) await Promise.resolve()
      tree = rerenderCurrent(runDraftsHook) as React.ReactElement

      const emptyHtml = renderToStaticMarkup(tree)
      expect(emptyHtml).toContain('drafts-empty-state')
      expect(emptyHtml).not.toContain('Restored Post-Signout Draft')
    })

    it('suppresses same-tab BroadcastChannel loopback during sign-out while honoring remote tab invalidations', () => {
      const channels: Array<{
        listeners: Array<(ev: MessageEvent) => void>
        postMessage: (msg: unknown) => void
        close: () => void
        addEventListener: (type: string, fn: (ev: MessageEvent) => void) => void
        removeEventListener: (type: string, fn: (ev: MessageEvent) => void) => void
      }> = []

      class FakeBroadcastChannel {
        listeners: Array<(ev: MessageEvent) => void> = []
        constructor() {
          channels.push(this)
        }
        postMessage(msg: unknown) {
          for (const ch of channels) {
            if (ch === this) continue
            for (const fn of ch.listeners) {
              fn({ data: msg } as MessageEvent)
            }
          }
        }
        close() {}
        addEventListener(_type: string, fn: (ev: MessageEvent) => void) {
          this.listeners.push(fn)
        }
        removeEventListener(_type: string, fn: (ev: MessageEvent) => void) {
          this.listeners = this.listeners.filter((f) => f !== fn)
        }
      }

      const prevBC = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel
      Object.defineProperty(globalThis, 'BroadcastChannel', {
        configurable: true,
        writable: true,
        value: FakeBroadcastChannel,
      })

      try {
        const events: string[] = []
        const unsubscribe = subscribeCrossTabScopeInvalidation((type) => events.push(type))

        // Same-tab sign-out broadcast must NOT loop back into same-tab Providers/session update()
        broadcastScopeInvalidation('sign-out')
        expect(events).toEqual([])

        // Remote tab broadcast (no matching senderId) MUST trigger listener
        const remoteChannel = new FakeBroadcastChannel()
        remoteChannel.postMessage({ type: 'sign-out', ts: Date.now(), senderId: 'tab-remote-other' })
        expect(events).toEqual(['sign-out'])

        unsubscribe()
      } finally {
        Object.defineProperty(globalThis, 'BroadcastChannel', {
          configurable: true,
          writable: true,
          value: prevBC,
        })
      }
    })

    it('keeps newer local edits dirty when server returns 409 currentDraft metadata or 200 idempotent replay mid-edit', async () => {
      const authSession = makeSession({ id: 'user-race-client', provider: 'credentials', name: 'Eva' })
      clientSessionState = { status: 'authenticated', data: authSession }

      let callNum = 0
      let resolveSecondFetch!: (res: Response) => void
      globalThis.fetch = jest.fn(() => {
        callNum += 1
        if (callNum === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                success: false,
                code: 'DRAFT_CONFLICT',
                error: 'Conflict with existing creation.',
                currentDraft: {
                  id: '675000000000000000000901',
                  creationId: 'cr_client_race_1',
                  revision: 2,
                },
              }),
              { status: 409 }
            )
          )
        }
        return new Promise<Response>((resolve) => {
          resolveSecondFetch = resolve
        })
      }) as unknown as typeof fetch

      const flushHook = async () => {
        rerenderCurrent(() => useAutoSave())
        await jest.advanceTimersByTimeAsync(0)
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
        return rerenderCurrent(() => useAutoSave())!
      }

      await flushHook()
      useWishBloomStore.getState().loadDraftSnapshot({
        draftId: null,
        creationId: 'cr_client_race_1',
        cloudRevision: 0,
        recipientName: 'Divergent Initial Edit',
        markDirty: true,
      })

      rerenderCurrent(() => useAutoSave())
      await jest.advanceTimersByTimeAsync(2100)
      for (let i = 0; i < 6; i += 1) await Promise.resolve()

      const conflictHook = rerenderCurrent(() => useAutoSave())!
      expect(conflictHook.syncStatus).toBe('conflict')
      expect(useWishBloomStore.getState().draftId).toBeNull()
      expect(useWishBloomStore.getState().isDirtyForCloudSync).toBe(true)
      expect(useWishBloomStore.getState().localChangesPendingSync).toBe(true)
      expect(useWishBloomStore.getState().recipientName).toBe('Divergent Initial Edit')

      // Now simulate detach -> new initial creation -> newer edit before response arrives -> 200 idempotent response
      conflictHook.saveAsNewDraft()
      const freshCid = useWishBloomStore.getState().creationId
      rerenderCurrent(() => useAutoSave())
      await jest.advanceTimersByTimeAsync(2100)
      expect(callNum).toBe(2)

      // Bump syncEditSeq on the SAME draft without triggering abort (direct edit marker check)
      const beforeEditState = useWishBloomStore.getState()
      useWishBloomStore.setState({
        recipientName: 'Unsynced Newer Edit Mid-Flight',
        syncEditSeq: beforeEditState.syncEditSeq + 1,
        isDirtyForCloudSync: true,
        localChangesPendingSync: true,
      })

      resolveSecondFetch({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          idempotentReplay: true,
          draft: {
            id: '675000000000000000000902',
            creationId: freshCid,
            revision: 1,
          },
        }),
      } as unknown as Response)
      await jest.advanceTimersByTimeAsync(0)
      for (let i = 0; i < 8; i += 1) await Promise.resolve()

      const postReplayHook = rerenderCurrent(() => useAutoSave())!
      expect(useWishBloomStore.getState().draftId).toBe('675000000000000000000902')
      expect(useWishBloomStore.getState().isDirtyForCloudSync).toBe(true)
      expect(useWishBloomStore.getState().localChangesPendingSync).toBe(true)
      expect(postReplayHook.syncStatus).not.toBe('synced')
    })

    it('keeps SignInPage submit disabled before hydration and while NextAuth session status is loading', () => {
      // Pre-hydration SSR snapshot keeps data-ready="false" even when session isn't loading
      simulateServerSnapshot = true
      clientSessionState = { status: 'unauthenticated', data: null }
      const ssrTree = SignInPage() as React.ReactElement
      const ssrHtml = renderToStaticMarkup(ssrTree)
      expect(ssrHtml).toContain('data-ready="false"')
      expect(findTestIdProps(ssrTree, 'signin-form')?.['data-ready']).toBe('false')

      // Hydrated client while session is still loading -> remains not ready
      simulateServerSnapshot = false
      clientSessionState = { status: 'loading', data: null }
      resetReactHarness()
      const loadingTree = rerenderCurrent(() => SignInPage()) as React.ReactElement
      expect(findTestIdProps(loadingTree, 'signin-form')?.['data-ready']).toBe('false')

      // Transition session to unauthenticated -> ready flips true cleanly
      clientSessionState = { status: 'unauthenticated', data: null }
      const readyTree = rerenderCurrent(() => SignInPage()) as React.ReactElement
      expect(findTestIdProps(readyTree, 'signin-form')?.['data-ready']).toBe('true')
    })
  })
})
