import NextAuth from 'next-auth'
import { getToken } from 'next-auth/jwt'
import { authOptions } from '@/lib/auth'
import { runWithAuthRouteTrace, type AuthRouteTrace } from '@/lib/auth-route-context'
import { AUTH_NO_CACHE_HEADERS, NO_CACHE_HEADERS } from '@/lib/http-security'
import { env } from '@/lib/env'
import { deriveSessionUiTag, verifyServerSession } from '@/lib/session-registry'

type RouteContext = {
  params: Promise<{ nextauth?: string[] }>
}

const handler = NextAuth(authOptions) as unknown as (
  request: Request,
  context: RouteContext
) => Promise<Response>

const SESSION_COOKIE_REGEX = /^(?:__Secure-)?next-auth\.session-token(?:\.\d+)?=/i

function buildClearedSessionCookieHeaders(request: Request): string[] {
  const names = new Set<string>(['next-auth.session-token'])
  const isSecureEnv =
    request.url.startsWith('https://') ||
    (process.env.NEXTAUTH_URL || '').startsWith('https://') ||
    Boolean(process.env.VERCEL)

  if (isSecureEnv) {
    names.add('__Secure-next-auth.session-token')
  }

  const rawCookieHeader = request.headers.get('cookie') || ''
  for (const part of rawCookieHeader.split(';')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0) continue
    const cookieName = part.slice(0, eqIdx).trim()
    if (/^(?:__Secure-)?next-auth\.session-token(?:\.\d+)?$/i.test(cookieName)) {
      names.add(cookieName)
    }
  }

  const cleared: string[] = []
  for (const cookieName of names) {
    const secureAttr = cookieName.startsWith('__Secure-') || isSecureEnv ? '; Secure' : ''
    cleared.push(`${cookieName}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secureAttr}`)
  }
  return cleared
}

function buildFilteredResponseHeaders(
  sourceHeaders: Headers,
  options: { dropSessionCookies: boolean; clearSessionCookies?: Request }
): Headers {
  const headers = new Headers()

  sourceHeaders.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return
    headers.set(key, value)
  })

  const setCookies =
    typeof sourceHeaders.getSetCookie === 'function'
      ? sourceHeaders.getSetCookie()
      : sourceHeaders.get('set-cookie')
        ? [sourceHeaders.get('set-cookie') as string]
        : []

  for (const cookie of setCookies) {
    if (options.dropSessionCookies && SESSION_COOKIE_REGEX.test(cookie.trim())) {
      continue
    }
    headers.append('Set-Cookie', cookie)
  }

  if (options.clearSessionCookies) {
    for (const cleared of buildClearedSessionCookieHeaders(options.clearSessionCookies)) {
      headers.append('Set-Cookie', cleared)
    }
  }

  for (const [k, v] of Object.entries(AUTH_NO_CACHE_HEADERS)) {
    headers.set(k, v)
  }

  return headers
}

async function handleNextAuthRequest(request: Request, context: RouteContext): Promise<Response> {
  const resolvedParams = await context.params
  const action = resolvedParams?.nextauth?.[0]
  const trace: AuthRouteTrace = {}

  // Optimistic cross-tab sign-out precondition: if a delayed sign-out request carries
  // expectedSessionTag from an older session while the browser cookie now belongs to a
  // newer session, refuse to revoke or clear the newer session cookie.
  if (action === 'signout' && request.method === 'POST') {
    let expectedSessionTag = ''
    try {
      const contentType = request.headers.get('content-type') || ''
      if (contentType.includes('application/x-www-form-urlencoded')) {
        const rawBody = await request.clone().text()
        expectedSessionTag = (new URLSearchParams(rawBody).get('expectedSessionTag') || '').trim()
      }
    } catch {
      expectedSessionTag = ''
    }

    if (/^[a-f0-9]{16}$/i.test(expectedSessionTag)) {
      try {
        const token = await getToken({
          req: request as never,
          secret: env.NEXTAUTH_SECRET || process.env.NEXTAUTH_SECRET,
        })
        const actualTag = deriveSessionUiTag(token?.sid)
        if (actualTag && actualTag.toLowerCase() !== expectedSessionTag.toLowerCase()) {
          const headers = new Headers(AUTH_NO_CACHE_HEADERS)
          headers.set('Content-Type', 'application/json')
          return new Response(
            JSON.stringify({
              success: false,
              code: 'SESSION_CHANGED',
              error:
                'Your active session changed in another tab before sign-out completed. The newer session was preserved.',
            }),
            { status: 409, headers }
          )
        }
      } catch {
        // Proceed to normal NextAuth signout if token inspection fails
      }
    }
  }

  const response = await runWithAuthRouteTrace(trace, () => handler(request, context))

  if (action === 'session') {
    const sessionCheck = trace.sessionCheck

    if (sessionCheck?.status === 'unavailable') {
      const headers = buildFilteredResponseHeaders(response.headers, {
        dropSessionCookies: true,
      })
      return new Response(
        JSON.stringify({
          error: 'Session verification unavailable',
          code: 'SESSION_VERIFICATION_UNAVAILABLE',
        }),
        { status: 503, headers }
      )
    }

    if (sessionCheck?.status === 'revoked' || sessionCheck?.status === 'ambiguous') {
      const headers = buildFilteredResponseHeaders(response.headers, {
        dropSessionCookies: true,
        clearSessionCookies: request,
      })
      return new Response('{}', { status: 200, headers })
    }

    // Post-encode TOCTOU guard: re-verify active sid before releasing a refreshed session cookie
    if (
      sessionCheck?.status === 'active' &&
      sessionCheck.sid &&
      sessionCheck.provider &&
      sessionCheck.accountId
    ) {
      const postCheck = await verifyServerSession({
        sid: sessionCheck.sid,
        provider: sessionCheck.provider,
        accountId: sessionCheck.accountId,
      })

      if (postCheck.status === 'unavailable') {
        const headers = buildFilteredResponseHeaders(response.headers, {
          dropSessionCookies: true,
        })
        return new Response(
          JSON.stringify({
            error: 'Session verification unavailable',
            code: 'SESSION_VERIFICATION_UNAVAILABLE',
          }),
          { status: 503, headers }
        )
      }

      if (postCheck.status === 'revoked') {
        const headers = buildFilteredResponseHeaders(response.headers, {
          dropSessionCookies: true,
          clearSessionCookies: request,
        })
        return new Response('{}', { status: 200, headers })
      }
    }

    const headers = buildFilteredResponseHeaders(response.headers, {
      dropSessionCookies: false,
    })
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  if (action === 'signout' && request.method === 'POST') {
    if (trace.signout?.status === 'failed') {
      const headers = buildFilteredResponseHeaders(response.headers, {
        dropSessionCookies: true,
      })
      for (const [k, v] of Object.entries(NO_CACHE_HEADERS)) {
        headers.set(k, v)
      }
      return new Response(
        JSON.stringify({
          success: false,
          code: 'SIGNOUT_REVOCATION_UNAVAILABLE',
          error: 'Unable to complete secure sign-out because session revocation failed. Please try again.',
        }),
        { status: 503, headers }
      )
    }

    const headers = buildFilteredResponseHeaders(response.headers, {
      dropSessionCookies: false,
    })
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  return response
}

export { handleNextAuthRequest as GET, handleNextAuthRequest as POST }
