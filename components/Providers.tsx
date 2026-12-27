'use client'

import { SessionContext, SessionProvider, useSession } from 'next-auth/react'
import { ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import {
  type CrossTabInvalidationMeta,
  type SessionScopeInput,
  type StorageScope,
  abortRegisteredDraftRequests,
  broadcastScopeInvalidation,
  clearLocalDraftsOnSignOut,
  getScopedDraftKey,
  getScopedStorageKey,
  isClientSessionTagRevoked,
  markClientSessionTagRevoked,
  recordObservedSessionTransition,
  resolveSessionStorageScope,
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

function AuthSessionGuard({ children }: { children: ReactNode }) {
  const rawSession = useSession()
  const [suppressionState, setSuppressionState] = useState<{
    tick: number
    revokedFallbackObject: RawSessionShape | null | undefined
  }>({
    tick: 0,
    revokedFallbackObject: undefined,
  })
  const [sessionRefreshUnavailable, setSessionRefreshUnavailable] = useState(false)
  const latestDataRef = useRef<RawSessionShape | null | undefined>(undefined)
  const latestTagRef = useRef<string | undefined>(undefined)
  const latestScopeRef = useRef<StorageScope>('loading')
  const latestSessionObservedAtRef = useRef<number>(0)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
      return
    }
    const origFetch = window.fetch.bind(window)
    const wrappedFetch: typeof window.fetch = async (input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof Request
            ? input.url
            : String(input)
      const isSessionGet =
        url.includes('/api/auth/session') &&
        (!init?.method || init.method.toUpperCase() === 'GET')

      if (!isSessionGet) {
        return origFetch(input, init)
      }

      try {
        const res = await origFetch(input, init)
        if (!res.ok) {
          const hadActiveAuth =
            latestScopeRef.current.startsWith('acct_') &&
            (!latestTagRef.current || !isClientSessionTagRevoked(latestTagRef.current))
          setSessionRefreshUnavailable(hadActiveAuth)
        } else {
          setSessionRefreshUnavailable(false)
        }
        return res
      } catch (err) {
        const hadActiveAuth =
          latestScopeRef.current.startsWith('acct_') &&
          (!latestTagRef.current || !isClientSessionTagRevoked(latestTagRef.current))
        setSessionRefreshUnavailable(hadActiveAuth)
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

  const shouldSuppressSession = useMemo(() => {
    if (suppressionState.tick < 0 || !rawData) return false
    if (rawData.authError) return true
    if (currentTag && isClientSessionTagRevoked(currentTag)) return true
    if (!currentTag && rawData.user && suppressionState.revokedFallbackObject === rawData) {
      return true
    }
    return false
  }, [rawData, currentTag, suppressionState])

  const shouldPreserveAmbiguousScope =
    sessionRefreshUnavailable &&
    !shouldSuppressSession &&
    rawSession.status !== 'authenticated'

  const guardedContextValue = useMemo(() => {
    if (shouldPreserveAmbiguousScope) {
      return {
        data: { authError: 'SESSION_VERIFICATION_UNAVAILABLE' },
        status: 'unauthenticated' as const,
        update: rawSession.update,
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
  }, [rawSession, shouldSuppressSession, shouldPreserveAmbiguousScope])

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
    } else if (prevTag !== currentTag || prevUser !== rawData.user) {
      latestSessionObservedAtRef.current = Date.now()
      if (currentTag) {
        recordObservedSessionTransition(currentTag, nextScope)
        broadcastScopeInvalidation('account-switch', {
          sessionTag: currentTag,
          scopeTag: nextScope,
        })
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
        activeTag: latestTagRef.current,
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
      const activeTag = latestTagRef.current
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

export default function Providers({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <AuthSessionGuard>{children}</AuthSessionGuard>
    </SessionProvider>
  )
}
