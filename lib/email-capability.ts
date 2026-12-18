import crypto from 'node:crypto'
import { env } from './env'
import { getAllowedOrigins } from './http-security'
import { isValidSlug, type SessionOwnershipState } from './ownership'

const EMAIL_SHARE_TOKEN_PREFIX = 'wb_email_v1'
const EMAIL_SHARE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

const RESERVED_TOP_LEVEL_SLUGS = new Set([
  'about',
  'api',
  'auth',
  'blog',
  'contact',
  'create',
  'create-memory',
  'dashboard',
  'how-it-works',
  'offline',
  'privacy',
  'terms',
])

export interface EmailShareCapabilityPayload {
  v: 1
  uniqueUrl: string
  scope: string
  iat: number
  exp: number
}

function getSigningSecret(): string {
  const secret = (env.NEXTAUTH_SECRET || process.env.NEXTAUTH_SECRET || '').trim()
  if (!secret || secret.length < 16) {
    throw new Error('Missing signing secret for email share capability')
  }
  return secret
}

function signPayload(encodedPayload: string): string {
  return crypto
    .createHmac('sha256', getSigningSecret())
    .update(encodedPayload)
    .digest('base64url')
}

function timingSafeStringEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) {
    return false
  }
  return crypto.timingSafeEqual(bufA, bufB)
}

/**
 * Issue a short-lived HMAC capability token authorizing sharing of a specific
 * newly created/published WishBloom without exposing an open relay.
 */
export function issueEmailShareToken(params: {
  uniqueUrl: string
  scope: string
  nowMs?: number
}): string {
  const iat = params.nowMs ?? Date.now()
  const payload: EmailShareCapabilityPayload = {
    v: 1,
    uniqueUrl: params.uniqueUrl,
    scope: params.scope,
    iat,
    exp: iat + EMAIL_SHARE_TTL_MS,
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = signPayload(encoded)
  return `${EMAIL_SHARE_TOKEN_PREFIX}.${encoded}.${sig}`
}

/**
 * Verify a share capability token against the target WishBloom slug and
 * caller's current server-verified session ownership scope.
 */
export function verifyEmailShareToken(params: {
  token: string
  uniqueUrl: string
  authState: SessionOwnershipState
  nowMs?: number
}): boolean {
  const { token, uniqueUrl, authState } = params
  if (!token || typeof token !== 'string') return false

  const parts = token.trim().split('.')
  if (parts.length !== 3) return false
  const [prefix, encoded, signature] = parts
  if (prefix !== EMAIL_SHARE_TOKEN_PREFIX || !encoded || !signature) {
    return false
  }

  let expectedSig: string
  try {
    expectedSig = signPayload(encoded)
  } catch {
    return false
  }

  if (!timingSafeStringEquals(expectedSig, signature)) {
    return false
  }

  let payload: EmailShareCapabilityPayload
  try {
    payload = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as EmailShareCapabilityPayload
  } catch {
    return false
  }

  if (
    !payload ||
    payload.v !== 1 ||
    typeof payload.uniqueUrl !== 'string' ||
    typeof payload.scope !== 'string' ||
    !Number.isFinite(payload.exp) ||
    !Number.isFinite(payload.iat)
  ) {
    return false
  }

  const nowMs = params.nowMs ?? Date.now()
  if (nowMs > payload.exp || payload.iat > nowMs + 60_000) {
    return false
  }

  if (payload.uniqueUrl !== uniqueUrl) {
    return false
  }

  if (payload.scope === 'anonymous') {
    return authState.status === 'anonymous'
  }

  return (
    authState.status === 'authenticated' &&
    authState.owner.ownerKey === payload.scope
  )
}

/**
 * Extract the canonical WishBloom slug from a share URL only if its origin
 * belongs to this application and its path points to a single non-reserved slug.
 */
export function extractTrustedWishBloomSlug(
  rawUrl: string,
  request: Request
): { slug: string; canonicalUrl: string } | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null

  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return null
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }
  if (parsed.username || parsed.password) {
    return null
  }
  if (parsed.search || parsed.hash) {
    return null
  }

  const allowedOrigins = getAllowedOrigins(request)
  if (!allowedOrigins.has(parsed.origin)) {
    return null
  }

  const trimmedPath = parsed.pathname.replace(/^\/+|\/+$/g, '')
  if (!trimmedPath || trimmedPath.includes('/')) {
    return null
  }
  if (RESERVED_TOP_LEVEL_SLUGS.has(trimmedPath.toLowerCase())) {
    return null
  }
  if (!isValidSlug(trimmedPath)) {
    return null
  }

  return {
    slug: trimmedPath,
    canonicalUrl: `${parsed.origin}/${trimmedPath}`,
  }
}
