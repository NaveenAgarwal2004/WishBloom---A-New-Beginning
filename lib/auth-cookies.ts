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

const SCOPED_COOKIE_NAME_REGEX = /^((?:__Secure-)?wb-session\.([a-f0-9]{16}))(?:\.(\d+))?$/i
const FLOOR_COOKIE_NAME_REGEX = /^((?:__Secure-)?wb-floor\.([a-f0-9]{16}))$/i
const FLOOR_VALUE_REGEX = /^\d{10,16}$/
const LEGACY_COOKIE_NAME_REGEX = /^((?:__Secure-)?next-auth\.session-token)(?:\.(\d+))?$/i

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
      supersededGroups: SessionCookieGroup[]
    }
  | {
      kind: 'superseded'
      supersededGroups: SessionCookieGroup[]
      allGroups: SessionCookieGroup[]
      floorEntries: SessionFloorEntry[]
    }
  | {
      kind: 'unreadable'
      group: SessionCookieGroup
      allGroups: SessionCookieGroup[]
      floorEntries: SessionFloorEntry[]
    }
  | {
      kind: 'none'
      allGroups: SessionCookieGroup[]
      floorEntries: SessionFloorEntry[]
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

export function buildSetSessionFloorCookieHeader(params: {
  tag: string
  issuedAtMs: number
  secure: boolean
}): string {
  const name = getSessionFloorCookieName(params.tag, params.secure)
  const val = Math.max(0, Math.floor(params.issuedAtMs))
  const secureAttr = params.secure ? '; Secure' : ''
  return `${name}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_FLOOR_MAX_AGE_SECONDS}${secureAttr}`
}

export function buildClearedFloorCookieHeader(params: {
  entry: SessionFloorEntry
  secure: boolean
}): string {
  const secureAttr =
    params.entry.isSecurePrefix || params.secure ? '; Secure' : ''
  return `${params.entry.name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secureAttr}`
}

export function extractSessionFloorEntries(
  rawCookieHeader: string | null | undefined
): SessionFloorEntry[] {
  const pairs = parseCookieHeader(rawCookieHeader)
  const out: SessionFloorEntry[] = []
  for (const pair of pairs) {
    const match = FLOOR_COOKIE_NAME_REGEX.exec(pair.name)
    if (!match) continue
    if (!FLOOR_VALUE_REGEX.test(pair.value)) continue
    const issuedAtMs = Number.parseInt(pair.value, 10)
    if (!Number.isFinite(issuedAtMs) || issuedAtMs <= 0) continue
    out.push({
      name: match[1],
      tag: match[2].toLowerCase(),
      issuedAtMs,
      isSecurePrefix: match[1].toLowerCase().startsWith('__secure-'),
    })
  }
  return out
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
}): Promise<SelectedSessionCookieResult> {
  const allGroups = extractSessionCookieGroups(params.rawCookieHeader)
  const floorEntries = extractSessionFloorEntries(params.rawCookieHeader)
  if (allGroups.length === 0) {
    return { kind: 'none', allGroups, floorEntries }
  }

  // When per-session `wb-session.<tag>` cookies are present, evaluate ONLY those
  // (ignoring legacy `next-auth.session-token`, which middleware populates internally
  // and which must never compete with scoped session cookies).
  const scopedGroups = allGroups.filter((g) => g.isScoped)
  const candidateGroups = scopedGroups.length > 0 ? scopedGroups : allGroups

  const secret = (params.secret || '').trim()
  if (!secret) {
    return { kind: 'unreadable', group: candidateGroups[0], allGroups, floorEntries }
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
    return { kind: 'unreadable', group: candidateGroups[0], allGroups, floorEntries }
  }

  // Partition candidates strictly against the highest browser-jar floor watermark.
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
    return { kind: 'superseded', supersededGroups, allGroups, floorEntries }
  }

  return {
    kind: 'selected',
    group: best.group,
    token: best.token,
    issuedAtMs: best.issuedAtMs,
    allGroups,
    floorEntries,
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
