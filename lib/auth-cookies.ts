/**
 * Edge- and Node-safe session cookie helpers.
 *
 * Uses per-session tag-named HttpOnly cookies (`wb-session.<tag>` or
 * `__Secure-wb-session.<tag>` in secure environments, plus `.N` chunks when
 * needed) so a delayed sign-out or session-refresh response for an older
 * session `sid_A` can ONLY clear or refresh `wb-session.<tag_A>` and can NEVER
 * clear or overwrite a newer session `wb-session.<tag_B>` in the browser jar
 * under RFC 6265.
 *
 * Authorization NEVER trusts the `<tag>` in the cookie name. Every candidate
 * JWE is decrypted with NEXTAUTH_SECRET and verified server-side against the
 * authoritative MongoDB AuthSession registry.
 *
 * Keep this module free of Node-only imports (`node:crypto`, Mongoose, env)
 * so Next.js Edge middleware can import it directly.
 */

export const SCOPED_SESSION_COOKIE_PREFIX = 'wb-session.'
export const SECURE_SCOPED_SESSION_COOKIE_PREFIX = '__Secure-wb-session.'
export const SESSION_FLOOR_COOKIE_PREFIX = 'wb-floor.'
export const SECURE_SESSION_FLOOR_COOKIE_PREFIX = '__Secure-wb-floor.'
export const LEGACY_SESSION_COOKIE_NAME = 'next-auth.session-token'
export const SECURE_LEGACY_SESSION_COOKIE_NAME = '__Secure-next-auth.session-token'
export const SESSION_FLOOR_MAX_AGE_SECONDS = 7 * 24 * 60 * 60
export const SESSION_FLOOR_MAX_AGE_MS = SESSION_FLOOR_MAX_AGE_SECONDS * 1000
export const SESSION_FLOOR_CLOCK_SKEW_MS = 5 * 60 * 1000

const SCOPED_COOKIE_NAME_REGEX = /^((?:__Secure-)?wb-session\.([a-f0-9]{16}))(?:\.(\d+))?$/i
const FLOOR_COOKIE_NAME_REGEX = /^((?:__Secure-)?wb-floor\.([a-f0-9]{16}))$/i
const FLOOR_SIGNED_VALUE_REGEX = /^v1\.(\d{12,15})\.([A-Za-z0-9_-]{43})$/
const FLOOR_LEGACY_UNSIGNED_VALUE_REGEX = /^\d{10,16}$/
const LEGACY_COOKIE_NAME_REGEX = /^((?:__Secure-)?next-auth\.session-token)(?:\.(\d+))?$/i
const SESSION_TAG_REGEX = /^[a-f0-9]{16}$/i

const FLOOR_HKDF_SALT = 'wishbloom:session-floor:hkdf-salt:v1'
const FLOOR_HKDF_INFO = 'wishbloom:session-floor:hmac-key:v1'

export const ANY_SESSION_COOKIE_SET_REGEX =
  /^(?:__Secure-)?(?:wb-session\.[a-f0-9]{16}|next-auth\.session-token)(?:\.\d+)?=/i

export interface ParsedCookiePair {
  name: string
  value: string
  order: number
}

export interface SessionFloorEntry {
  name: string
  tag: string
  issuedAtMs: number
  isSecurePrefix: boolean
}

export interface SessionCookieGroup {
  /** Base cookie name without chunk suffix (e.g. `wb-session.0123456789abcdef` or `next-auth.session-token`). */
  baseName: string
  /** Optional 16-hex UI correlation tag parsed from `wb-session.<tag>`. */
  tag?: string
  /** True when the cookie uses the `__Secure-` prefix. */
  isSecurePrefix: boolean
  /** True when this group uses per-session `wb-session.<tag>` naming. */
  isScoped: boolean
  /** Exact chunk cookie names observed on the request (including unchunked baseName). */
  cookieNames: string[]
  /** Reassembled raw JWE string across chunks in ascending numeric order. */
  tokenValue: string
  /** Highest cookie order observed in the incoming Cookie header (RFC 6265 creation tie-break). */
  lastOrder: number
}

export interface DecodedTokenLike {
  sid?: unknown
  sessionIssuedAt?: unknown
  iat?: unknown
  [key: string]: unknown
}

export type SelectedSessionCookieResult =
  | {
      kind: 'selected'
      group: SessionCookieGroup
      token: DecodedTokenLike
      issuedAtMs: number
      allGroups: SessionCookieGroup[]
      floorEntries: SessionFloorEntry[]
      legacyFloorEntries: SessionFloorEntry[]
      supersededGroups: SessionCookieGroup[]
    }
  | {
      kind: 'superseded'
      supersededGroups: SessionCookieGroup[]
      allGroups: SessionCookieGroup[]
      floorEntries: SessionFloorEntry[]
      legacyFloorEntries: SessionFloorEntry[]
    }
  | {
      kind: 'unreadable'
      group: SessionCookieGroup
      allGroups: SessionCookieGroup[]
      floorEntries: SessionFloorEntry[]
      legacyFloorEntries: SessionFloorEntry[]
    }
  | {
      kind: 'verification_unavailable'
      allGroups: SessionCookieGroup[]
      floorEntries: SessionFloorEntry[]
      legacyFloorEntries: SessionFloorEntry[]
    }
  | {
      kind: 'none'
      allGroups: SessionCookieGroup[]
      floorEntries: SessionFloorEntry[]
      legacyFloorEntries: SessionFloorEntry[]
    }

export function isSecureCookieContext(params?: {
  requestUrl?: string
  nextAuthUrl?: string
  vercel?: string
}): boolean {
  const reqUrl = params?.requestUrl ?? ''
  const nextAuthUrl = params?.nextAuthUrl ?? process.env.NEXTAUTH_URL ?? ''
  const vercel = params?.vercel ?? process.env.VERCEL ?? ''
  return reqUrl.startsWith('https://') || nextAuthUrl.startsWith('https://') || Boolean(vercel)
}

export function getScopedSessionCookieName(tag: string, secure: boolean): string {
  const normalized = tag.trim().toLowerCase()
  return `${secure ? SECURE_SCOPED_SESSION_COOKIE_PREFIX : SCOPED_SESSION_COOKIE_PREFIX}${normalized}`
}

export function getSessionFloorCookieName(tag: string, secure: boolean): string {
  const normalized = tag.trim().toLowerCase()
  return `${secure ? SECURE_SESSION_FLOOR_COOKIE_PREFIX : SESSION_FLOOR_COOKIE_PREFIX}${normalized}`
}

const textEncoder = new TextEncoder()

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4)
    const binary = atob(padded)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i)
    }
    return out
  } catch {
    return null
  }
}

function getSubtleCrypto(): SubtleCrypto | null {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (!cryptoObj || !cryptoObj.subtle) {
    return null
  }
  return cryptoObj.subtle
}

async function deriveFloorHmacKey(secret: string): Promise<CryptoKey> {
  const subtle = getSubtleCrypto()
  if (!subtle) {
    throw new Error('Web Crypto SubtleCrypto is unavailable for session-floor integrity verification')
  }
  const normalizedSecret = secret.trim()
  if (!normalizedSecret) {
    throw new Error('Authentication secret is required for session-floor integrity verification')
  }
  const ikm = await subtle.importKey(
    'raw',
    textEncoder.encode(normalizedSecret),
    { name: 'HKDF' },
    false,
    ['deriveKey']
  )
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: textEncoder.encode(FLOOR_HKDF_SALT),
      info: textEncoder.encode(FLOOR_HKDF_INFO),
    },
    ikm,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify']
  )
}

function buildFloorSigningPayload(tag: string, issuedAtMs: number): Uint8Array {
  return textEncoder.encode(`wishbloom:session-floor:v1\0${tag.toLowerCase()}\0${issuedAtMs}`)
}

export function isFloorTimestampWithinBounds(
  issuedAtMs: number,
  nowMs: number = Date.now()
): boolean {
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs <= 0) {
    return false
  }
  if (issuedAtMs > nowMs + SESSION_FLOOR_CLOCK_SKEW_MS) {
    return false
  }
  if (issuedAtMs < nowMs - (SESSION_FLOOR_MAX_AGE_MS + SESSION_FLOOR_CLOCK_SKEW_MS)) {
    return false
  }
  return true
}

/**
 * Create a server-authenticated, purpose-separated HMAC-SHA256 value (`v1.<ms>.<sig>`)
 * binding the session UI tag and issuance timestamp together. Fails closed (`null`)
 * when the secret, tag, timestamp bounds, or SubtleCrypto are invalid/unavailable.
 */
export async function signSessionFloorValue(params: {
  tag: string
  issuedAtMs: number
  secret: string | undefined
  nowMs?: number
}): Promise<string | null> {
  const normalizedTag = params.tag.trim().toLowerCase()
  const issuedAtMs = Math.floor(params.issuedAtMs)
  const secret = (params.secret || '').trim()
  if (
    !SESSION_TAG_REGEX.test(normalizedTag) ||
    !secret ||
    !isFloorTimestampWithinBounds(issuedAtMs, params.nowMs)
  ) {
    return null
  }
  try {
    const key = await deriveFloorHmacKey(secret)
    const sigBuffer = await getSubtleCrypto()!.sign(
      'HMAC',
      key,
      Uint8Array.from(buildFloorSigningPayload(normalizedTag, issuedAtMs))
    )
    const sig = toBase64Url(new Uint8Array(sigBuffer))
    return `v1.${issuedAtMs}.${sig}`
  } catch {
    return null
  }
}

export async function buildSetSessionFloorCookieHeader(params: {
  tag: string
  issuedAtMs: number
  secret: string | undefined
  secure: boolean
  nowMs?: number
}): Promise<string | null> {
  const signedValue = await signSessionFloorValue({
    tag: params.tag,
    issuedAtMs: params.issuedAtMs,
    secret: params.secret,
    nowMs: params.nowMs,
  })
  if (!signedValue) {
    return null
  }
  const name = getSessionFloorCookieName(params.tag, params.secure)
  const secureAttr = params.secure ? '; Secure' : ''
  return `${name}=${signedValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_FLOOR_MAX_AGE_SECONDS}${secureAttr}`
}

export function buildClearedFloorCookieHeader(params: {
  entry: SessionFloorEntry
  secure: boolean
}): string {
  const secureAttr =
    params.entry.isSecurePrefix || params.secure ? '; Secure' : ''
  return `${params.entry.name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secureAttr}`
}

export function extractLegacyUnsignedFloorEntries(
  rawCookieHeader: string | null | undefined
): SessionFloorEntry[] {
  const pairs = parseCookieHeader(rawCookieHeader)
  const out: SessionFloorEntry[] = []
  for (const pair of pairs) {
    const match = FLOOR_COOKIE_NAME_REGEX.exec(pair.name)
    if (!match) continue
    if (!FLOOR_LEGACY_UNSIGNED_VALUE_REGEX.test(pair.value)) continue
    out.push({
      name: match[1],
      tag: match[2].toLowerCase(),
      issuedAtMs: 0,
      isSecurePrefix: match[1].toLowerCase().startsWith('__secure-'),
    })
  }
  return out
}

export async function extractVerifiedSessionFloorEntries(params: {
  rawCookieHeader: string | null | undefined
  secret: string | undefined
  nowMs?: number
}): Promise<{
  verified: SessionFloorEntry[]
  legacyUnsigned: SessionFloorEntry[]
  cryptoUnavailable: boolean
}> {
  const pairs = parseCookieHeader(params.rawCookieHeader)
  const verified: SessionFloorEntry[] = []
  const legacyUnsigned: SessionFloorEntry[] = []
  const signedCandidates: Array<{
    name: string
    tag: string
    issuedAtMs: number
    sigBytes: Uint8Array
    isSecurePrefix: boolean
  }> = []

  const nowMs = params.nowMs ?? Date.now()
  for (const pair of pairs) {
    const nameMatch = FLOOR_COOKIE_NAME_REGEX.exec(pair.name)
    if (!nameMatch) continue

    const name = nameMatch[1]
    const tag = nameMatch[2].toLowerCase()
    const isSecurePrefix = name.toLowerCase().startsWith('__secure-')

    if (FLOOR_LEGACY_UNSIGNED_VALUE_REGEX.test(pair.value)) {
      legacyUnsigned.push({ name, tag, issuedAtMs: 0, isSecurePrefix })
      continue
    }

    const valMatch = FLOOR_SIGNED_VALUE_REGEX.exec(pair.value)
    if (!valMatch) {
      continue
    }
    const issuedAtMs = Number.parseInt(valMatch[1], 10)
    if (!isFloorTimestampWithinBounds(issuedAtMs, nowMs)) {
      continue
    }
    const sigBytes = fromBase64Url(valMatch[2])
    if (!sigBytes || sigBytes.length !== 32) {
      continue
    }
    signedCandidates.push({ name, tag, issuedAtMs, sigBytes, isSecurePrefix })
  }

  if (signedCandidates.length === 0) {
    return { verified, legacyUnsigned, cryptoUnavailable: false }
  }

  const secret = (params.secret || '').trim()
  if (!secret || !getSubtleCrypto()) {
    return { verified: [], legacyUnsigned, cryptoUnavailable: true }
  }

  let key: CryptoKey
  try {
    key = await deriveFloorHmacKey(secret)
  } catch {
    return { verified: [], legacyUnsigned, cryptoUnavailable: true }
  }

  const subtle = getSubtleCrypto()!
  for (const cand of signedCandidates) {
    try {
      const ok = await subtle.verify(
        'HMAC',
        key,
        Uint8Array.from(cand.sigBytes),
        Uint8Array.from(buildFloorSigningPayload(cand.tag, cand.issuedAtMs))
      )
      if (ok) {
        verified.push({
          name: cand.name,
          tag: cand.tag,
          issuedAtMs: cand.issuedAtMs,
          isSecurePrefix: cand.isSecurePrefix,
        })
      }
    } catch {
      return { verified: [], legacyUnsigned, cryptoUnavailable: true }
    }
  }

  return { verified, legacyUnsigned, cryptoUnavailable: false }
}

export function getNextAuthSessionCookieName(secure: boolean): string {
  return secure ? SECURE_LEGACY_SESSION_COOKIE_NAME : LEGACY_SESSION_COOKIE_NAME
}

export function isSessionCookieName(cookieName: string): boolean {
  const trimmed = cookieName.trim()
  return SCOPED_COOKIE_NAME_REGEX.test(trimmed) || LEGACY_COOKIE_NAME_REGEX.test(trimmed)
}

export function parseCookieHeader(rawCookieHeader: string | null | undefined): ParsedCookiePair[] {
  if (!rawCookieHeader) return []
  const pairs: ParsedCookiePair[] = []
  const parts = rawCookieHeader.split(';')
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0) continue
    const name = part.slice(0, eqIdx).trim()
    const value = part.slice(eqIdx + 1).trim()
    if (!name) continue
    pairs.push({ name, value, order: i })
  }
  return pairs
}

export function extractSessionCookieGroups(
  rawCookieHeader: string | null | undefined
): SessionCookieGroup[] {
  const pairs = parseCookieHeader(rawCookieHeader)
  const grouped = new Map<
    string,
    {
      baseName: string
      tag?: string
      isSecurePrefix: boolean
      isScoped: boolean
      chunks: Array<{ index: number; name: string; value: string; order: number }>
      lastOrder: number
    }
  >()

  for (const pair of pairs) {
    const scopedMatch = SCOPED_COOKIE_NAME_REGEX.exec(pair.name)
    const legacyMatch = scopedMatch ? null : LEGACY_COOKIE_NAME_REGEX.exec(pair.name)
    const match = scopedMatch ?? legacyMatch
    if (!match) continue

    const baseName = match[1]
    const tag = scopedMatch ? scopedMatch[2].toLowerCase() : undefined
    const chunkIndexStr = scopedMatch ? match[3] : match[2]
    const chunkIndex = chunkIndexStr !== undefined ? Number.parseInt(chunkIndexStr, 10) : -1
    const isSecurePrefix = baseName.toLowerCase().startsWith('__secure-')
    const isScoped = Boolean(scopedMatch)

    let entry = grouped.get(baseName)
    if (!entry) {
      entry = {
        baseName,
        tag,
        isSecurePrefix,
        isScoped,
        chunks: [],
        lastOrder: pair.order,
      }
      grouped.set(baseName, entry)
    }
    entry.chunks.push({ index: chunkIndex, name: pair.name, value: pair.value, order: pair.order })
    if (pair.order > entry.lastOrder) {
      entry.lastOrder = pair.order
    }
  }

  const results: SessionCookieGroup[] = []
  for (const entry of grouped.values()) {
    const sorted = [...entry.chunks].sort((a, b) => a.index - b.index)
    const unchunked = sorted.find((c) => c.index === -1)
    const tokenValue = unchunked
      ? unchunked.value
      : sorted.map((c) => c.value).join('')
    if (!tokenValue) continue
    results.push({
      baseName: entry.baseName,
      ...(entry.tag ? { tag: entry.tag } : {}),
      isSecurePrefix: entry.isSecurePrefix,
      isScoped: entry.isScoped,
      cookieNames: sorted.map((c) => c.name),
      tokenValue,
      lastOrder: entry.lastOrder,
    })
  }

  return results
}

function resolveTokenIssuedAtMs(token: DecodedTokenLike): number {
  if (typeof token.sessionIssuedAt === 'number' && Number.isFinite(token.sessionIssuedAt)) {
    return token.sessionIssuedAt
  }
  if (typeof token.iat === 'number' && Number.isFinite(token.iat)) {
    return token.iat * 1000
  }
  return 0
}

/**
 * Inspect all session cookies on a request (`wb-session.<tag>` and legacy
 * `next-auth.session-token`), decrypt each candidate JWE, and select the newest
 * session by `sessionIssuedAt` (falling back to `iat * 1000`, then cookie order).
 */
export function computeMaxSessionFloor(floorEntries: SessionFloorEntry[]): {
  maxFloorMs: number
  maxFloorTag: string | null
} | null {
  if (floorEntries.length === 0) return null
  let maxFloorMs = 0
  let maxFloorTag: string | null = null
  for (const entry of floorEntries) {
    if (
      entry.issuedAtMs > maxFloorMs ||
      (entry.issuedAtMs === maxFloorMs && (!maxFloorTag || entry.tag > maxFloorTag))
    ) {
      maxFloorMs = entry.issuedAtMs
      maxFloorTag = entry.tag
    }
  }
  return maxFloorMs > 0 ? { maxFloorMs, maxFloorTag } : null
}

/**
 * Inspect all session cookies on a request (`wb-session.<tag>` and legacy
 * `next-auth.session-token`), decrypt each candidate JWE, enforce monotonic
 * per-session floor cookies (`wb-floor.<tag>`) so older sessions can never
 * resurrect after a newer session signs out, expires, or is revoked, and
 * select the newest surviving session by `(sessionIssuedAt, tag)`.
 */
export async function selectActiveSessionCookieFromHeader(params: {
  rawCookieHeader: string | null | undefined
  secret: string | undefined
  decodeToken: (args: { token: string; secret: string }) => Promise<DecodedTokenLike | null>
  nowMs?: number
}): Promise<SelectedSessionCookieResult> {
  const allGroups = extractSessionCookieGroups(params.rawCookieHeader)
  const {
    verified: floorEntries,
    legacyUnsigned: legacyFloorEntries,
    cryptoUnavailable,
  } = await extractVerifiedSessionFloorEntries({
    rawCookieHeader: params.rawCookieHeader,
    secret: params.secret,
    nowMs: params.nowMs,
  })

  if (allGroups.length === 0) {
    return { kind: 'none', allGroups, floorEntries, legacyFloorEntries }
  }

  // When per-session `wb-session.<tag>` cookies are present, evaluate ONLY those
  // (ignoring legacy `next-auth.session-token`, which middleware populates internally
  // and which must never compete with scoped session cookies).
  const scopedGroups = allGroups.filter((g) => g.isScoped)
  const candidateGroups = scopedGroups.length > 0 ? scopedGroups : allGroups

  const secret = (params.secret || '').trim()
  if (!secret || cryptoUnavailable) {
    return {
      kind: 'verification_unavailable',
      allGroups,
      floorEntries,
      legacyFloorEntries,
    }
  }

  const maxFloor = computeMaxSessionFloor(floorEntries)
  const decodedCandidates: Array<{
    group: SessionCookieGroup
    token: DecodedTokenLike
    issuedAtMs: number
  }> = []

  for (const group of candidateGroups) {
    let decoded: DecodedTokenLike | null = null
    try {
      decoded = await params.decodeToken({ token: group.tokenValue, secret })
    } catch {
      decoded = null
    }
    if (!decoded || typeof decoded !== 'object') {
      continue
    }
    decodedCandidates.push({
      group,
      token: decoded,
      issuedAtMs: resolveTokenIssuedAtMs(decoded),
    })
  }

  if (decodedCandidates.length === 0) {
    return {
      kind: 'unreadable',
      group: candidateGroups[0],
      allGroups,
      floorEntries,
      legacyFloorEntries,
    }
  }

  // Partition candidates strictly against the highest server-authenticated floor watermark.
  // Any older session (or same-millisecond losing tag) is treated as superseded and
  // can NEVER resurrect once the newer session is signed out, expired, or revoked.
  const supersededGroups: SessionCookieGroup[] = []
  let best: {
    group: SessionCookieGroup
    token: DecodedTokenLike
    issuedAtMs: number
  } | null = null

  for (const cand of decodedCandidates) {
    const isBelowFloor =
      maxFloor !== null &&
      (cand.issuedAtMs < maxFloor.maxFloorMs ||
        (cand.issuedAtMs === maxFloor.maxFloorMs &&
          maxFloor.maxFloorTag !== null &&
          (!cand.group.tag || cand.group.tag < maxFloor.maxFloorTag)))

    if (isBelowFloor) {
      supersededGroups.push(cand.group)
      continue
    }

    const shouldReplace =
      !best ||
      cand.issuedAtMs > best.issuedAtMs ||
      (cand.issuedAtMs === best.issuedAtMs &&
        cand.group.isScoped &&
        !best.group.isScoped) ||
      (cand.issuedAtMs === best.issuedAtMs &&
        cand.group.isScoped === best.group.isScoped &&
        Boolean(cand.group.tag && best.group.tag && cand.group.tag > best.group.tag)) ||
      (cand.issuedAtMs === best.issuedAtMs &&
        cand.group.isScoped === best.group.isScoped &&
        !cand.group.tag &&
        !best.group.tag &&
        cand.group.lastOrder > best.group.lastOrder)

    if (shouldReplace) {
      if (best) {
        supersededGroups.push(best.group)
      }
      best = cand
    } else {
      supersededGroups.push(cand.group)
    }
  }

  if (!best) {
    return {
      kind: 'superseded',
      supersededGroups,
      allGroups,
      floorEntries,
      legacyFloorEntries,
    }
  }

  return {
    kind: 'selected',
    group: best.group,
    token: best.token,
    issuedAtMs: best.issuedAtMs,
    allGroups,
    floorEntries,
    legacyFloorEntries,
    supersededGroups,
  }
}

/**
 * Rewrite an incoming `Cookie` header so NextAuth (`getServerSession`, `getToken`,
 * `NextAuth` route handler) sees the single selected winning session token as
 * `next-auth.session-token` (or `__Secure-next-auth.session-token` when secure),
 * stripping all competing session cookies from the forwarded header.
 */
export function buildForwardedCookieHeader(params: {
  rawCookieHeader: string | null | undefined
  selectedGroup: SessionCookieGroup | null
  secure: boolean
}): string {
  // Preserve non-session cookies AND per-session `wb-session.<tag>` cookies so
  // `/api/auth/[...nextauth]` still sees exact original cookie names to clear/bind,
  // while stripping untrusted legacy `next-auth.session-token` entries and injecting
  // ONLY the selected winning token under NextAuth's expected internal cookie name.
  const keptPairs = parseCookieHeader(params.rawCookieHeader)
    .filter((pair) => !LEGACY_COOKIE_NAME_REGEX.test(pair.name.trim()))
    .map((pair) => `${pair.name}=${pair.value}`)

  if (params.selectedGroup) {
    const nextAuthBase = getNextAuthSessionCookieName(params.secure)
    const hasChunks = params.selectedGroup.cookieNames.some((n) => /\.\d+$/.test(n))
    if (!hasChunks) {
      keptPairs.push(`${nextAuthBase}=${params.selectedGroup.tokenValue}`)
    } else {
      const pairMap = new Map(
        parseCookieHeader(params.rawCookieHeader).map((p) => [p.name, p.value])
      )
      for (const origName of params.selectedGroup.cookieNames) {
        const chunkMatch = /\.(\d+)$/.exec(origName)
        const val = pairMap.get(origName)
        if (chunkMatch && val !== undefined) {
          keptPairs.push(`${nextAuthBase}.${chunkMatch[1]}=${val}`)
        }
      }
    }
  }

  return keptPairs.join('; ')
}

/**
 * Build expired `Set-Cookie` headers strictly for the given session cookie group
 * (never touching any other `wb-session.<other>` cookie in the browser jar).
 */
export function buildClearedCookieHeadersForGroup(params: {
  group: SessionCookieGroup
  secure: boolean
}): string[] {
  const cleared: string[] = []
  const names = new Set<string>(params.group.cookieNames)
  if (names.size === 0) {
    names.add(params.group.baseName)
  }

  for (const name of names) {
    const secureAttr = name.toLowerCase().startsWith('__secure-') || params.secure ? '; Secure' : ''
    cleared.push(`${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secureAttr}`)
  }
  return cleared
}

/**
 * Rename an outgoing `Set-Cookie` line from `next-auth.session-token(.N)?=<val>; ...`
 * to the session-bound cookie name `(?:__Secure-)?wb-session.<tag>(.N)?=<val>; ...`
 * while preserving all original attributes (Path, HttpOnly, SameSite, Secure, Max-Age, Expires).
 */
export function renameSessionSetCookie(params: {
  setCookieHeader: string
  tag: string
  secure: boolean
}): string | null {
  const eqIdx = params.setCookieHeader.indexOf('=')
  if (eqIdx <= 0) return null
  const origName = params.setCookieHeader.slice(0, eqIdx).trim()
  const match = LEGACY_COOKIE_NAME_REGEX.exec(origName)
  if (!match) return null

  const chunkSuffix = match[2] !== undefined ? `.${match[2]}` : ''
  const targetName = `${getScopedSessionCookieName(params.tag, params.secure)}${chunkSuffix}`
  const rest = params.setCookieHeader.slice(eqIdx)
  if (params.secure && !/;\s*Secure\b/i.test(rest)) {
    return `${targetName}${rest}; Secure`
  }
  return `${targetName}${rest}`
}

export function isLegacySessionSetCookie(setCookieHeader: string): boolean {
  const eqIdx = setCookieHeader.indexOf('=')
  if (eqIdx <= 0) return false
  return LEGACY_COOKIE_NAME_REGEX.test(setCookieHeader.slice(0, eqIdx).trim())
}
