import { NextResponse } from 'next/server'

/**
 * Cache-control headers preventing CDN, browser, or Service Worker reuse
 * of mutable or authorization-sensitive API responses.
 */
export const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
} as const

export const AUTH_NO_CACHE_HEADERS = {
  ...NO_CACHE_HEADERS,
  Vary: 'Cookie, Authorization',
} as const

function parseOrigin(value: string | null | undefined): string | null {
  if (!value || typeof value !== 'string') return null
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null
    }
    return url.origin
  } catch {
    return null
  }
}

export function getAllowedOrigins(request: Request): Set<string> {
  const origins = new Set<string>()

  const envOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => parseOrigin(o))
    .filter((o): o is string => Boolean(o))

  for (const origin of envOrigins) {
    origins.add(origin)
  }

  for (const candidate of [process.env.NEXTAUTH_URL, process.env.NEXT_PUBLIC_BASE_URL]) {
    const parsed = parseOrigin(candidate)
    if (parsed) {
      origins.add(parsed)
    }
  }

  // Always trust the exact request host + protocol when valid
  const reqUrlOrigin = parseOrigin(request.url)
  if (reqUrlOrigin) {
    origins.add(reqUrlOrigin)
  }

  const host = request.headers.get('x-forwarded-host') || request.headers.get('host')
  const proto = request.headers.get('x-forwarded-proto') || (reqUrlOrigin?.startsWith('https:') ? 'https' : 'http')
  if (host) {
    const hostOrigin = parseOrigin(`${proto}://${host}`)
    if (hostOrigin) {
      origins.add(hostOrigin)
    }
  }

  return origins
}

/**
 * Verify Origin / Referer / Sec-Fetch-Site headers for state-changing requests.
 * Rejects cross-origin browser mutation attempts (CSRF defense-in-depth).
 */
export function verifySameOrigin(request: Request): { ok: true } | { ok: false; reason: string } {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase()
  if (secFetchSite === 'cross-site') {
    return { ok: false, reason: 'Cross-site request rejected' }
  }

  const allowedOrigins = getAllowedOrigins(request)
  const originHeader = request.headers.get('origin')

  if (originHeader) {
    const parsedOrigin = parseOrigin(originHeader)
    if (!parsedOrigin || !allowedOrigins.has(parsedOrigin)) {
      return { ok: false, reason: 'Untrusted request origin' }
    }
    return { ok: true }
  }

  const refererHeader = request.headers.get('referer')
  if (refererHeader) {
    const parsedReferer = parseOrigin(refererHeader)
    if (!parsedReferer || !allowedOrigins.has(parsedReferer)) {
      return { ok: false, reason: 'Untrusted request referer' }
    }
    return { ok: true }
  }

  // If browser cookies are attached with neither Origin nor Referer, only allow explicit same-origin fetch metadata
  const hasCookie = Boolean(request.headers.get('cookie'))
  if (hasCookie && secFetchSite !== 'same-origin') {
    return { ok: false, reason: 'Missing origin metadata on authenticated browser request' }
  }

  return { ok: true }
}

export function jsonNoStore(
  body: unknown,
  init: { status?: number; varyAuth?: boolean } = {}
): NextResponse {
  const { status = 200, varyAuth = false } = init
  return NextResponse.json(body, {
    status,
    headers: varyAuth ? AUTH_NO_CACHE_HEADERS : NO_CACHE_HEADERS,
  })
}
