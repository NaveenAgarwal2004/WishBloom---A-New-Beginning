'use client'

import { SessionContext, SessionProvider, useSession } from 'next-auth/react'
import { ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import {
  type SessionScopeInput,
  abortRegisteredDraftRequests,
  clearLocalDraftsOnSignOut,
  isClientSessionTagRevoked,
  markClientSessionTagRevoked,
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

function AuthSessionGuard({ children }: { children: ReactNode }) {
  const rawSession = useSession()
  const [suppressionState, setSuppressionState] = useState<{
    tick: number
    revokedFallbackObject: RawSessionShape | null | undefined
  }>({
    tick: 0,
    revokedFallbackObject: undefined,
  })
  const latestDataRef = useRef<RawSessionShape | null | undefined>(undefined)
  const latestTagRef = useRef<string | undefined>(undefined)

  const rawData = rawSession.data as RawSessionShape | null | undefined
  const currentTag = typeof rawData?.sessionTag === 'string' ? rawData.sessionTag : undefined

  useEffect(() => {
    latestDataRef.current = rawData
    latestTagRef.current = currentTag
  }, [rawData, currentTag])

  const shouldSuppressSession = useMemo(() => {
    if (suppressionState.tick < 0 || !rawData) return false
    if (rawData.authError) return true
    if (currentTag && isClientSessionTagRevoked(currentTag)) return true
    if (!currentTag && rawData.user && suppressionState.revokedFallbackObject === rawData) {
      return true
    }
    return false
  }, [rawData, currentTag, suppressionState])

  const guardedContextValue = useMemo(() => {
    if (!shouldSuppressSession) {
      return rawSession
    }
    return {
      data: null,
      status: 'unauthenticated' as const,
      update: rawSession.update,
    }
  }, [rawSession, shouldSuppressSession])

  const sessionData = guardedContextValue.data as SessionScopeInput | null | undefined
  const effectiveStatus =
    guardedContextValue.status ?? (sessionData?.user ? 'authenticated' : 'unauthenticated')
  const nextScope = resolveSessionStorageScope(sessionData, effectiveStatus)

  useEffect(() => {
    if (nextScope === 'loading') return

    void syncClientDraftScope({
      nextScope,
      resetInMemoryStore: () => useWishBloomStore.getState().resetStore(),
      rehydrateStore: () => useWishBloomStore.persist.rehydrate(),
    })
  }, [nextScope])

  useEffect(() => {
    const recordRevocation = (revokedTag?: string, isSignOut?: boolean) => {
      if (revokedTag) {
        markClientSessionTagRevoked(revokedTag)
      }
      if (latestTagRef.current) {
        markClientSessionTagRevoked(latestTagRef.current)
      }
      setSuppressionState((prev) => ({
        tick: prev.tick + 1,
        revokedFallbackObject:
          isSignOut && !latestTagRef.current ? latestDataRef.current : prev.revokedFallbackObject,
      }))
    }

    const handleInvalidation = (eventType: string, meta?: { revokedTag?: string }) => {
      const isSignOut = eventType === 'sign-out' || eventType === 'storage-cleared'
      recordRevocation(meta?.revokedTag, isSignOut)

      abortRegisteredDraftRequests()
      useWishBloomStore.getState().resetStore()
      if (isSignOut) {
        clearLocalDraftsOnSignOut()
      }

      void syncClientDraftScope({
        nextScope: 'anonymous',
        resetInMemoryStore: () => useWishBloomStore.getState().resetStore(),
      })
    }

    const unsubCrossTab = subscribeCrossTabScopeInvalidation((eventType, meta) => {
      handleInvalidation(eventType, meta)
    })

    const unsubLocalSignOut = subscribeLocalSignOut((revokedTag) => {
      recordRevocation(revokedTag, true)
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
