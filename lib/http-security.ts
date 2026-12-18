import { NextResponse } from 'next/server'
import { env } from './env'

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

const SAFE_VERCEL_HOST_REGEX = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i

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

function addLoopbackAliasIfConfigured(origins: Set<string>): void {
  const existing = Array.from(origins)
  for (const origin of existing) {
    try {
      const parsed = new URL(origin)
      if (parsed.hostname === 'localhost') {
        origins.add(`${parsed.protocol}//127.0.0.1${parsed.port ? `:${parsed.port}` : ''}`)
      } else if (parsed.hostname === '127.0.0.1') {
        origins.add(`${parsed.protocol}//localhost${parsed.port ? `:${parsed.port}` : ''}`)
      }
    } catch {
      // Ignore malformed entry
    }
  }
}

/**
 * Resolve trusted application origins exclusively from server-controlled
 * configuration (`ALLOWED_ORIGINS`, `NEXTAUTH_URL`, `NEXT_PUBLIC_BASE_URL`,
 * and Vercel platform deployment environment variables). Never trusts
 * client-controllable `X-Forwarded-Host`, `X-Forwarded-Proto`, or `Host` headers.
 */
export function getTrustedAppOrigins(): Set<string> {
  const origins = new Set<string>()

  const allowedSources = [env.ALLOWED_ORIGINS, process.env.ALLOWED_ORIGINS]
  for (const rawAllowed of allowedSources) {
    if (!rawAllowed) continue
    for (const part of rawAllowed.split(',')) {
      const parsed = parseOrigin(part)
      if (parsed) {
        origins.add(parsed)
      }
    }
  }

  for (const candidate of [
    env.NEXTAUTH_URL,
    env.NEXT_PUBLIC_BASE_URL,
    process.env.NEXTAUTH_URL,
    process.env.NEXT_PUBLIC_BASE_URL,
  ]) {
    const parsed = parseOrigin(candidate)
    if (parsed) {
      origins.add(parsed)
    }
  }

  for (const platformHost of [
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    process.env.VERCEL_BRANCH_URL,
    process.env.VERCEL_URL,
  ]) {
    if (platformHost && SAFE_VERCEL_HOST_REGEX.test(platformHost.trim())) {
      const parsed = parseOrigin(`https://${platformHost.trim()}`)
      if (parsed) {
        origins.add(parsed)
      }
    }
  }

  addLoopbackAliasIfConfigured(origins)
  return origins
}

export function getAllowedOrigins(request?: Request): Set<string> {
  const configured = getTrustedAppOrigins()
  if (configured.size > 0) {
    return configured
  }

  // Fallback to exact Request URL origin only if server config is completely empty
  const fallback = new Set<string>()
  const reqUrlOrigin = parseOrigin(request?.url)
  if (reqUrlOrigin) {
    fallback.add(reqUrlOrigin)
    addLoopbackAliasIfConfigured(fallback)
  }
  return fallback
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
