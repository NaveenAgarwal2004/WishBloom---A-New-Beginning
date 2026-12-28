import crypto from 'node:crypto'
import dbConnect from './mongodb'
import AuthSession, { type AuthSessionProvider } from '@/models/AuthSession'
import { logger } from './logger'

export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60
export const SESSION_MAX_AGE_MS = SESSION_MAX_AGE_SECONDS * 1000
export const SESSION_VERIFY_TIMEOUT_MS = 4000

const SID_PREFIX = 'sid_'
const VALID_SID_REGEX = /^sid_[A-Za-z0-9_-]{24,64}$/

export type VerifyServerSessionResult =
  | { status: 'active'; sid: string; ownerKey: string; expiresAt: Date }
  | {
      status: 'revoked'
      reason: 'malformed_sid' | 'not_found' | 'revoked' | 'expired' | 'owner_mismatch'
    }
  | { status: 'unavailable'; reason: string }

export type RevokeServerSessionResult =
  | {
      ok: true
      revoked: boolean
      alreadyRevoked?: boolean
      reason?: 'invalid_or_missing_sid' | 'not_found'
    }
  | { ok: false; error: string }

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId)
    }
  }
}

/**
 * Cryptographically random opaque server session identifier (`sid_<192-bit base64url>`).
 * Issued exclusively at successful sign-in and preserved across JWT refreshes.
 */
export function generateServerSessionId(): string {
  return `${SID_PREFIX}${crypto.randomBytes(24).toString('base64url')}`
}

export function isValidServerSessionId(sid: unknown): sid is string {
  return typeof sid === 'string' && VALID_SID_REGEX.test(sid)
}

/**
 * One-way, non-PII, non-credential UI correlation tag derived from `sid`.
 * Allows browser tabs to block stale pre-logout session responses from reactivating
 * client state without persisting secrets or user identifiers in browser storage.
 */
export function deriveSessionUiTag(sid: unknown): string | undefined {
  if (!isValidServerSessionId(sid)) {
    return undefined
  }
  return crypto.createHash('sha256').update(`wishbloom:ui-tag:v1:${sid}`).digest('hex').slice(0, 16)
}

/**
 * Persist an authoritative active session record with a bounded 7-day absolute expiration.
 * Throws fail-closed if the session store is unavailable so logins cannot issue unbacked JWTs.
 */
export async function createServerSession(params: {
  provider: AuthSessionProvider
  accountId: string
  nowMs?: number
  timeoutMs?: number
}): Promise<{ sid: string; ownerKey: string; issuedAt: Date; expiresAt: Date }> {
  const accountId = params.accountId.trim()
  if (
    (params.provider !== 'google' && params.provider !== 'credentials') ||
    !accountId
  ) {
    throw new Error('Cannot create session without a verified provider identity')
  }

  const sid = generateServerSessionId()
  const ownerKey = `${params.provider}:${accountId}`
  const issuedAt = new Date(params.nowMs ?? Date.now())
  const expiresAt = new Date(issuedAt.getTime() + SESSION_MAX_AGE_MS)
  const timeoutMs = params.timeoutMs ?? SESSION_VERIFY_TIMEOUT_MS

  await withTimeout(
    (async () => {
      await dbConnect()
      await AuthSession.create({
        _id: sid,
        ownerKey,
        provider: params.provider,
        accountId,
        status: 'active',
        issuedAt,
        expiresAt,
      })
    })(),
    timeoutMs,
    'Session creation'
  )

  return { sid, ownerKey, issuedAt, expiresAt }
}

/**
 * Verify a JWT's session ID against the authoritative MongoDB session registry.
 * Fails closed (`revoked` or `unavailable`) — never recreates or reactivates sessions.
 */
export async function verifyServerSession(params: {
  sid: unknown
  provider: AuthSessionProvider
  accountId: string
  nowMs?: number
  timeoutMs?: number
}): Promise<VerifyServerSessionResult> {
  if (!isValidServerSessionId(params.sid)) {
    return { status: 'revoked', reason: 'malformed_sid' }
  }

  const sid = params.sid
  const expectedAccountId = params.accountId.trim()
  if (!expectedAccountId || (params.provider !== 'google' && params.provider !== 'credentials')) {
    return { status: 'revoked', reason: 'owner_mismatch' }
  }

  const expectedOwnerKey = `${params.provider}:${expectedAccountId}`
  const now = params.nowMs ?? Date.now()
  const timeoutMs = params.timeoutMs ?? SESSION_VERIFY_TIMEOUT_MS

  try {
    const record = await withTimeout(
      (async () => {
        await dbConnect()
        return AuthSession.findOne({ _id: sid }).lean()
      })(),
      timeoutMs,
      'Session verification'
    )

    if (!record) {
      return { status: 'revoked', reason: 'not_found' }
    }

    if (record.status !== 'active') {
      return { status: 'revoked', reason: 'revoked' }
    }

    if (
      record.provider !== params.provider ||
      record.accountId !== expectedAccountId ||
      record.ownerKey !== expectedOwnerKey
    ) {
      return { status: 'revoked', reason: 'owner_mismatch' }
    }

    const expMs = new Date(record.expiresAt).getTime()
    if (!Number.isFinite(expMs) || expMs <= now) {
      return { status: 'revoked', reason: 'expired' }
    }

    return {
      status: 'active',
      sid,
      ownerKey: record.ownerKey,
      expiresAt: new Date(expMs),
    }
  } catch (error) {
    logger.warn('Session verification datastore failure (failing closed)', {
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return {
      status: 'unavailable',
      reason: 'Session verification is temporarily unavailable. Please try again shortly.',
    }
  }
}

/**
 * Atomically and idempotently revoke a server session before logout acknowledgment.
 * Extends the revocation tombstone horizon to cover any concurrently refreshed JWT maxAge.
 */
export async function revokeServerSession(params: {
  sid: unknown
  nowMs?: number
  timeoutMs?: number
}): Promise<RevokeServerSessionResult> {
  if (!isValidServerSessionId(params.sid)) {
    return { ok: true, revoked: false, reason: 'invalid_or_missing_sid' }
  }

  const sid = params.sid
  const now = new Date(params.nowMs ?? Date.now())
  const minTombstoneExpiry = new Date(now.getTime() + SESSION_MAX_AGE_MS)
  const timeoutMs = params.timeoutMs ?? SESSION_VERIFY_TIMEOUT_MS

  try {
    return await withTimeout(
      (async (): Promise<RevokeServerSessionResult> => {
        await dbConnect()

        const transitioned = await AuthSession.findOneAndUpdate(
          { _id: sid, status: 'active' },
          {
            $set: { status: 'revoked', revokedAt: now },
            $max: { expiresAt: minTombstoneExpiry },
          },
          { returnDocument: 'after', projection: { _id: 1, status: 1 } }
        ).lean()

        if (transitioned) {
          return { ok: true, revoked: true, alreadyRevoked: false }
        }

        const existing = await AuthSession.findOne(
          { _id: sid },
          { _id: 1, status: 1 }
        ).lean()

        if (existing) {
          return { ok: true, revoked: true, alreadyRevoked: true }
        }

        return { ok: true, revoked: false, reason: 'not_found' }
      })(),
      timeoutMs,
      'Session revocation'
    )
  } catch (error) {
    logger.error('Session revocation failed', error instanceof Error ? error.message : 'Unknown error')
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Session revocation unavailable',
    }
  }
}
