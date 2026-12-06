'use client'

import { SessionProvider, useSession } from 'next-auth/react'
import { MotionConfig } from 'framer-motion'
import { ReactNode, useEffect } from 'react'
import useWishBloomStore from '@/store/useWishBloomStore'
import {
  abortRegisteredDraftRequests,
  resolveSessionStorageScope,
  setActiveStorageScope,
  subscribeCrossTabScopeInvalidation,
  syncClientDraftScope,
  type SessionScopeInput,
} from '@/lib/local-draft-storage'

/**
 * Synchronizes client-side local draft isolation across every page and route
 * whenever authentication status, user identity, or provider changes, including
 * cross-tab sign-out / account-change invalidations.
 */
function DraftScopeSynchronizer() {
  const { data: session, status, update } = useSession()
  const sessionData = session as SessionScopeInput | null | undefined
  const effectiveStatus = status ?? (sessionData?.user ? 'authenticated' : 'unauthenticated')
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
    return subscribeCrossTabScopeInvalidation(() => {
      abortRegisteredDraftRequests()
      setActiveStorageScope('loading')
      useWishBloomStore.getState().resetStore()
      if (typeof update === 'function') {
        void update()
      }
    })
  }, [update])

  return null
}

/**
 * Client-side Providers Wrapper
 * Wraps app with NextAuth SessionProvider and global draft-scope coordinator.
 */
export default function Providers({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <MotionConfig reducedMotion="user">
        <DraftScopeSynchronizer />
        {children}
      </MotionConfig>
    </SessionProvider>
  )
}
