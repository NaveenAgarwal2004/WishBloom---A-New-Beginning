'use client'

import { SessionContext, SessionProvider, useSession } from 'next-auth/react'
import { ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import {
  type CrossTabInvalidationMeta,
  type SessionScopeInput,
  type StorageScope,
  abortRegisteredDraftRequests,
  broadcastScopeInvalidation,
  clearAuthVerificationMarker,
  clearLocalDraftsOnSignOut,
  getAuthVerificationMarker,
  getScopedDraftKey,
  getScopedStorageKey,
  isClientSessionTagRevoked,
  markClientSessionTagRevoked,
  recordObservedSessionTransition,
  resolveSessionStorageScope,
  setAuthVerificationMarker,
  subscribeCrossTabScopeInvalidation,
  subscribeLocalSignOut,
  syncClientDraftScope,
} from '@/lib/local-draft-storage'
import useWishBloomStore from '@/store/useWishBloomStore'

interface RawSessionShape {
  user?: SessionScopeInput['user']
  sessionTag?: string
  authError?: string
}

export type CrossTabAction =
  | { kind: 'ignore' }
  | { kind: 'revoke-stale-tag-only'; revokedTag: string }
  | { kind: 'abort-drafts-only' }
  | { kind: 'apply-signout'; revokedTag?: string }

/**
 * Determine how an active tab should react to a cross-tab invalidation event.
 * - Delayed sign-out events carrying an older sessionTag only mark that old tag
 *   revoked and never suppress or clear a newer authenticated session.
 * - Untagged legacy sign-out events stamped before the current session was observed
 *   are ignored.
 * - Generic 'storage-cleared' and 'account-switch' events never revoke sessions,
 *   wipe unrelated partitions, or force the scope to 'anonymous'.
 */
export function classifyCrossTabInvalidation(params: {
  eventType: string
  meta?: CrossTabInvalidationMeta
  activeTag?: string
  activeScope: StorageScope
  sessionObservedAt: number
}): CrossTabAction {
  const { eventType, meta, activeTag, activeScope, sessionObservedAt } = params

  if (eventType === 'sign-out') {
    const incomingTag = meta?.revokedTag?.trim() || undefined

    if (incomingTag) {
      if (activeTag && activeTag !== incomingTag) {
        return { kind: 'revoke-stale-tag-only', revokedTag: incomingTag }
      }
      return { kind: 'apply-signout', revokedTag: incomingTag }
    }

    if (
      activeTag &&
      typeof meta?.ts === 'number' &&
      sessionObservedAt > 0 &&
      meta.ts < sessionObservedAt
    ) {
      return { kind: 'ignore' }
    }

    return { kind: 'apply-signout' }
  }

  if (eventType === 'account-switch') {
    return { kind: 'abort-drafts-only' }
  }

  if (eventType === 'storage-cleared') {
    const clearedKey = meta?.clearedKey
    if (clearedKey === null || clearedKey === undefined) {
      return { kind: 'abort-drafts-only' }
    }
    const activeStorageKey = getScopedStorageKey(activeScope)
    const activeDraftKey = getScopedDraftKey(activeScope)
    if (
      (activeStorageKey && clearedKey === activeStorageKey) ||
      (activeDraftKey && clearedKey === activeDraftKey)
    ) {
      return { kind: 'abort-drafts-only' }
    }
    return { kind: 'ignore' }
  }

  return { kind: 'ignore' }
}

type SessionGuardState =
  | { kind: 'normal' }
  | { kind: 'unavailable' }
  | {
      kind: 'recovered'
      session: RawSessionShape
      expectedTag?: string
      expectedUserId?: string
    }

interface LastVerifiedSessionSnapshot {
  scope: StorageScope
  tag?: string
}

interface LastVerifiedPayload {
  bodyText: string
  sessionTag?: string
}

function isSessionGetRequest(input: RequestInfo | URL, init?: RequestInit): boolean {
  if (typeof window === 'undefined') return false
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  if (method !== 'GET') return false
  const rawUrl =
    typeof input === 'string'
      ? input
      : input instanceof Request
        ? input.url
        : input.toString()
  try {
    const parsed = new URL(rawUrl, window.location.origin)
    return parsed.origin === window.location.origin && parsed.pathname === '/api/auth/session'
  } catch {
    return false
  }
}

function buildSyntheticSessionResponse(payload: LastVerifiedPayload | null): Response {
  if (payload && (!payload.sessionTag || !isClientSessionTagRevoked(payload.sessionTag))) {
    return new Response(payload.bodyText, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  return new Response('{}', {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function AuthSessionGuard({ children }: { children: ReactNode }) {
  const rawSession = useSession()
  const [suppressionState, setSuppressionState] = useState<{
    tick: number
    revokedFallbackObject: RawSessionShape | null | undefined
  }>({
    tick: 0,
    revokedFallbackObject: undefined,
  })
  const [guardState, setGuardState] = useState<SessionGuardState>({ kind: 'normal' })
  const latestDataRef = useRef<RawSessionShape | null | undefined>(undefined)
  const latestTagRef = useRef<string | undefined>(undefined)
  const latestScopeRef = useRef<StorageScope>('loading')
  const latestSessionObservedAtRef = useRef<number>(0)
  // Persistent last-verified account identity for isolation during outages; never cleared
  // by failed refreshes and never treated as proof of current authentication.
  const lastVerifiedAuthRef = useRef<LastVerifiedSessionSnapshot | null>(null)
  const lastVerifiedPayloadRef = useRef<LastVerifiedPayload | null>(null)
  const sessionFetchSeqRef = useRef<number>(0)
  const latestCompletedFetchSeqRef = useRef<number>(0)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
      return
    }

    const origFetch = window.fetch.bind(window)
    const wrappedFetch: typeof window.fetch = async (input, init) => {
      if (!isSessionGetRequest(input, init)) {
        return origFetch(input, init)
      }

      const reqSeq = ++sessionFetchSeqRef.current
      try {
        const res = await origFetch(input, init)

        // Ignore late/stale session responses that completed behind a newer verified response or sign-out
        if (reqSeq < latestCompletedFetchSeqRef.current) {
          return buildSyntheticSessionResponse(lastVerifiedPayloadRef.current)
        }

        if (!res.ok) {
          latestCompletedFetchSeqRef.current = reqSeq
          // Unknown/unverified session state must remain ambiguous regardless of prior tab history;
          // keep lastVerifiedAuthRef intact and clear cached payload so stale 200 responses cannot mask this outage.
          lastVerifiedPayloadRef.current = null
          setAuthVerificationMarker('unverified')
          setGuardState({ kind: 'unavailable' })
          return res
        }

        const rawText = await res.clone().text().catch(() => '')
        // Re-check staleness after async body read in case a newer response or sign-out settled meanwhile
        if (reqSeq < latestCompletedFetchSeqRef.current) {
          return buildSyntheticSessionResponse(lastVerifiedPayloadRef.current)
        }

        let parsed: RawSessionShape | null = null
        let validJsonObject = false
        try {
          const json: unknown = rawText ? JSON.parse(rawText) : null
          if (json && typeof json === 'object' && !Array.isArray(json)) {
            parsed = json as RawSessionShape
            validJsonObject = true
          }
        } catch {
          validJsonObject = false
        }

        latestCompletedFetchSeqRef.current = reqSeq

        // Treat malformed/non-JSON 200 payloads (e.g. proxy HTML error page) as verification failure
        if (!validJsonObject || !parsed) {
          lastVerifiedPayloadRef.current = null
          setAuthVerificationMarker('unverified')
          setGuardState({ kind: 'unavailable' })
          return res
        }

        if (parsed.user) {
          const parsedTag =
            typeof parsed.sessionTag === 'string' && parsed.sessionTag.trim()
              ? parsed.sessionTag.trim()
              : undefined

          // Never resurrect a session tag that was already revoked locally in this browser
          if (parsedTag && isClientSessionTagRevoked(parsedTag)) {
            lastVerifiedPayloadRef.current = null
            lastVerifiedAuthRef.current = null
            clearAuthVerificationMarker()
            setGuardState({ kind: 'normal' })
            return new Response('{}', {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          }

          const verifiedScope = resolveSessionStorageScope(parsed, 'authenticated')
          if (verifiedScope.startsWith('acct_')) {
            lastVerifiedAuthRef.current = { scope: verifiedScope, tag: parsedTag }
            lastVerifiedPayloadRef.current = {
              bodyText: rawText || JSON.stringify(parsed),
              sessionTag: parsedTag,
            }
            setAuthVerificationMarker('active')
          } else {
            lastVerifiedPayloadRef.current = null
            setAuthVerificationMarker('unverified')
            setGuardState({ kind: 'unavailable' })
            return res
          }

          const expectedUserId =
            typeof parsed.user.id === 'string' && parsed.user.id.trim()
              ? parsed.user.id.trim()
              : undefined
          setGuardState({
            kind: 'recovered',
            session: parsed,
            expectedTag: parsedTag,
            expectedUserId,
          })
          return res
        }

        if (parsed.authError) {
          lastVerifiedPayloadRef.current = null
          setAuthVerificationMarker('unverified')
          setGuardState({ kind: 'unavailable' })
          return res
        }

        // Server explicitly confirmed no active session (200 {})
        lastVerifiedAuthRef.current = null
        lastVerifiedPayloadRef.current = null
        clearAuthVerificationMarker()
        setGuardState({ kind: 'normal' })
        return res
      } catch (err) {
        if (reqSeq < latestCompletedFetchSeqRef.current) {
          return buildSyntheticSessionResponse(lastVerifiedPayloadRef.current)
        }
        latestCompletedFetchSeqRef.current = reqSeq
        lastVerifiedPayloadRef.current = null
        // Unknown/unverified session state must remain ambiguous even on a fresh tab with no prior marker
        setAuthVerificationMarker('unverified')
        setGuardState({ kind: 'unavailable' })
        throw err
      }
    }

    window.fetch = wrappedFetch
    return () => {
      if (window.fetch === wrappedFetch) {
        window.fetch = origFetch
      }
    }
  }, [])

  const rawData = rawSession.data as RawSessionShape | null | undefined
  const currentTag = typeof rawData?.sessionTag === 'string' ? rawData.sessionTag : undefined
  const currentUserId =
    typeof rawData?.user?.id === 'string' && rawData.user.id.trim()
      ? rawData.user.id.trim()
      : undefined

  const shouldSuppressSession = useMemo(() => {
    if (suppressionState.tick < 0 || !rawData) return false
    if (rawData.authError) return true
    if (currentTag && isClientSessionTagRevoked(currentTag)) return true
    if (!currentTag && rawData.user && suppressionState.revokedFallbackObject === rawData) {
      return true
    }
    return false
  }, [rawData, currentTag, suppressionState])

  const isRecoveredRevoked =
    guardState.kind === 'recovered' &&
    Boolean(guardState.expectedTag && isClientSessionTagRevoked(guardState.expectedTag))

  const isRecoveredMatch =
    guardState.kind === 'recovered' &&
    !isRecoveredRevoked &&
    rawSession.status === 'authenticated' &&
    Boolean(rawData?.user) &&
    (!guardState.expectedTag || currentTag === guardState.expectedTag) &&
    (!guardState.expectedUserId || currentUserId === guardState.expectedUserId)

  const shouldPreserveAmbiguousScope =
    !shouldSuppressSession && guardState.kind === 'unavailable'

  const guardedContextValue = useMemo(() => {
    if (shouldPreserveAmbiguousScope) {
      return {
        data: { authError: 'SESSION_VERIFICATION_UNAVAILABLE' },
        status: 'unauthenticated' as const,
        update: rawSession.update,
      }
    }
    if (guardState.kind === 'recovered') {
      if (isRecoveredRevoked) {
        return {
          data: null,
          status: 'unauthenticated' as const,
          update: rawSession.update,
        }
      }
      if (!isRecoveredMatch) {
        return {
          data: guardState.session,
          status: 'authenticated' as const,
          update: rawSession.update,
        }
      }
    }
    if (!shouldSuppressSession) {
      return rawSession
    }
    return {
      data: null,
      status: 'unauthenticated' as const,
      update: rawSession.update,
    }
  }, [
    rawSession,
    shouldSuppressSession,
    shouldPreserveAmbiguousScope,
    guardState,
    isRecoveredRevoked,
    isRecoveredMatch,
  ])

  const sessionData = guardedContextValue.data as SessionScopeInput | null | undefined
  const effectiveStatus =
    guardedContextValue.status ?? (sessionData?.user ? 'authenticated' : 'unauthenticated')
  const nextScope = resolveSessionStorageScope(sessionData, effectiveStatus)

  useEffect(() => {
    const prevTag = latestTagRef.current
    const prevUser = latestDataRef.current?.user
    latestDataRef.current = rawData
    latestTagRef.current = currentTag
    latestScopeRef.current = nextScope

    if (!rawData?.user) {
      latestSessionObservedAtRef.current = 0
    } else if (nextScope.startsWith('acct_')) {
      const revoked = Boolean(currentTag && isClientSessionTagRevoked(currentTag))
      if (!revoked) {
        lastVerifiedAuthRef.current = { scope: nextScope, tag: currentTag }
        if (getAuthVerificationMarker() === null) {
          setAuthVerificationMarker('active')
        }
      }
      if (prevTag !== currentTag || prevUser !== rawData.user) {
        latestSessionObservedAtRef.current = Date.now()
        if (currentTag) {
          recordObservedSessionTransition(currentTag, nextScope)
          broadcastScopeInvalidation('account-switch', {
            sessionTag: currentTag,
            scopeTag: nextScope,
          })
        }
      }
    }
  }, [rawData, currentTag, nextScope])

  useEffect(() => {
    if (nextScope === 'loading') return

    void syncClientDraftScope({
      nextScope,
      resetInMemoryStore: () => useWishBloomStore.getState().resetStore(),
      rehydrateStore: () => useWishBloomStore.persist.rehydrate(),
    })
  }, [nextScope])

  useEffect(() => {
    const applyRevocationForActiveSession = (revokedTag?: string) => {
      if (revokedTag) {
        markClientSessionTagRevoked(revokedTag)
      }
      if (!revokedTag && latestTagRef.current) {
        markClientSessionTagRevoked(latestTagRef.current)
      }
      if (!revokedTag && lastVerifiedAuthRef.current?.tag) {
        markClientSessionTagRevoked(lastVerifiedAuthRef.current.tag)
      }
      // Invalidate any in-flight GET /api/auth/session response started before sign-out
      latestCompletedFetchSeqRef.current = ++sessionFetchSeqRef.current
      lastVerifiedPayloadRef.current = null
      lastVerifiedAuthRef.current = null
      clearAuthVerificationMarker()
      setGuardState({ kind: 'normal' })
      setSuppressionState((prev) => ({
        tick: prev.tick + 1,
        revokedFallbackObject: !latestTagRef.current
          ? latestDataRef.current
          : prev.revokedFallbackObject,
      }))
    }

    const handleInvalidation = (eventType: string, meta?: CrossTabInvalidationMeta) => {
      const action = classifyCrossTabInvalidation({
        eventType,
        meta,
        activeTag: latestTagRef.current ?? lastVerifiedAuthRef.current?.tag,
        activeScope: latestScopeRef.current,
        sessionObservedAt: latestSessionObservedAtRef.current,
      })

      if (action.kind === 'ignore') {
        return
      }

      if (action.kind === 'revoke-stale-tag-only') {
        markClientSessionTagRevoked(action.revokedTag)
        setSuppressionState((prev) => ({ ...prev, tick: prev.tick + 1 }))
        return
      }

      if (action.kind === 'abort-drafts-only') {
        abortRegisteredDraftRequests()
        return
      }

      applyRevocationForActiveSession(action.revokedTag)
      abortRegisteredDraftRequests()
      useWishBloomStore.getState().resetStore()
      clearLocalDraftsOnSignOut()

      void syncClientDraftScope({
        nextScope: 'anonymous',
        resetInMemoryStore: () => useWishBloomStore.getState().resetStore(),
      })
    }

    const unsubCrossTab = subscribeCrossTabScopeInvalidation((eventType, meta) => {
      handleInvalidation(eventType, meta)
    })

    const unsubLocalSignOut = subscribeLocalSignOut((revokedTag) => {
      const activeTag = latestTagRef.current ?? lastVerifiedAuthRef.current?.tag
      if (revokedTag && activeTag && revokedTag !== activeTag) {
        markClientSessionTagRevoked(revokedTag)
        setSuppressionState((prev) => ({ ...prev, tick: prev.tick + 1 }))
        return
      }
      applyRevocationForActiveSession(revokedTag)
    })

    return () => {
      unsubCrossTab()
      unsubLocalSignOut()
    }
  }, [])

  if (SessionContext?.Provider) {
    return (
      <SessionContext.Provider
        value={guardedContextValue as React.ContextType<typeof SessionContext>}
      >
        {children}
      </SessionContext.Provider>
    )
  }

  return <>{children}</>
}

export function registerServiceWorkerSafely(): void {
  try {
    if (
      process.env.NODE_ENV !== 'production' ||
      typeof window === 'undefined' ||
      typeof navigator === 'undefined' ||
      !('serviceWorker' in navigator)
    ) {
      return
    }

    const serviceWorkerContainer = navigator.serviceWorker
    if (!serviceWorkerContainer || typeof serviceWorkerContainer.register !== 'function') {
      return
    }

    const doRegister = () => {
      try {
        const swContainer = navigator.serviceWorker
        if (!swContainer || typeof swContainer.register !== 'function') {
          return
        }
        const registration = swContainer.register('/sw.js', {
          scope: '/',
          updateViaCache: 'none',
        })
        if (registration && typeof registration.catch === 'function') {
          registration.catch(() => {
            // Gracefully degrade when service workers are blocked or unavailable
          })
        }
      } catch {
        // Gracefully degrade when registration throws synchronously in restricted modes
      }
    }

    if (typeof document !== 'undefined' && document.readyState === 'complete') {
      doRegister()
    } else if (typeof window.addEventListener === 'function') {
      window.addEventListener('load', doRegister, { once: true })
    }
  } catch {
    // Gracefully degrade when browser privacy restrictions throw on property access
  }
}

export default function Providers({ children }: { children: ReactNode }) {
  useEffect(() => {
    registerServiceWorkerSafely()
  }, [])

  return (
    <SessionProvider>
      <AuthSessionGuard>{children}</AuthSessionGuard>
    </SessionProvider>
  )
}
