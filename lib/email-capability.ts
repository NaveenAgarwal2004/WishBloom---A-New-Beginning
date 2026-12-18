import crypto from 'node:crypto'
import { env } from './env'
import { getAllowedOrigins, getTrustedAppOrigins } from './http-security'
import { isValidSlug, type SessionOwnershipState } from './ownership'

const EMAIL_SHARE_TOKEN_PREFIX = 'wb_email_v1'
const EMAIL_SHARE_HKDF_INFO = Buffer.from('wishbloom:email-share-capability:hmac:v1', 'utf8')
const EMAIL_SHARE_SIGNATURE_DOMAIN = 'wishbloom:email-share-token:v1'
const EMAIL_SHARE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
const MAX_CLOCK_SKEW_MS = 60_000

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
  jti: string
  uniqueUrl: string
  scope: string
  iat: number
  exp: number
}

export type EmailShareInspectionResult =
  | { valid: true; payload: EmailShareCapabilityPayload }
  | { valid: false; reason: string }

function getSigningKey(): Uint8Array {
  const rawSecret = (env.NEXTAUTH_SECRET || process.env.NEXTAUTH_SECRET || '').trim()
  if (!rawSecret || rawSecret.length < 16) {
    throw new Error('Missing signing secret for email share capability')
  }

  // Cryptographically separate capability signing from NextAuth session JWT verification
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(rawSecret, 'utf8'),
    Buffer.alloc(0),
    EMAIL_SHARE_HKDF_INFO,
    32
  )
  return new Uint8Array(derived)
}

function signPayload(encodedPayload: string): string {
  return crypto
    .createHmac('sha256', getSigningKey())
    .update(`${EMAIL_SHARE_SIGNATURE_DOMAIN}.${encodedPayload}`)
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
 * Issue a domain-separated, short-lived HMAC capability token with a unique
 * capability ID (`jti`) authorizing bounded sharing of a specific newly created
 * or published WishBloom.
 */
export function issueEmailShareToken(params: {
  uniqueUrl: string
  scope: string
  nowMs?: number
  jti?: string
}): string {
  const iat = params.nowMs ?? Date.now()
  const jti =
    params.jti && params.jti.trim().length >= 8
      ? params.jti.trim()
      : crypto.randomBytes(12).toString('base64url')

  const payload: EmailShareCapabilityPayload = {
    v: 1,
    jti,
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
 * Inspect and verify a share capability token against the target WishBloom slug,
 * caller's server-verified session ownership scope, and strict lifetime bounds.
 */
export function inspectEmailShareToken(params: {
  token: string
  uniqueUrl: string
  authState: SessionOwnershipState
  nowMs?: number
}): EmailShareInspectionResult {
  const { token, uniqueUrl, authState } = params
  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'Missing token' }
  }

  const parts = token.trim().split('.')
  if (parts.length !== 3) {
    return { valid: false, reason: 'Malformed capability token' }
  }

  const [prefix, encoded, signature] = parts
  if (prefix !== EMAIL_SHARE_TOKEN_PREFIX || !encoded || !signature) {
    return { valid: false, reason: 'Invalid token format' }
  }

  let expectedSig: string
  try {
    expectedSig = signPayload(encoded)
  } catch {
    return { valid: false, reason: 'Token verification unavailable' }
  }

  if (!timingSafeStringEquals(expectedSig, signature)) {
    return { valid: false, reason: 'Invalid capability signature' }
  }

  let payload: EmailShareCapabilityPayload
  try {
    payload = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as EmailShareCapabilityPayload
  } catch {
    return { valid: false, reason: 'Corrupt capability payload' }
  }

  if (
    !payload ||
    payload.v !== 1 ||
    typeof payload.jti !== 'string' ||
    payload.jti.trim().length < 8 ||
    typeof payload.uniqueUrl !== 'string' ||
    typeof payload.scope !== 'string' ||
    !Number.isFinite(payload.exp) ||
    !Number.isFinite(payload.iat)
  ) {
    return { valid: false, reason: 'Incomplete capability claims' }
  }

  if (payload.exp <= payload.iat || payload.exp - payload.iat > EMAIL_SHARE_TTL_MS) {
    return { valid: false, reason: 'Invalid capability lifetime bounds' }
  }

  const nowMs = params.nowMs ?? Date.now()
  if (nowMs >= payload.exp || payload.iat > nowMs + MAX_CLOCK_SKEW_MS) {
    return { valid: false, reason: 'Expired capability token' }
  }

  if (payload.uniqueUrl !== uniqueUrl) {
    return { valid: false, reason: 'Capability publication mismatch' }
  }

  if (payload.scope === 'anonymous') {
    return authState.status === 'anonymous'
      ? { valid: true, payload }
      : { valid: false, reason: 'Anonymous capability cannot be used by signed-in session' }
  }

  if (authState.status !== 'authenticated' || authState.owner.ownerKey !== payload.scope) {
    return { valid: false, reason: 'Capability owner mismatch' }
  }

  return { valid: true, payload }
}

/**
 * Boolean helper verifying a share capability token.
 */
export function verifyEmailShareToken(params: {
  token: string
  uniqueUrl: string
  authState: SessionOwnershipState
  nowMs?: number
}): boolean {
  return inspectEmailShareToken(params).valid
}

/**
 * Extract the canonical WishBloom slug from a share URL only if its origin
 * matches server-configured trusted application origins (never trusting
 * client-supplied X-Forwarded-* or Host headers) and points to one valid non-reserved slug.
 */
export function extractTrustedWishBloomSlug(
  rawUrl: string,
  request?: Request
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

  const trustedOrigins = getTrustedAppOrigins()
  const allowedOrigins = trustedOrigins.size > 0 ? trustedOrigins : getAllowedOrigins(request)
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
