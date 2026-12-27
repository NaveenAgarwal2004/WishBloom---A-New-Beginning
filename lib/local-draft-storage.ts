import type { StateStorage } from 'zustand/middleware'

export const LEGACY_STORAGE_KEY = 'wishbloom-storage'
export const LEGACY_DRAFT_KEY = 'wishbloom-draft'

export const SCOPED_STORAGE_PREFIX = 'wishbloom-storage'
export const SCOPED_DRAFT_PREFIX = 'wishbloom-draft'
export const ANONYMOUS_HANDOFF_SESSION_KEY = 'wishbloom-pending-auth-transfer'
export const AUTH_VERIFICATION_STATE_KEY = 'wishbloom-auth-verification-state'
export const ACCOUNT_SCOPE_HEADER = 'x-wishbloom-account-scope'

export type AuthVerificationMarker = 'active' | 'unverified'

const OPAQUE_CONTRIBUTOR_ID_REGEX = /^contrib_[a-f0-9]{16}$/
export const DRAFT_CREATION_ID_REGEX = /^[a-zA-Z0-9_-]{6,64}$/
export const ANONYMOUS_PUBLISH_CAPABILITY_REGEX = /^ap_[a-f0-9]{48,96}$/
const CROSS_TAB_CHANNEL_NAME = 'wishbloom-auth-sync'
const AUTH_SYNC_SIGNAL_KEY = 'wishbloom-auth-sync-signal'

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
  authError?: string | null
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

function getSecureRandomBytes(byteLength: number): Uint8Array {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    const err = new Error(
      'Secure random number generation is unavailable in this browser environment. Your draft remains saved; please use an updated browser or reload.'
    )
    err.name = 'CryptoUnavailableError'
    throw err
  }
  const bytes = new Uint8Array(byteLength)
  cryptoObj.getRandomValues(bytes)
  return bytes
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Generate a random non-PII per-draft salt using CSPRNG only.
 * Fails closed without Date.now()/Math.random() fallbacks if secure randomness is unavailable.
 */
export function createDraftPresentationSalt(): string {
  return bytesToHex(getSecureRandomBytes(12))
}

/**
 * Generate a stable, opaque, non-PII client creation ID (`cr_<48hex>`, 192-bit CSPRNG)
 * so initial autosaves, retries, direct publishes, and draft publishes share one
 * collision-resistant logical identity without leaking user identifiers.
 * Fails closed without Date.now()/Math.random() fallbacks if secure randomness is unavailable.
 */
export function createDraftCreationId(): string {
  return `cr_${bytesToHex(getSecureRandomBytes(24))}`
}

/**
 * Generate a 256-bit CSPRNG anonymous publication capability (`ap_<64hex>`)
 * binding anonymous publication idempotency strictly to the originating browser
 * session without using IP addresses, emails, or predictable identifiers.
 * Fails closed without Date.now()/Math.random() fallbacks if secure randomness is unavailable.
 */
export function createAnonymousPublishCapability(): string {
  return `ap_${bytesToHex(getSecureRandomBytes(32))}`
}

/**
 * Derive a deterministic, non-PII, draft-scoped presentation contributor ID.
 * Preserves grouping among memories/messages sharing the same raw contributor ID
 * without persisting session user IDs or email addresses, and stays idempotent
 * once already encoded (`contrib_<16hex>`).
 */
export function toOpaqueDraftContributorId(
  rawId: unknown,
  presentationSalt: string
): string | undefined {
  if (typeof rawId !== 'string') return undefined
  const trimmed = rawId.trim()
  if (!trimmed) return undefined

  if (OPAQUE_CONTRIBUTOR_ID_REGEX.test(trimmed)) {
    return trimmed
  }

  const salt = presentationSalt.trim()
  if (!salt) {
    // Never fall back to a shared static salt (prevents predictable cross-draft correlation)
    return undefined
  }
  const canonical = `${salt.length}:${salt}:${trimmed.length}:${trimmed}`
  const h1 = mix32(0x517cc1b7, canonical).toString(16).padStart(8, '0')
  const h2 = mix32(0x27220a95, `${canonical}:c2`).toString(16).padStart(8, '0')
  return `contrib_${h1}${h2}`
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
 */
export function resolveSessionStorageScope(
  session: SessionScopeInput | null | undefined,
  status?: SessionAuthStatus
): StorageScope {
  if (status === 'loading') {
    return 'loading'
  }

  if (typeof session?.authError === 'string' && session.authError.trim().length > 0) {
    return 'ambiguous'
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

export function isBrowserStorageAvailable(
  storage?: Pick<Storage, 'setItem' | 'removeItem'>
): boolean {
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

function stripPiiFromContributor(
  contributor: unknown,
  presentationSalt: string
): Record<string, unknown> | undefined {
  if (!contributor || typeof contributor !== 'object') return undefined
  const source = contributor as Record<string, unknown>
  const sanitized: Record<string, unknown> = {}

  const opaqueId = toOpaqueDraftContributorId(source.id, presentationSalt)
  if (opaqueId) {
    sanitized.id = opaqueId
  }
  if (typeof source.name === 'string') {
    sanitized.name = source.name
  }
  if (typeof source.contributionCount === 'number') {
    sanitized.contributionCount = source.contributionCount
  }

  return sanitized
}

/**
 * Strip unnecessary personal data (emails and raw auth user IDs) before persisting
 * draft/store snapshots while preserving stable draft-specific opaque contributor IDs.
 */
export function sanitizeDraftForLocalStorage<T>(input: T): T {
  if (!input || typeof input !== 'object') {
    return input
  }

  const raw = input as Record<string, unknown>
  const clone: Record<string, unknown> = { ...raw }
  if ('draftId' in raw) {
    clone.draftId =
      typeof raw.draftId === 'string' && raw.draftId.trim() ? raw.draftId.trim() : null
  }
  if ('creationId' in raw) {
    if (typeof raw.creationId === 'string' && DRAFT_CREATION_ID_REGEX.test(raw.creationId.trim())) {
      clone.creationId = raw.creationId.trim()
    } else {
      try {
        clone.creationId = createDraftCreationId()
      } catch {
        // Never invent an insecure fallback ID or crash local storage persistence
        clone.creationId = ''
      }
    }
  }
  if ('cloudRevision' in raw) {
    clone.cloudRevision =
      typeof raw.cloudRevision === 'number' && Number.isFinite(raw.cloudRevision) && raw.cloudRevision >= 0
        ? Math.floor(raw.cloudRevision)
        : 0
  }
  let existingSalt =
    typeof raw.presentationSalt === 'string' && raw.presentationSalt.trim()
      ? raw.presentationSalt.trim()
      : ''
  if (!existingSalt) {
    try {
      existingSalt = createDraftPresentationSalt()
    } catch {
      existingSalt = ''
    }
  }
  clone.presentationSalt = existingSalt

  if ('createdBy' in raw && raw.createdBy && typeof raw.createdBy === 'object') {
    clone.createdBy = stripPiiFromContributor(raw.createdBy, existingSalt) ?? {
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
        contributor: stripPiiFromContributor(mem.contributor, existingSalt) ?? {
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
        contributor: stripPiiFromContributor(msg.contributor, existingSalt) ?? {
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

export interface DraftContentPresenceInput {
  recipientName?: string
  introMessage?: string
  memories?: unknown[]
  messages?: unknown[]
  isDirtyForCloudSync?: boolean
  localChangesPendingSync?: boolean
}

export function hasMeaningfulDraftContent(state: DraftContentPresenceInput): boolean {
  return Boolean(
    state.recipientName?.trim() ||
      state.introMessage?.trim() ||
      (Array.isArray(state.memories) && state.memories.length > 0) ||
      (Array.isArray(state.messages) && state.messages.length > 0)
  )
}

export function hasPendingUnsyncedWork(state: DraftContentPresenceInput): boolean {
  return (
    hasMeaningfulDraftContent(state) &&
    Boolean(state.isDirtyForCloudSync || state.localChangesPendingSync)
  )
}

/**
 * Single-tab intentional anonymous-to-authenticated draft transfer helpers.
 * Uses sessionStorage (never cross-tab or cross-session localStorage) and only when
 * an anonymous creator explicitly chooses to bring in-progress work into sign-in.
 */
export function stageAnonymousDraftTransfer<T extends object>(
  snapshot: T,
  storage?: Pick<Storage, 'setItem'>
): boolean {
  const target =
    storage ?? (typeof window !== 'undefined' ? window.sessionStorage : undefined)
  if (!target) return false
  try {
    const sanitized = sanitizeDraftForLocalStorage(snapshot)
    target.setItem(
      ANONYMOUS_HANDOFF_SESSION_KEY,
      JSON.stringify({
        stagedAt: new Date().toISOString(),
        data: sanitized,
      })
    )
    return true
  } catch {
    return false
  }
}

export function peekAnonymousDraftTransfer<T = Record<string, unknown>>(
  storage?: Pick<Storage, 'getItem'>
): { stagedAt: string; data: T } | null {
  const target =
    storage ?? (typeof window !== 'undefined' ? window.sessionStorage : undefined)
  if (!target) return null
  try {
    const raw = target.getItem(ANONYMOUS_HANDOFF_SESSION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { stagedAt?: string; data?: T }
    if (!parsed || typeof parsed !== 'object' || !parsed.data || typeof parsed.stagedAt !== 'string') {
      return null
    }
    return { stagedAt: parsed.stagedAt, data: parsed.data }
  } catch {
    return null
  }
}

export function clearAnonymousDraftTransfer(
  storage?: Pick<Storage, 'removeItem'>
): void {
  const target =
    storage ?? (typeof window !== 'undefined' ? window.sessionStorage : undefined)
  if (!target) return
  try {
    target.removeItem(ANONYMOUS_HANDOFF_SESSION_KEY)
  } catch {
    // Ignore storage errors
  }
}

export function consumeAnonymousDraftTransfer<T = Record<string, unknown>>(
  storage?: Pick<Storage, 'getItem' | 'removeItem'>
): { stagedAt: string; data: T } | null {
  const item = peekAnonymousDraftTransfer<T>(storage)
  clearAnonymousDraftTransfer(storage)
  return item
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
 * (including anonymous, account-scoped, and legacy unscoped keys, plus sessionStorage handoff).
 */
export function getAuthVerificationMarker(): AuthVerificationMarker | null {
  if (typeof window === 'undefined') return null
  try {
    const val = window.sessionStorage.getItem(AUTH_VERIFICATION_STATE_KEY)
    return val === 'active' || val === 'unverified' ? val : null
  } catch {
    return null
  }
}

export function setAuthVerificationMarker(marker: AuthVerificationMarker): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(AUTH_VERIFICATION_STATE_KEY, marker)
  } catch {
    // Restricted storage contexts must not break session handling
  }
}

export function clearAuthVerificationMarker(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(AUTH_VERIFICATION_STATE_KEY)
  } catch {
    // Restricted storage contexts must not break sign-out
  }
}

export function clearLocalDraftsOnSignOut(
  storage?: Pick<Storage, 'length' | 'key' | 'removeItem'>
): string[] {
  clearAnonymousDraftTransfer()
  clearAuthVerificationMarker()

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
let transitionInProgress = false
let syncSequence = 0
let pendingScopeSync: {
  target: StorageScope
  seq: number
  promise: Promise<{ transitioned: boolean; scope: StorageScope }>
} | null = null
export function clearScopedDraftsForScope(
  scope: StorageScope,
  storageOverride?: Storage
): string[] {
  const removed: string[] = []
  if (typeof window === 'undefined' && !storageOverride) {
    return removed
  }

  const storage =
    storageOverride ??
    (isBrowserStorageAvailable(window.localStorage) ? window.localStorage : null)
  if (storage) {
    const targetKeys = new Set<string>([LEGACY_STORAGE_KEY, LEGACY_DRAFT_KEY])
    const scopedStorage = getScopedStorageKey(scope)
    const scopedDraft = getScopedDraftKey(scope)
    if (scopedStorage) targetKeys.add(scopedStorage)
    if (scopedDraft) targetKeys.add(scopedDraft)

    for (const key of targetKeys) {
      if (storage.getItem(key) !== null) {
        storage.removeItem(key)
        removed.push(key)
      }
    }
  }

  try {
    if (typeof window !== 'undefined' && isBrowserStorageAvailable(window.sessionStorage)) {
      if (window.sessionStorage.getItem(ANONYMOUS_HANDOFF_SESSION_KEY) !== null) {
        window.sessionStorage.removeItem(ANONYMOUS_HANDOFF_SESSION_KEY)
        removed.push(`session:${ANONYMOUS_HANDOFF_SESSION_KEY}`)
      }
    }
  } catch {
    // Restricted storage contexts must not block sign-out
  }

  return removed
}

export interface CrossTabInvalidationMeta {
  revokedTag?: string
  sessionTag?: string
  scopeTag?: StorageScope
  ts?: number
  clearedKey?: string | null
}

const observedNewSessions = new Map<string, { epoch: number; scope?: StorageScope }>()
let newSessionEpoch = 0

export function recordObservedSessionTransition(sessionTag?: string, scope?: StorageScope): void {
  const normalized = typeof sessionTag === 'string' && sessionTag.trim() ? sessionTag.trim() : ''
  newSessionEpoch += 1
  if (normalized) {
    observedNewSessions.set(normalized, { epoch: newSessionEpoch, scope })
  }
}

export function getNewSessionEpoch(): number {
  return newSessionEpoch
}

export function getOverlappingSessionState(
  startedEpoch: number,
  originatingTag?: string,
  originatingScope?: StorageScope
): { superseded: boolean; sameScopeActive: boolean } {
  if (newSessionEpoch <= startedEpoch) {
    return { superseded: false, sameScopeActive: false }
  }
  const orig = typeof originatingTag === 'string' ? originatingTag.trim() : ''
  let superseded = false
  let sameScopeActive = false
  for (const [tag, entry] of observedNewSessions) {
    if (entry.epoch > startedEpoch && tag !== orig) {
      superseded = true
      if (originatingScope && entry.scope === originatingScope) {
        sameScopeActive = true
      } else if (originatingScope && entry.scope === undefined) {
        // Conservatively avoid deleting originatingScope when newer session scope is unknown
        sameScopeActive = true
      }
    }
  }
  return { superseded, sameScopeActive }
}

export function hasDifferentSessionStartedSince(
  startedEpoch: number,
  originatingTag?: string
): boolean {
  return getOverlappingSessionState(startedEpoch, originatingTag).superseded
}

const scopeListeners = new Set<() => void>()
const activeAbortControllers = new Set<AbortController>()
const crossTabListeners = new Set<(eventType: string, meta?: CrossTabInvalidationMeta) => void>()
const localSignOutListeners = new Set<(revokedTag?: string) => void>()
const revokedSessionTags = new Set<string>()
const TAB_INSTANCE_ID = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

export function markClientSessionTagRevoked(tag: unknown): void {
  if (typeof tag === 'string' && tag.trim()) {
    revokedSessionTags.add(tag.trim())
  }
}

export function isClientSessionTagRevoked(tag: unknown): boolean {
  return typeof tag === 'string' && revokedSessionTags.has(tag.trim())
}

export function subscribeLocalSignOut(listener: (revokedTag?: string) => void): () => void {
  localSignOutListeners.add(listener)
  return () => {
    localSignOutListeners.delete(listener)
  }
}

function emitScopeChange(): void {
  scopeRevision += 1
  for (const listener of scopeListeners) {
    listener()
  }
}

export function broadcastScopeInvalidation(
  eventType: 'sign-out' | 'account-switch',
  meta?: { revokedTag?: string; sessionTag?: string; scopeTag?: StorageScope }
): void {
  const payload = {
    type: eventType,
    ts: Date.now(),
    senderId: TAB_INSTANCE_ID,
    ...(meta?.revokedTag ? { revokedTag: meta.revokedTag } : {}),
    ...(meta?.sessionTag ? { sessionTag: meta.sessionTag } : {}),
    ...(meta?.scopeTag ? { scopeTag: meta.scopeTag } : {}),
  }

  if (typeof globalThis !== 'undefined' && 'BroadcastChannel' in globalThis) {
    try {
      const channel = new globalThis.BroadcastChannel(CROSS_TAB_CHANNEL_NAME)
      channel.postMessage(payload)
      channel.close()
    } catch {
      // BroadcastChannel unavailable
    }
  }

  if (
    eventType === 'sign-out' &&
    typeof window !== 'undefined' &&
    isBrowserStorageAvailable(window.localStorage)
  ) {
    try {
      window.localStorage.setItem(AUTH_SYNC_SIGNAL_KEY, JSON.stringify(payload))
      window.localStorage.removeItem(AUTH_SYNC_SIGNAL_KEY)
    } catch {
      // Restricted storage contexts must not block sign-out
    }
  }
}

export function subscribeCrossTabScopeInvalidation(
  listener: (eventType: string, meta?: CrossTabInvalidationMeta) => void
): () => void {
  crossTabListeners.add(listener)

  let channel: BroadcastChannel | null = null
  const buildMeta = (payload: {
    revokedTag?: string
    sessionTag?: string
    scopeTag?: string
    ts?: number
  }): CrossTabInvalidationMeta | undefined => {
    const meta: CrossTabInvalidationMeta = {}
    if (typeof payload.revokedTag === 'string' && payload.revokedTag.trim()) {
      meta.revokedTag = payload.revokedTag.trim()
    }
    if (typeof payload.sessionTag === 'string' && payload.sessionTag.trim()) {
      meta.sessionTag = payload.sessionTag.trim()
    }
    if (
      typeof payload.scopeTag === 'string' &&
      (payload.scopeTag === 'anonymous' || /^acct_[a-f0-9]{32}$/.test(payload.scopeTag))
    ) {
      meta.scopeTag = payload.scopeTag as StorageScope
    }
    if (typeof payload.ts === 'number' && Number.isFinite(payload.ts)) {
      meta.ts = payload.ts
    }
    return Object.keys(meta).length > 0 ? meta : undefined
  }

  const onChannelMessage = (ev: MessageEvent) => {
    const payload = ev.data as
      | {
          type?: string
          senderId?: string
          revokedTag?: string
          sessionTag?: string
          scopeTag?: string
          ts?: number
        }
      | null
      | undefined
    if (!payload?.type || payload.senderId === TAB_INSTANCE_ID) {
      return
    }
    // Only record revocation tags for explicit sign-out events; generic
    // account-switch or storage events must never revoke session tags.
    if (payload.type === 'sign-out' && payload.revokedTag) {
      markClientSessionTagRevoked(payload.revokedTag)
    } else if (payload.type === 'account-switch') {
      const normalizedScope =
        typeof payload.scopeTag === 'string' &&
        (payload.scopeTag === 'anonymous' || /^acct_[a-f0-9]{32}$/.test(payload.scopeTag))
          ? (payload.scopeTag as StorageScope)
          : undefined
      recordObservedSessionTransition(payload.sessionTag, normalizedScope)
    }
    listener(payload.type, buildMeta(payload))
  }

  const onStorageChange = (ev: StorageEvent) => {
    if (ev.key === AUTH_SYNC_SIGNAL_KEY) {
      if (!ev.newValue) return
      try {
        const payload = JSON.parse(ev.newValue) as {
          type?: string
          senderId?: string
          revokedTag?: string
          sessionTag?: string
          scopeTag?: string
          ts?: number
        }
        if (!payload?.type || payload.senderId === TAB_INSTANCE_ID) {
          return
        }
        if (payload.type === 'sign-out' && payload.revokedTag) {
          markClientSessionTagRevoked(payload.revokedTag)
        } else if (payload.type === 'account-switch') {
          const normalizedScope =
            typeof payload.scopeTag === 'string' &&
            (payload.scopeTag === 'anonymous' || /^acct_[a-f0-9]{32}$/.test(payload.scopeTag))
              ? (payload.scopeTag as StorageScope)
              : undefined
          recordObservedSessionTransition(payload.sessionTag, normalizedScope)
        }
        listener(payload.type, buildMeta(payload))
      } catch {
        // ignore malformed signal
      }
      return
    }

    if (
      ev.key === null ||
      ev.key === LEGACY_STORAGE_KEY ||
      ev.key === LEGACY_DRAFT_KEY ||
      ev.key.startsWith(`${SCOPED_STORAGE_PREFIX}::`) ||
      ev.key.startsWith(`${SCOPED_DRAFT_PREFIX}::`)
    ) {
      if (ev.newValue === null) {
        listener('storage-cleared', { clearedKey: ev.key, ts: Date.now() })
      }
    }
  }

  if (typeof globalThis !== 'undefined' && 'BroadcastChannel' in globalThis) {
    try {
      channel = new globalThis.BroadcastChannel(CROSS_TAB_CHANNEL_NAME)
      channel.addEventListener('message', onChannelMessage)
    } catch {
      channel = null
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorageChange)
  }

  return () => {
    crossTabListeners.delete(listener)
    if (channel) {
      try {
        channel.removeEventListener('message', onChannelMessage)
        channel.close()
      } catch {
        // ignore
      }
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorageChange)
    }
  }
}

export function registerActiveRequestAbort(controller: AbortController): () => void {
  activeAbortControllers.add(controller)
  return () => {
    activeAbortControllers.delete(controller)
  }
}

export function abortRegisteredDraftRequests(): void {
  for (const controller of activeAbortControllers) {
    try {
      controller.abort()
    } catch {
      // ignore
    }
  }
  activeAbortControllers.clear()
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

export function isScopeTransitionInProgress(): boolean {
  return transitionInProgress
}

export function isHydratedScopeReady(expectedScope: StorageScope): boolean {
  return (
    !transitionInProgress &&
    isWritableScope(expectedScope) &&
    activeStorageScope === expectedScope &&
    hydratedScope === expectedScope
  )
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
 * Safely transition client-side Zustand state between auth/account scopes:
 * 1) Aborts all in-flight draft/publish requests via AbortController;
 * 2) Suspends storage writes and clears in-memory state cleanly;
 * 3) Switches active scope and rehydrates strictly from the target partition.
 */
export async function syncClientDraftScope({
  nextScope,
  resetInMemoryStore,
  rehydrateStore,
}: SyncClientDraftScopeOptions): Promise<{ transitioned: boolean; scope: StorageScope }> {
  if (nextScope === 'loading') {
    return { transitioned: false, scope: activeStorageScope }
  }

  if (activeStorageScope === nextScope && hydratedScope === nextScope && !transitionInProgress) {
    return { transitioned: false, scope: nextScope }
  }

  if (pendingScopeSync && pendingScopeSync.target === nextScope) {
    return pendingScopeSync.promise
  }

  const mySeq = ++syncSequence

  const promiseRef = (async (): Promise<{ transitioned: boolean; scope: StorageScope }> => {
    transitionInProgress = true
    abortRegisteredDraftRequests()

    try {
      if (syncSequence !== mySeq) {
        return { transitioned: false, scope: activeStorageScope }
      }

      activeStorageScope = 'loading'
      hydratedScope = null
      resetInMemoryStore()

      if (syncSequence !== mySeq) {
        return { transitioned: false, scope: activeStorageScope }
      }

      activeStorageScope = nextScope
      if (isWritableScope(nextScope) && rehydrateStore) {
        await rehydrateStore()
        if (syncSequence === mySeq && activeStorageScope === nextScope) {
          hydratedScope = nextScope
        }
      } else if (syncSequence === mySeq) {
        hydratedScope = nextScope
      }
    } finally {
      if (syncSequence === mySeq) {
        transitionInProgress = false
        if (pendingScopeSync?.seq === mySeq) {
          pendingScopeSync = null
        }
        emitScopeChange()
      }
    }

    return { transitioned: syncSequence === mySeq, scope: nextScope }
  })()

  pendingScopeSync = { target: nextScope, seq: mySeq, promise: promiseRef }
  return promiseRef
}

/**
 * Execute an explicit sign-out reset cleanly, aborting in-flight requests,
 * purging all local draft partitions + sessionStorage handoffs, and notifying tabs.
 */
export function resetClientDraftsForSignOut(
  resetInMemoryStore: () => void,
  revokedTag?: string,
  options?: {
    preserveOtherScopes?: boolean
    preserveTargetScope?: boolean
    targetScope?: StorageScope
  }
): string[] {
  if (revokedTag) {
    markClientSessionTagRevoked(revokedTag)
  }

  // Overlapping fresh sign-in in another tab (or this tab) superseded the departing session:
  // - If the newer session shares the same scope (e.g., same-account fresh login), preserve ALL drafts.
  // - If the newer session uses a different scope, purge ONLY the departing scope's draft keys.
  if (options?.preserveOtherScopes) {
    const removed =
      !options.preserveTargetScope && options.targetScope
        ? clearScopedDraftsForScope(options.targetScope)
        : []
    broadcastScopeInvalidation('sign-out', revokedTag ? { revokedTag } : undefined)
    return removed
  }

  syncSequence += 1
  pendingScopeSync = null
  transitionInProgress = true
  abortRegisteredDraftRequests()

  for (const listener of localSignOutListeners) {
    listener(revokedTag)
  }

  let removed: string[] = []
  try {
    activeStorageScope = 'loading'
    hydratedScope = null
    resetInMemoryStore()

    removed = clearLocalDraftsOnSignOut()
    activeStorageScope = 'anonymous'
    hydratedScope = 'anonymous'
    broadcastScopeInvalidation('sign-out', revokedTag ? { revokedTag } : undefined)
  } finally {
    transitionInProgress = false
    emitScopeChange()
  }

  return removed
}

/**
 * Test-only helper to reset module-level coordinator pointers cleanly.
 */
export function resetStorageScopeCoordinatorForTesting(
  initialScope: StorageScope = 'loading'
): void {
  syncSequence += 1
  pendingScopeSync = null
  abortRegisteredDraftRequests()
  revokedSessionTags.clear()
  observedNewSessions.clear()
  newSessionEpoch = 0
  transitionInProgress = false
  activeStorageScope = initialScope
  hydratedScope = initialScope === 'loading' ? null : initialScope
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
