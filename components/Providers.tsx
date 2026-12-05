'use client'

import { SessionProvider, useSession } from 'next-auth/react'
import { ReactNode, useEffect } from 'react'
import useWishBloomStore from '@/store/useWishBloomStore'
import {
  resolveSessionStorageScope,
  syncClientDraftScope,
  type SessionScopeInput,
} from '@/lib/local-draft-storage'

/**
 * Synchronizes client-side local draft isolation across every page and route
 * whenever authentication status, user identity, or provider changes.
 */
function DraftScopeSynchronizer() {
  const { data: session, status } = useSession()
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

  return null
}

/**
 * Client-side Providers Wrapper
 * Wraps app with NextAuth SessionProvider and global draft-scope coordinator.
 */
export default function Providers({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <DraftScopeSynchronizer />
      {children}
    </SessionProvider>
  )
}
