import NextAuth from 'next-auth'
import { decode } from 'next-auth/jwt'
import { authOptions } from '@/lib/auth'
import {
  buildClearedCookieHeadersForGroup,
  buildClearedFloorCookieHeader,
  buildSetSessionFloorCookieHeader,
  extractSessionCookieGroups,
  getScopedSessionCookieName,
  getSessionFloorCookieName,
  isLegacySessionSetCookie,
  isSecureCookieContext,
  renameSessionSetCookie,
  selectActiveSessionCookieFromHeader,
  type SessionCookieGroup,
  type SessionFloorEntry,
} from '@/lib/auth-cookies'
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

const SESSION_UI_TAG_REGEX = /^[a-f0-9]{16}$/i

function getSetCookieList(sourceHeaders: Headers): string[] {
  if (typeof sourceHeaders.getSetCookie === 'function') {
    return sourceHeaders.getSetCookie()
  }
  const single = sourceHeaders.get('set-cookie')
  return single ? [single] : []
}

function buildSessionChangedResponse(message?: string): Response {
  const headers = new Headers(AUTH_NO_CACHE_HEADERS)
  headers.set('Content-Type', 'application/json')
  return new Response(
    JSON.stringify({
      success: false,
      code: 'SESSION_CHANGED',
      error:
        message ||
        'Your active session changed in another tab before sign-out completed. No session was signed out and your drafts were kept.',
    }),
    { status: 409, headers }
  )
}

function buildLegacyFallbackClearHeaders(isSecureEnv: boolean): string[] {
  const secureAttr = isSecureEnv ? '; Secure' : ''
  const name = isSecureEnv ? '__Secure-next-auth.session-token' : 'next-auth.session-token'
  return [`${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secureAttr}`]
}

function buildFilteredResponseHeaders(
  sourceHeaders: Headers,
  options: {
    dropSessionCookies: boolean
    extraSetCookies?: string[]
  }
): Headers {
  const headers = new Headers()

  sourceHeaders.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return
    headers.set(key, value)
  })

  for (const cookie of getSetCookieList(sourceHeaders)) {
    if (options.dropSessionCookies && isLegacySessionSetCookie(cookie)) {
      continue
    }
    headers.append('Set-Cookie', cookie)
  }

  for (const extra of options.extraSetCookies ?? []) {
    headers.append('Set-Cookie', extra)
  }

  for (const [k, v] of Object.entries(AUTH_NO_CACHE_HEADERS)) {
    headers.set(k, v)
  }

  return headers
}

/**
 * Reassemble outgoing NextAuth `next-auth.session-token(.N)?` Set-Cookie headers,
 * derive the authoritative session UI tag from the newly minted/refreshed JWT's `sid`,
 * and rewrite them to `(?:__Secure-)?wb-session.<tag>(.N)?`.
 * Returns `null` if a legacy session cookie was emitted but cannot be bound to a valid `sid` tag.
 */
async function rewriteOutgoingSessionCookies(params: {
  sourceHeaders: Headers
  secret: string | undefined
  isSecure: boolean
  emitFloorCookie?: boolean
  clearPreviousGroups?: SessionCookieGroup[]
  clearPreviousFloorEntries?: SessionFloorEntry[]
}): Promise<{ ok: true; hasLegacyCookie: boolean; headers: Headers } | { ok: false }> {
  const setCookies = getSetCookieList(params.sourceHeaders)
  const legacySessionCookies = setCookies.filter((line) => isLegacySessionSetCookie(line))

  if (legacySessionCookies.length === 0) {
    return {
      ok: true,
      hasLegacyCookie: false,
      headers: buildFilteredResponseHeaders(params.sourceHeaders, { dropSessionCookies: false }),
    }
  }

  // Extract token value from outgoing Set-Cookie header(s) (ignore clearing headers with empty values)
  const rawPairLines = legacySessionCookies.map((line) => line.split(';')[0]).join('; ')
  const groups = extractSessionCookieGroups(rawPairLines)
  if (groups.length === 0) {
    // Clearing-only Set-Cookie header(s) — drop legacy wildcard clears so callers control exact target group
    return {
      ok: true,
      hasLegacyCookie: true,
      headers: buildFilteredResponseHeaders(params.sourceHeaders, { dropSessionCookies: true }),
    }
  }

  const secret = (params.secret || '').trim()
  if (!secret) {
    return { ok: false }
  }

  let decoded: { sid?: unknown; sessionIssuedAt?: unknown; iat?: unknown } | null = null
  try {
    decoded = await decode({ token: groups[0].tokenValue, secret })
  } catch {
    decoded = null
  }
  const tag = deriveSessionUiTag(decoded?.sid)
  if (!tag) {
    return { ok: false }
  }

  const rewritten: string[] = []
  for (const line of legacySessionCookies) {
    const renamed = renameSessionSetCookie({
      setCookieHeader: line,
      tag,
      secure: params.isSecure,
    })
    if (renamed) {
      rewritten.push(renamed)
    }
  }

  if (params.emitFloorCookie) {
    const issuedAtMs =
      typeof decoded?.sessionIssuedAt === 'number' && Number.isFinite(decoded.sessionIssuedAt)
        ? decoded.sessionIssuedAt
        : typeof decoded?.iat === 'number' && Number.isFinite(decoded.iat)
          ? decoded.iat * 1000
          : Date.now()
    const floorHeader = await buildSetSessionFloorCookieHeader({
      tag,
      issuedAtMs,
      secret,
      secure: params.isSecure,
    })
    if (!floorHeader) {
      return { ok: false }
    }
    rewritten.push(floorHeader)
  }

  // Only clear stale session & floor cookies that were ALREADY present in the sign-in request's
  // Cookie header (never touching a concurrent login that completed after this request started).
  const targetBaseName = getScopedSessionCookieName(tag, params.isSecure)
  for (const prevGroup of params.clearPreviousGroups ?? []) {
    if (prevGroup.baseName.toLowerCase() === targetBaseName.toLowerCase()) {
      continue
    }
    rewritten.push(
      ...buildClearedCookieHeadersForGroup({ group: prevGroup, secure: params.isSecure })
    )
  }
  const targetFloorName = getSessionFloorCookieName(tag, params.isSecure)
  for (const prevFloor of params.clearPreviousFloorEntries ?? []) {
    if (prevFloor.name.toLowerCase() === targetFloorName.toLowerCase()) {
      continue
    }
    rewritten.push(buildClearedFloorCookieHeader({ entry: prevFloor, secure: params.isSecure }))
  }

  return {
    ok: true,
    hasLegacyCookie: true,
    headers: buildFilteredResponseHeaders(params.sourceHeaders, {
      dropSessionCookies: true,
      extraSetCookies: rewritten,
    }),
  }
}

async function handleNextAuthRequest(request: Request, context: RouteContext): Promise<Response> {
  const resolvedParams = await context.params
  const action = resolvedParams?.nextauth?.[0]
  const trace: AuthRouteTrace = {}
  const isSecure = isSecureCookieContext({ requestUrl: request.url })
  const secret = env.NEXTAUTH_SECRET || process.env.NEXTAUTH_SECRET
  const rawCookieHeader = request.headers.get('cookie')

  const selected = await selectActiveSessionCookieFromHeader({
    rawCookieHeader,
    secret,
    decodeToken: ({ token, secret: key }) => decode({ token, secret: key }),
  })

  if (action === 'signout' && request.method === 'POST') {
    let rawExpectedTag: string | null = null
    let expectedTagPresent = false
    try {
      const contentType = request.headers.get('content-type') || ''
      if (contentType.includes('application/x-www-form-urlencoded')) {
        const text = await request.clone().text()
        const form = new URLSearchParams(text)
        if (form.has('expectedSessionTag')) {
          expectedTagPresent = true
          rawExpectedTag = (form.get('expectedSessionTag') || '').trim()
        }
      }
    } catch {
      expectedTagPresent = true
      rawExpectedTag = ''
    }

    // Fail closed when expectedSessionTag is malformed (even if no cookie is present)
    if (expectedTagPresent && (!rawExpectedTag || !SESSION_UI_TAG_REGEX.test(rawExpectedTag))) {
      return buildSessionChangedResponse()
    }

    const edgeUnavailable = request.headers.get('x-wb-edge-verification') === 'unavailable'

    // Fail closed without clearing cookies when cryptographic session/floor
    // verification is temporarily unavailable (at Edge or Node).
    if (edgeUnavailable || selected.kind === 'verification_unavailable') {
      const headers = new Headers(AUTH_NO_CACHE_HEADERS)
      headers.set('Content-Type', 'application/json')
      for (const [k, v] of Object.entries(NO_CACHE_HEADERS)) {
        headers.set(k, v)
      }
      return new Response(
        JSON.stringify({
          success: false,
          code: 'SIGNOUT_REVOCATION_UNAVAILABLE',
          error:
            'Unable to complete secure sign-out because session verification is unavailable. Please try again.',
        }),
        { status: 503, headers }
      )
    }

    // Whenever any session cookie exists on sign-out, strictly require a decryptable
    // non-superseded session token with a valid `sid` tag matching `expectedSessionTag`.
    if (selected.kind === 'unreadable' || selected.kind === 'superseded') {
      return buildSessionChangedResponse()
    }
    if (selected.kind === 'selected') {
      if (!rawExpectedTag || !SESSION_UI_TAG_REGEX.test(rawExpectedTag)) {
        return buildSessionChangedResponse()
      }
      const actualTag = deriveSessionUiTag(selected.token?.sid)
      if (!actualTag || actualTag.toLowerCase() !== rawExpectedTag.toLowerCase()) {
        return buildSessionChangedResponse()
      }
    }
  }

  if (
    action === 'session' &&
    (request.headers.get('x-wb-edge-verification') === 'unavailable' ||
      selected.kind === 'verification_unavailable')
  ) {
    const headers = new Headers(AUTH_NO_CACHE_HEADERS)
    headers.set('Content-Type', 'application/json')
    return new Response(
      JSON.stringify({
        error: 'Session verification unavailable',
        code: 'SESSION_VERIFICATION_UNAVAILABLE',
      }),
      { status: 503, headers }
    )
  }

  // Pass the original NextRequest straight into NextAuth (middleware.ts forwards the
  // winning token under NextAuth's expected cookie name for `next/headers`).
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

    const legacyFloorClears = selected.legacyFloorEntries.map((entry) =>
      buildClearedFloorCookieHeader({ entry, secure: isSecure })
    )

    if (selected.kind === 'superseded') {
      const clearHeaders = [
        ...selected.supersededGroups.flatMap((group) =>
          buildClearedCookieHeadersForGroup({ group, secure: isSecure })
        ),
        ...legacyFloorClears,
      ]
      const headers = buildFilteredResponseHeaders(response.headers, {
        dropSessionCookies: true,
        extraSetCookies: clearHeaders,
      })
      return new Response('{}', { status: 200, headers })
    }

    if (
      selected.kind === 'unreadable' ||
      sessionCheck?.status === 'revoked' ||
      sessionCheck?.status === 'ambiguous'
    ) {
      const clearHeaders =
        selected.kind === 'unreadable'
          ? [
              ...buildClearedCookieHeadersForGroup({ group: selected.group, secure: isSecure }),
              ...legacyFloorClears,
            ]
          : selected.kind === 'selected'
            ? [
                ...buildClearedCookieHeadersForGroup({ group: selected.group, secure: isSecure }),
                ...selected.supersededGroups.flatMap((group) =>
                  buildClearedCookieHeadersForGroup({ group, secure: isSecure })
                ),
                ...legacyFloorClears,
              ]
            : [...buildLegacyFallbackClearHeaders(isSecure), ...legacyFloorClears]
      const headers = buildFilteredResponseHeaders(response.headers, {
        dropSessionCookies: true,
        extraSetCookies: clearHeaders,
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
        const clearHeaders =
          selected.kind === 'selected'
            ? buildClearedCookieHeadersForGroup({ group: selected.group, secure: isSecure })
            : buildLegacyFallbackClearHeaders(isSecure)
        const headers = buildFilteredResponseHeaders(response.headers, {
          dropSessionCookies: true,
          extraSetCookies: clearHeaders,
        })
        return new Response('{}', { status: 200, headers })
      }
    }

    const rewritten = await rewriteOutgoingSessionCookies({
      sourceHeaders: response.headers,
      secret,
      isSecure,
    })
    if (!rewritten.ok) {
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

    for (const extra of legacyFloorClears) {
      rewritten.headers.append('Set-Cookie', extra)
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: rewritten.headers,
    })
  }

  if (action === 'callback') {
    const rewritten = await rewriteOutgoingSessionCookies({
      sourceHeaders: response.headers,
      secret,
      isSecure,
      emitFloorCookie: true,
      clearPreviousGroups: selected.allGroups,
      clearPreviousFloorEntries: [...selected.floorEntries, ...selected.legacyFloorEntries],
    })
    if (!rewritten.ok) {
      const headers = buildFilteredResponseHeaders(response.headers, {
        dropSessionCookies: true,
      })
      return new Response(
        JSON.stringify({
          error: 'Unable to establish secure session cookie',
          code: 'SESSION_COOKIE_BIND_FAILED',
        }),
        { status: 500, headers }
      )
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: rewritten.headers,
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
          error:
            'Unable to complete secure sign-out because session revocation failed. Please try again.',
        }),
        { status: 503, headers }
      )
    }

    // Only clear the exact revoked session cookie group after MongoDB revocation succeeded.
    // If a verified session was present on sign-out, require explicit revocation confirmation
    // rather than returning a false HTTP 200 success.
    const rawBody = await response.text().catch(() => '')
    let parsedBody: Record<string, unknown> | null = null
    if (rawBody) {
      try {
        const candidate = JSON.parse(rawBody)
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsedBody = candidate as Record<string, unknown>
        }
      } catch {
        parsedBody = null
      }
    }

    if (selected.kind === 'selected' && trace.signout?.status !== 'revoked') {
      const headers = buildFilteredResponseHeaders(response.headers, {
        dropSessionCookies: true,
      })
      for (const [k, v] of Object.entries(NO_CACHE_HEADERS)) {
        headers.set(k, v)
      }
      const isCsrfFailure =
        typeof parsedBody?.url === 'string' && /csrf=|error=/i.test(parsedBody.url)
      if (isCsrfFailure) {
        return new Response(
          JSON.stringify({
            success: false,
            code: 'CSRF_FAILED',
            error: 'Sign-out security token expired or did not match. Please retry signing out.',
          }),
          { status: 403, headers }
        )
      }
      return new Response(
        JSON.stringify({
          success: false,
          code: 'SIGNOUT_REVOCATION_UNAVAILABLE',
          error:
            'Unable to complete secure sign-out because session revocation was not confirmed. Please try again.',
        }),
        { status: 503, headers }
      )
    }

    const canClearSelectedGroup =
      trace.signout?.status === 'revoked' && selected.kind === 'selected'
    const clearHeaders = canClearSelectedGroup
      ? buildClearedCookieHeadersForGroup({ group: selected.group, secure: isSecure })
      : []

    const headers = buildFilteredResponseHeaders(response.headers, {
      dropSessionCookies: true,
      extraSetCookies: clearHeaders,
    })
    if (parsedBody) {
      return new Response(
        JSON.stringify({
          ...parsedBody,
          success: true,
          revoked: trace.signout?.status === 'revoked',
        }),
        {
          status: response.status,
          statusText: response.statusText,
          headers,
        }
      )
    }
    return new Response(rawBody, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  return response
}

export { handleNextAuthRequest as GET, handleNextAuthRequest as POST }
