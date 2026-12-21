import { decode } from 'next-auth/jwt'
import { NextResponse, type NextRequest } from 'next/server'
import {
  buildForwardedCookieHeader,
  isSecureCookieContext,
  selectActiveSessionCookieFromHeader,
} from '@/lib/auth-cookies'

/**
 * 🌸 WishBloom Middleware - Edge-Level Route Protection & Session Cookie Resolution
 *
 * Resolves per-session `wb-session.<tag>` cookies (falling back to legacy
 * `next-auth.session-token` only when no scoped cookie exists) by picking the
 * newest decryptable token and forwarding it internally as NextAuth's session
 * cookie name. Authoritative MongoDB revocation validation still executes in
 * Node runtime on every protected route.
 */

// Define routes that require authentication
const protectedRoutes = ['/dashboard']

function hasStructuralEdgeSessionToken(token: unknown): boolean {
  if (!token || typeof token !== 'object') return false
  const candidate = token as { sid?: unknown; provider?: unknown; id?: unknown; sub?: unknown }
  const sidValid =
    typeof candidate.sid === 'string' && /^sid_[A-Za-z0-9_-]{24,64}$/.test(candidate.sid)
  const providerValid = candidate.provider === 'google' || candidate.provider === 'credentials'
  const idValid =
    (typeof candidate.id === 'string' && candidate.id.trim().length > 0) ||
    (typeof candidate.sub === 'string' && candidate.sub.trim().length > 0)
  return sidValid && providerValid && idValid
}

function isStaticOrPublicAsset(pathname: string): boolean {
  return (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/fonts') ||
    pathname.startsWith('/icons') ||
    pathname.startsWith('/audio') ||
    pathname.includes('.')
  )
}

function buildNextResponseWithCookie(req: NextRequest, forwardedCookie: string | null): NextResponse {
  if (forwardedCookie === null) {
    return NextResponse.next()
  }
  const requestHeaders = new Headers(req.headers)
  if (forwardedCookie) {
    requestHeaders.set('cookie', forwardedCookie)
  } else {
    requestHeaders.delete('cookie')
  }
  return NextResponse.next({ request: { headers: requestHeaders } })
}

export default async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl

  if (isStaticOrPublicAsset(pathname)) {
    return NextResponse.next()
  }

  const rawCookieHeader = req.headers.get('cookie')
  const isSecure = isSecureCookieContext({ requestUrl: req.url })
  const secret = process.env.NEXTAUTH_SECRET || process.env.AUTH_SECRET

  const selected = await selectActiveSessionCookieFromHeader({
    rawCookieHeader,
    secret,
    decodeToken: ({ token, secret: key }) => decode({ token, secret: key }),
  })

  // Forward the single newest surviving session token internally to Node API routes and SSR
  // whenever any session cookie is present (including unreadable cookies so Node fails closed,
  // and stripping superseded older cookies so they cannot resurrect after newer sign-out).
  const forwardedCookie =
    selected.kind === 'none'
      ? null
      : buildForwardedCookieHeader({
          rawCookieHeader,
          selectedGroup:
            selected.kind === 'superseded' ? null : selected.group,
          secure: isSecure,
        })

  if (pathname.startsWith('/api')) {
    return buildNextResponseWithCookie(req, forwardedCookie)
  }

  const isProtectedRoute = protectedRoutes.some((route) => pathname.startsWith(route))
  const token = selected.kind === 'selected' ? selected.token : null

  if (isProtectedRoute && !hasStructuralEdgeSessionToken(token)) {
    const signInUrl = new URL('/auth/signin', req.url)
    signInUrl.searchParams.set('callbackUrl', pathname)
    return NextResponse.redirect(signInUrl)
  }

  const res = buildNextResponseWithCookie(req, forwardedCookie)
  if (isProtectedRoute) {
    res.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
    res.headers.set('Vary', 'Cookie, Authorization')
  }
  return res
}

/**
 * Configure which routes this middleware should run on
 *
 * We use a matcher to avoid running middleware on static files
 */
export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public files (images, fonts, etc.)
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\..*).*)',
  ],
}
