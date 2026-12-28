'use client'

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import Image from 'next/image'
import { useSession, signIn } from 'next-auth/react'
import { usePathname } from 'next/navigation'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { LayoutDashboard, Plus, LogIn, LogOut, User, Home } from 'lucide-react'
import { clearSensitiveBrowserCaches } from '@/lib/cache-cleanup'
import {
  abortRegisteredDraftRequests,
  getActiveStorageScope,
  getNewSessionEpoch,
  getOverlappingSessionState,
  resetClientDraftsForSignOut,
} from '@/lib/local-draft-storage'
import {
  executeVerifiedSignOut,
  isSafeSameOriginNavigationPath,
} from '@/lib/client-signout'
import useWishBloomStore from '@/store/useWishBloomStore'
import DraftTransitionModals, {
  requestIntentionalAnonymousSignIn,
  requestProtectedSignOut,
} from '@/components/DraftTransitionModals'

/**
 * Navigation Header Component
 * Provides access to Dashboard, Create, and Auth
 * Includes mobile bottom navigation bar
 */
export default function Navigation() {
  const { data: session, status } = useSession()
  const isHydrated = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  )
  const isLoading = !isHydrated || status === 'loading'
  const pathname = usePathname()
  const [isSigningOut, setIsSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState<string | null>(null)
  const [signOutSessionChanged, setSignOutSessionChanged] = useState(false)
  const signOutInFlightRef = useRef(false)
  const signOutTargetTagRef = useRef<string | undefined>(undefined)
  const latestSessionTagRef = useRef<string | undefined>(undefined)

  const currentSessionTag = (session as { sessionTag?: string } | null | undefined)?.sessionTag
  useEffect(() => {
    latestSessionTagRef.current = currentSessionTag
  }, [currentSessionTag])

  const performCleanSignOut = async (isRetry = false) => {
    if (signOutInFlightRef.current) {
      return
    }
    signOutInFlightRef.current = true
    setIsSigningOut(true)
    setSignOutError(null)

    const signOutStartedTag =
      isRetry && signOutTargetTagRef.current ? signOutTargetTagRef.current : currentSessionTag
    signOutTargetTagRef.current = signOutStartedTag
    const signOutStartedScope = getActiveStorageScope()
    const signOutStartedEpoch = getNewSessionEpoch()

    try {
      if (!signOutStartedTag || !/^[a-f0-9]{16}$/i.test(signOutStartedTag)) {
        setSignOutSessionChanged(true)
        setSignOutError(
          'Your active session changed or needs verification before signing out. No session was signed out and your drafts were kept. Refresh the page to continue.'
        )
        return
      }

      const result = await executeVerifiedSignOut({
        callbackUrl: '/',
        expectedSessionTag: signOutStartedTag,
        onBeforeRequest: () => abortRegisteredDraftRequests(),
      })

      if (!result.ok) {
        if (result.code === 'SESSION_CHANGED') {
          // Do NOT mark the departing session revoked, broadcast sign-out, or delete any drafts
          // merely because the server returned SESSION_CHANGED.
          abortRegisteredDraftRequests()
          setSignOutSessionChanged(true)
          setSignOutError(result.error)
          return
        }
        setSignOutSessionChanged(false)
        setSignOutError(result.error)
        return
      }

      signOutTargetTagRef.current = undefined
      setSignOutSessionChanged(false)

      const overlap = getOverlappingSessionState(
        signOutStartedEpoch,
        signOutStartedTag,
        signOutStartedScope
      )
      const supersededByNewerSession =
        (Boolean(signOutStartedTag) &&
          Boolean(latestSessionTagRef.current) &&
          latestSessionTagRef.current !== signOutStartedTag) ||
        overlap.superseded

      if (supersededByNewerSession) {
        // Another tab (or this tab) signed into a newer session while sign-out was in flight.
        // Only revoke the departing sessionTag; preserve the new session and (when same-scope) its drafts.
        resetClientDraftsForSignOut(
          () => useWishBloomStore.getState().resetStore(),
          signOutStartedTag,
          {
            preserveOtherScopes: true,
            preserveTargetScope: overlap.sameScopeActive,
            targetScope: signOutStartedScope,
          }
        )
        return
      }

      // Only clear local drafts, suppress client session state, broadcast cross-tab
      // sign-out, purge sensitive caches, and redirect after server revocation succeeds.
      resetClientDraftsForSignOut(
        () => useWishBloomStore.getState().resetStore(),
        signOutStartedTag
      )
      await clearSensitiveBrowserCaches()

      if (typeof window !== 'undefined' && typeof window.location?.assign === 'function') {
        const safeTarget = isSafeSameOriginNavigationPath(
          result.redirectUrl,
          window.location.origin
        )
        if (!safeTarget) {
          setSignOutError(
            'Sign-out completed on the server, but the redirect destination could not be verified safely. Please return to the homepage manually.'
          )
          return
        }
        window.location.assign(safeTarget)
      }
    } finally {
      signOutInFlightRef.current = false
      setIsSigningOut(false)
    }
  }

  const handleSignOut = async () => {
    const handledByDialog = requestProtectedSignOut(performCleanSignOut)
    if (handledByDialog) {
      return
    }
    await performCleanSignOut()
  }

  const handleSignIn = () => {
    const startSignIn = () => {
      void signIn(undefined, {
        callbackUrl: pathname === '/create' ? '/create' : '/dashboard',
      })
    }

    if (requestIntentionalAnonymousSignIn(startSignIn)) {
      return
    }
    startSignIn()
  }

  return (
    <>
      {/* Top Navigation Bar (Desktop + Mobile) */}
      <nav aria-label="Primary navigation" className="fixed top-0 left-0 right-0 z-50 bg-warmCream-50/95 backdrop-blur-sm border-b border-warmCream-200">
        <div className="container mx-auto px-4 py-3">
          <div className="flex items-center justify-between">
            {/* Logo */}
            <Link href="/" prefetch={false} className="flex items-center hover:opacity-85 transition-opacity">
              <Image
                src="/wishbloom-logo-transparent.png"
                alt="WishBloom Logo"
                width={121}
                height={40}
                sizes="121px"
                className="h-10 w-auto object-contain"
              />
            </Link>

            {/* Navigation Links (Desktop/Tablet — Mobile uses Bottom Nav) */}
            <div className="hidden sm:flex items-center gap-3">
              {!isLoading && (
                <>
                  {session?.user ? (
                    <>
                      {/* Dashboard Link */}
                      <Button
                        asChild
                        variant="ghost"
                        size="sm"
                        className="gap-2 font-heading"
                        data-testid="nav-dashboard-btn"
                      >
                        <Link href="/dashboard">
                          <LayoutDashboard size={18} />
                          <span className="hidden sm:inline">Dashboard</span>
                        </Link>
                      </Button>

                      {/* Journal/Blog Link */}
                      <Button
                        asChild
                        variant="ghost"
                        size="sm"
                        className="gap-2 font-heading"
                        data-testid="nav-blog-btn"
                      >
                        <Link href="/blog" prefetch={false}>
                          <span className="hidden sm:inline">Journal</span>
                        </Link>
                      </Button>

                      {/* Create Link */}
                      <Button
                        asChild
                        variant="outline"
                        size="sm"
                        className="gap-2 font-heading bg-fadedGold/10 border-fadedGold text-sepiaInk hover:bg-fadedGold/20"
                        data-testid="nav-create-btn"
                      >
                        <Link href="/create" prefetch={false}>
                          <Plus size={18} />
                          <span className="hidden sm:inline">Create</span>
                        </Link>
                      </Button>

                      {/* User Menu */}
                      <div className="flex items-center gap-2 pl-2 border-l border-warmCream-300">
                        <div className="hidden md:flex items-center gap-2 text-body-sm text-warmCream-700">
                          <User size={16} />
                          <span>{session.user?.name || session.user?.email}</span>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={handleSignOut}
                          disabled={isSigningOut}
                          className="gap-2 font-heading text-warmCream-700 hover:text-sepiaInk"
                          data-testid="nav-signout-btn"
                        >
                          <LogOut size={18} />
                          <span className="hidden sm:inline">
                            {isSigningOut ? 'Signing Out...' : 'Sign Out'}
                          </span>
                        </Button>
                      </div>
                    </>
                  ) : (
                    <>
                      {/* Sign In Button */}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleSignIn}
                        className="gap-2 font-heading"
                        data-testid="nav-signin-btn"
                      >
                        <LogIn size={18} />
                        Sign In
                      </Button>

                      {/* Journal/Blog Link */}
                      <Button
                        asChild
                        variant="ghost"
                        size="sm"
                        className="gap-2 font-heading"
                      >
                        <Link href="/blog" prefetch={false}>
                          <span className="hidden sm:inline">Journal</span>
                        </Link>
                      </Button>

                      {/* Create Button */}
                      <Button
                        asChild
                        size="sm"
                        className="gap-2 font-heading bg-fadedGold hover:bg-fadedGold/90 text-warmCream-900"
                        data-testid="nav-create-btn"
                      >
                        <Link href="/create" prefetch={false}>
                          <Plus size={18} />
                          <span className="hidden sm:inline">Create</span>
                        </Link>
                      </Button>
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </nav>

      {/* Bottom Navigation Bar (Mobile Only) */}
      <nav aria-label="Mobile navigation" className="md:hidden fixed bottom-0 left-0 right-0 z-50 bg-warmCream-50/95 backdrop-blur-sm border-t border-warmCream-200 pb-safe">
        <div className="grid grid-cols-3 gap-1 px-2 py-2">
          {/* Home */}
          <Link
            href="/"
            prefetch={false}
            className={`flex flex-col items-center justify-center gap-1 py-3 px-4 rounded-xl transition-all ${pathname === '/'
                ? 'bg-fadedGold/20 text-sepiaInk'
                : 'text-warmCream-700 hover:bg-warmCream-200/50'
              }`}
            data-testid="bottom-nav-home"
          >
            <Home size={22} strokeWidth={pathname === '/' ? 2.5 : 2} />
            <span className="text-micro font-mono">Home</span>
          </Link>

          {/* Create */}
          <Link
            href="/create"
            prefetch={false}
            className={`flex flex-col items-center justify-center gap-1 py-3 px-4 rounded-xl transition-all ${pathname === '/create'
                ? 'bg-fadedGold/20 text-sepiaInk'
                : 'text-warmCream-700 hover:bg-warmCream-200/50'
              }`}
            data-testid="bottom-nav-create"
          >
            <Plus size={22} strokeWidth={pathname === '/create' ? 2.5 : 2} />
            <span className="text-micro font-mono">Create</span>
          </Link>

          {/* Dashboard or Sign In */}
          {!isLoading && (
            <>
              {session?.user ? (
                <Link
                  href="/dashboard"
                  className={`flex flex-col items-center justify-center gap-1 py-3 px-4 rounded-xl transition-all ${pathname === '/dashboard'
                      ? 'bg-fadedGold/20 text-sepiaInk'
                      : 'text-warmCream-700 hover:bg-warmCream-200/50'
                    }`}
                  data-testid="bottom-nav-dashboard"
                >
                  <LayoutDashboard size={22} strokeWidth={pathname === '/dashboard' ? 2.5 : 2} />
                  <span className="text-micro font-mono">Dashboard</span>
                </Link>
              ) : (
                <button
                  onClick={handleSignIn}
                  className="flex flex-col items-center justify-center gap-1 py-3 px-4 rounded-xl text-warmCream-700 hover:bg-warmCream-200/50 transition-all"
                  data-testid="bottom-nav-signin"
                >
                  <LogIn size={22} strokeWidth={2} />
                  <span className="text-micro font-mono">Sign In</span>
                </button>
              )}
            </>
          )}
        </div>
      </nav>
      <DraftTransitionModals />
      <Dialog
        open={Boolean(signOutError)}
        onOpenChange={(open) => {
          if (!open && !isSigningOut) {
            signOutTargetTagRef.current = undefined
            setSignOutSessionChanged(false)
            setSignOutError(null)
          }
        }}
      >
        <DialogContent
          role="alertdialog"
          className="bg-warmCream-50 border-warmCream-300 text-sepiaInk"
          data-testid="signout-error-dialog"
        >
          <DialogHeader>
            <DialogTitle className="font-heading text-h5">
              {signOutSessionChanged ? 'Active session changed' : 'Sign-out did not complete'}
            </DialogTitle>
            <DialogDescription className="font-body text-warmCream-700" role="alert">
              {signOutError}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex flex-col sm:flex-row gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                signOutTargetTagRef.current = undefined
                setSignOutSessionChanged(false)
                setSignOutError(null)
              }}
              disabled={isSigningOut}
              data-testid="signout-error-cancel-btn"
            >
              {signOutSessionChanged ? 'Close' : 'Stay Signed In'}
            </Button>
            {signOutSessionChanged ? (
              <Button
                type="button"
                onClick={() => {
                  if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
                    window.location.reload()
                  }
                }}
                className="bg-burntSienna text-warmCream-50 hover:bg-burntSienna/90"
                data-testid="signout-refresh-btn"
              >
                Refresh Page
              </Button>
            ) : (
              <Button
                type="button"
                onClick={() => {
                  void performCleanSignOut(true)
                }}
                disabled={isSigningOut}
                className="bg-burntSienna text-warmCream-50 hover:bg-burntSienna/90"
                data-testid="signout-retry-btn"
              >
                {isSigningOut ? 'Retrying...' : 'Retry Sign Out'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
