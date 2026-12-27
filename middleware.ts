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

const EDGE_VERIFICATION_HEADER = 'x-wb-edge-verification'
const PROTECTED_OR_MIXED_API_PREFIXES = [
  '/api/drafts',
  '/api/wishblooms',
  '/api/user',
  '/api/admin',
  '/api/blog',
  '/api/email',
  '/api/upload',
]

function isProtectedOrMixedApi(pathname: string): boolean {
  return PROTECTED_OR_MIXED_API_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  )
}

function buildEdgeUnavailableResponse(isSignOut: boolean): NextResponse {
  const body = isSignOut
    ? {
        success: false,
        code: 'SIGNOUT_REVOCATION_UNAVAILABLE',
        error:
          'Unable to complete secure sign-out because session verification is unavailable. Please try again.',
      }
    : {
        error: 'Session verification unavailable',
        code: 'SESSION_VERIFICATION_UNAVAILABLE',
      }

  const res = NextResponse.json(body, { status: 503 })
  res.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  res.headers.set('Pragma', 'no-cache')
  res.headers.set('Expires', '0')
  res.headers.set('Vary', 'Cookie, Authorization')
  return res
}

function buildNextResponseWithCookie(
  req: NextRequest,
  forwardedCookie: string | null,
  edgeVerificationUnavailable = false
): NextResponse {
  if (forwardedCookie === null && !edgeVerificationUnavailable && !req.headers.has(EDGE_VERIFICATION_HEADER)) {
    return NextResponse.next()
  }
  const requestHeaders = new Headers(req.headers)
  requestHeaders.delete(EDGE_VERIFICATION_HEADER)
  if (edgeVerificationUnavailable) {
    requestHeaders.set(EDGE_VERIFICATION_HEADER, 'unavailable')
  }
  if (forwardedCookie !== null) {
    if (forwardedCookie) {
      requestHeaders.set('cookie', forwardedCookie)
    } else {
      requestHeaders.delete('cookie')
    }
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

  if (selected.kind === 'verification_unavailable') {
    if (pathname === '/api/auth/signout' && req.method === 'POST') {
      return buildEdgeUnavailableResponse(true)
    }
    if (pathname === '/api/auth/session' || isProtectedOrMixedApi(pathname)) {
      return buildEdgeUnavailableResponse(false)
    }
  }

  // Forward ONLY a cryptographically verified, non-superseded winning session token
  // internally to Node API routes and SSR. Unverified, unreadable, or superseded
  // candidates must never be forwarded as NextAuth's session cookie.
  const forwardedCookie =
    selected.kind === 'none'
      ? null
      : buildForwardedCookieHeader({
          rawCookieHeader,
          selectedGroup:
            selected.kind === 'selected' ? selected.group : null,
          secure: isSecure,
        })

  const edgeUnavailable = selected.kind === 'verification_unavailable'

  if (pathname.startsWith('/api')) {
    return buildNextResponseWithCookie(req, forwardedCookie, edgeUnavailable)
  }

  const isProtectedRoute = protectedRoutes.some((route) => pathname.startsWith(route))
  const token = selected.kind === 'selected' ? selected.token : null

  if (isProtectedRoute && !hasStructuralEdgeSessionToken(token)) {
    const signInUrl = new URL('/auth/signin', req.url)
    signInUrl.searchParams.set('callbackUrl', pathname)
    return NextResponse.redirect(signInUrl)
  }

  const res = buildNextResponseWithCookie(req, forwardedCookie, edgeUnavailable)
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
