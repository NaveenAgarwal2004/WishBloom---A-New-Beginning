import type { StateStorage } from 'zustand/middleware'

export const LEGACY_STORAGE_KEY = 'wishbloom-storage'
export const LEGACY_DRAFT_KEY = 'wishbloom-draft'

export const SCOPED_STORAGE_PREFIX = 'wishbloom-storage'
export const SCOPED_DRAFT_PREFIX = 'wishbloom-draft'

export type AuthProviderNamespace = 'google' | 'credentials'
export type SessionAuthStatus = 'loading' | 'authenticated' | 'unauthenticated'

export type StorageScope = 'loading' | 'ambiguous' | 'anonymous' | `acct_${string}`
export type WritableStorageScope = 'anonymous' | `acct_${string}`

export interface SessionScopeUser {
  id?: string | null
  provider?: string | null
  email?: string | null
  name?: string | null
}

export interface SessionScopeInput {
  user?: SessionScopeUser | null
}

/**
 * Privacy-safe recovery notice explaining local draft isolation guarantees
 * without ever using unverified email addresses or exposing prior users' data.
 */
export const LOCAL_DRAFT_RECOVERY_NOTICE =
  'Saved local drafts are isolated to your active verified sign-in account on this browser. Pre-update unscoped browser drafts are never auto-loaded into signed-in accounts; recover synced cloud drafts from your Dashboard.'

function mix32(seed: number, input: string): number {
  let hash = seed >>> 0
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
    hash ^= hash >>> 13
    hash = Math.imul(hash, 0x85ebca6b)
  }
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return hash >>> 0
}

/**
 * Derive an opaque, deterministic, non-PII storage scope token from a server-verified
 * `(provider, accountId)` pair. Never derives identity from unverified email addresses
 * and never embeds raw account IDs or email addresses in localStorage keys.
 */
export function hashAccountScope(
  provider: AuthProviderNamespace,
  accountId: string
): `acct_${string}` {
  const canonical = `${provider.length}:${provider}:${accountId.length}:${accountId}`
  const h1 = mix32(0x811c9dc5, canonical).toString(16).padStart(8, '0')
  const h2 = mix32(0x9e3779b9, `${canonical}:s2`).toString(16).padStart(8, '0')
  const h3 = mix32(0x243f6a88, `${canonical}:s3`).toString(16).padStart(8, '0')
  const h4 = mix32(0xb7e15162, `${canonical}:s4`).toString(16).padStart(8, '0')
  return `acct_${h1}${h2}${h3}${h4}`
}

/**
 * Resolve the browser-local draft partition from a NextAuth session + status.
 *
 * Fail-closed rules:
 * - While `status === 'loading'`, return `'loading'` (never read or write storage).
 * - If authenticated with missing `id` or unknown/missing `provider`, return `'ambiguous'`
 *   (never fall back to `'anonymous'`, never trust `email` as ownership proof).
 * - When clearly unauthenticated (`status !== 'authenticated'` and `!session?.user`),
 *   return `'anonymous'`.
 */
export function resolveSessionStorageScope(
  session: SessionScopeInput | null | undefined,
  status?: SessionAuthStatus
): StorageScope {
  if (status === 'loading') {
    return 'loading'
  }

  const user = session?.user
  if (!user) {
    return status === 'authenticated' ? 'ambiguous' : 'anonymous'
  }

  const accountId = typeof user.id === 'string' ? user.id.trim() : ''
  const provider =
    user.provider === 'google' || user.provider === 'credentials' ? user.provider : null

  if (!accountId || !provider) {
    return 'ambiguous'
  }

  return hashAccountScope(provider, accountId)
}

export function isWritableScope(scope: StorageScope): scope is WritableStorageScope {
  return scope === 'anonymous' || scope.startsWith('acct_')
}

export function getScopedStorageKey(scope: StorageScope): string | null {
  if (scope === 'anonymous') return `${SCOPED_STORAGE_PREFIX}::anon`
  if (scope.startsWith('acct_')) return `${SCOPED_STORAGE_PREFIX}::${scope}`
  return null
}

export function getScopedDraftKey(scope: StorageScope): string | null {
  if (scope === 'anonymous') return `${SCOPED_DRAFT_PREFIX}::anon`
  if (scope.startsWith('acct_')) return `${SCOPED_DRAFT_PREFIX}::${scope}`
  return null
}

export function isBrowserStorageAvailable(storage?: Pick<Storage, 'setItem' | 'removeItem'>): boolean {
  if (typeof window === 'undefined' && !storage) return false
  const target = storage ?? window.localStorage
  try {
    const probeKey = '__wishbloom_storage_probe__'
    target.setItem(probeKey, '1')
    target.removeItem(probeKey)
    return true
  } catch {
    return false
  }
}

function stripPiiFromContributor(contributor: unknown): Record<string, unknown> | undefined {
  if (!contributor || typeof contributor !== 'object') return undefined
  const source = contributor as Record<string, unknown>
  const sanitized: Record<string, unknown> = {}

  if (typeof source.name === 'string') {
    sanitized.name = source.name
  }
  if (typeof source.contributionCount === 'number') {
    sanitized.contributionCount = source.contributionCount
  }

  return sanitized
}

/**
 * Strip unnecessary personal data (emails and raw persistent user IDs) before
 * persisting draft/store snapshots into browser localStorage.
 */
export function sanitizeDraftForLocalStorage<T>(input: T): T {
  if (!input || typeof input !== 'object') {
    return input
  }

  const raw = input as Record<string, unknown>
  const clone: Record<string, unknown> = { ...raw }

  if ('createdBy' in raw && raw.createdBy && typeof raw.createdBy === 'object') {
    clone.createdBy = stripPiiFromContributor(raw.createdBy) ?? {
      name: '',
      contributionCount: 1,
    }
  }

  if (Array.isArray(raw.memories)) {
    clone.memories = raw.memories.map((item) => {
      if (!item || typeof item !== 'object') return item
      const mem = item as Record<string, unknown>
      if (!mem.contributor || typeof mem.contributor !== 'object') return mem
      return {
        ...mem,
        contributor: stripPiiFromContributor(mem.contributor) ?? {
          name: '',
          contributionCount: 1,
        },
      }
    })
  }

  if (Array.isArray(raw.messages)) {
    clone.messages = raw.messages.map((item) => {
      if (!item || typeof item !== 'object') return item
      const msg = item as Record<string, unknown>
      if (!msg.contributor || typeof msg.contributor !== 'object') return msg
      return {
        ...msg,
        contributor: stripPiiFromContributor(msg.contributor) ?? {
          name: '',
          contributionCount: 1,
        },
      }
    })
  }

  return clone as T
}

function sanitizeSerializedZustandPayload(serializedValue: string): string {
  try {
    const parsed = JSON.parse(serializedValue) as { state?: unknown; version?: number }
    if (parsed && typeof parsed === 'object' && 'state' in parsed && parsed.state) {
      return JSON.stringify({
        ...parsed,
        state: sanitizeDraftForLocalStorage(parsed.state),
      })
    }
    return serializedValue
  } catch {
    return serializedValue
  }
}

/**
 * Check without parsing/exposing contents whether pre-R2 unscoped keys exist on this browser.
 */
export function hasLegacyUnscopedDraft(storage?: Pick<Storage, 'getItem'>): boolean {
  const target =
    storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
  if (!target) return false
  try {
    return Boolean(target.getItem(LEGACY_DRAFT_KEY) || target.getItem(LEGACY_STORAGE_KEY))
  } catch {
    return false
  }
}

/**
 * Purge all browser-local draft & persisted wizard storage entries on explicit sign-out
 * (including anonymous, account-scoped, and legacy unscoped keys) so another user on a
 * shared browser cannot inspect or restore prior local draft content.
 */
export function clearLocalDraftsOnSignOut(
  storage?: Pick<Storage, 'length' | 'key' | 'removeItem'>
): string[] {
  const target =
    storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
  if (!target) return []

  const removed: string[] = []
  try {
    const keysToDelete: string[] = []
    for (let i = 0; i < target.length; i++) {
      const key = target.key(i)
      if (!key) continue
      if (
        key === LEGACY_STORAGE_KEY ||
        key === LEGACY_DRAFT_KEY ||
        key.startsWith(`${SCOPED_STORAGE_PREFIX}::`) ||
        key.startsWith(`${SCOPED_DRAFT_PREFIX}::`)
      ) {
        keysToDelete.push(key)
      }
    }

    for (const key of keysToDelete) {
      target.removeItem(key)
      removed.push(key)
    }
  } catch {
    // Restricted storage contexts must not block sign-out
  }

  return removed
}

let activeStorageScope: StorageScope = 'loading'
let hydratedScope: StorageScope | null = null
let scopeRevision = 0
const scopeListeners = new Set<() => void>()

function emitScopeChange(): void {
  scopeRevision += 1
  for (const listener of scopeListeners) {
    listener()
  }
}

export function getActiveStorageScope(): StorageScope {
  return activeStorageScope
}

export function getHydratedStorageScope(): StorageScope | null {
  return hydratedScope
}

export function getStorageScopeRevision(): number {
  return scopeRevision
}

export function setActiveStorageScope(nextScope: StorageScope): void {
  activeStorageScope = nextScope
  if (nextScope === 'loading' || nextScope === 'ambiguous') {
    hydratedScope = null
  }
  emitScopeChange()
}

export function subscribeActiveStorageScope(listener: () => void): () => void {
  scopeListeners.add(listener)
  return () => {
    scopeListeners.delete(listener)
  }
}

export interface SyncClientDraftScopeOptions {
  nextScope: StorageScope
  resetInMemoryStore: () => void
  rehydrateStore?: () => void | Promise<void>
}

/**
 * Safely transition client-side Zustand state between auth/account scopes without:
 * 1) leaking Account A's in-memory state into Account B, anonymous, or ambiguous sessions;
 * 2) overwriting Account A's stored localStorage partition with blank reset state.
 */
export async function syncClientDraftScope({
  nextScope,
  resetInMemoryStore,
  rehydrateStore,
}: SyncClientDraftScopeOptions): Promise<{ transitioned: boolean; scope: StorageScope }> {
  if (nextScope === 'loading') {
    return { transitioned: false, scope: activeStorageScope }
  }

  if (activeStorageScope === nextScope && hydratedScope === nextScope) {
    return { transitioned: false, scope: nextScope }
  }

  // Suspend storage writes first so resetting in-memory store does NOT overwrite
  // either the previous account's partition or the target account's partition.
  activeStorageScope = 'loading'
  hydratedScope = null
  resetInMemoryStore()

  activeStorageScope = nextScope
  if (isWritableScope(nextScope) && rehydrateStore) {
    hydratedScope = nextScope
    await rehydrateStore()
  } else {
    hydratedScope = nextScope
  }

  emitScopeChange()
  return { transitioned: true, scope: nextScope }
}

/**
 * Execute an explicit sign-out reset cleanly without wiping persisted data via persist side-effects
 * before removing all local draft partitions.
 */
export function resetClientDraftsForSignOut(resetInMemoryStore: () => void): string[] {
  activeStorageScope = 'loading'
  hydratedScope = null
  resetInMemoryStore()

  const removed = clearLocalDraftsOnSignOut()
  activeStorageScope = 'anonymous'
  hydratedScope = 'anonymous'
  emitScopeChange()
  return removed
}

/**
 * Test-only / cleanup helper to reset module-level scope pointers between isolated unit tests.
 */
export function resetStorageScopeCoordinatorForTesting(initialScope: StorageScope = 'loading'): void {
  activeStorageScope = initialScope
  hydratedScope = null
  scopeRevision = 0
}

/**
 * Zustand StateStorage implementation partitioned by the active verified scope.
 */
export function createScopedZustandStorage(storageOverride?: Storage): StateStorage {
  const resolveStorage = (): Storage | null => {
    if (storageOverride) return storageOverride
    if (typeof window === 'undefined') return null
    return isBrowserStorageAvailable(window.localStorage) ? window.localStorage : null
  }

  return {
    getItem: () => {
      const storage = resolveStorage()
      const scopedKey = getScopedStorageKey(activeStorageScope)
      if (!storage || !scopedKey) return null
      try {
        return storage.getItem(scopedKey)
      } catch {
        return null
      }
    },
    setItem: (_name, value) => {
      const storage = resolveStorage()
      const scopedKey = getScopedStorageKey(activeStorageScope)
      if (!storage || !scopedKey) return
      try {
        storage.setItem(scopedKey, sanitizeSerializedZustandPayload(value))
      } catch {
        // Ignore quota / restricted-storage errors
      }
    },
    removeItem: () => {
      const storage = resolveStorage()
      const scopedKey = getScopedStorageKey(activeStorageScope)
      if (!storage || !scopedKey) return
      try {
        storage.removeItem(scopedKey)
      } catch {
        // Ignore restricted-storage errors
      }
    },
  }
}
