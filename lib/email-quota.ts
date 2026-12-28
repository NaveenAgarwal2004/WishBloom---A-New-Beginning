import EmailQuota, { type EmailQuotaKind } from '@/models/EmailQuota'
import { computeKeyedEmailIdentifier } from '@/lib/email-privacy'

export interface EmailQuotaLimits {
  perCapability: number
  perPublicationDaily: number
  perCreatorDaily: number
  globalHourly: number
  globalDaily: number
}

export const DEFAULT_EMAIL_QUOTA_LIMITS: EmailQuotaLimits = {
  perCapability: 5,
  perPublicationDaily: 10,
  perCreatorDaily: 20,
  globalHourly: 100,
  globalDaily: 250,
}

export type ConsumeEmailQuotaResult =
  | {
      allowed: true
      remaining: {
        capability: number | null
        publicationDaily: number
        creatorDaily: number
        globalHourly: number
        globalDaily: number
      }
    }
  | {
      allowed: false
      status: 429 | 503
      code:
        | 'EMAIL_CAPABILITY_QUOTA_EXCEEDED'
        | 'EMAIL_PUBLICATION_QUOTA_EXCEEDED'
        | 'EMAIL_CREATOR_QUOTA_EXCEEDED'
        | 'EMAIL_GLOBAL_BUDGET_EXCEEDED'
        | 'EMAIL_QUOTA_UNAVAILABLE'
      error: string
      retryAfterSeconds: number
    }

interface QuotaBucketSpec {
  id: string
  kind: EmailQuotaKind
  limit: number
  windowStart: Date
  expiresAt: Date
  retryAfterSeconds: number
  code:
    | 'EMAIL_CAPABILITY_QUOTA_EXCEEDED'
    | 'EMAIL_PUBLICATION_QUOTA_EXCEEDED'
    | 'EMAIL_CREATOR_QUOTA_EXCEEDED'
    | 'EMAIL_GLOBAL_BUDGET_EXCEEDED'
  error: string
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const errObj = error as { code?: unknown; message?: unknown }
  if (errObj.code === 11000) return true
  if (typeof errObj.message === 'string' && errObj.message.includes('E11000')) return true
  return false
}

function getUtcDayBounds(now: Date): { key: string; start: Date; expiresAt: Date; secondsLeft: number } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0))
  const nextDay = new Date(start.getTime() + 24 * 60 * 60 * 1000)
  const expiresAt = new Date(nextDay.getTime() + 24 * 60 * 60 * 1000)
  const key = start.toISOString().slice(0, 10)
  const secondsLeft = Math.max(1, Math.ceil((nextDay.getTime() - now.getTime()) / 1000))
  return { key, start, expiresAt, secondsLeft }
}

function getUtcHourBounds(now: Date): { key: string; start: Date; expiresAt: Date; secondsLeft: number } {
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 0, 0, 0)
  )
  const nextHour = new Date(start.getTime() + 60 * 60 * 1000)
  const expiresAt = new Date(nextHour.getTime() + 6 * 60 * 60 * 1000)
  const key = start.toISOString().slice(0, 13)
  const secondsLeft = Math.max(1, Math.ceil((nextHour.getTime() - now.getTime()) / 1000))
  return { key, start, expiresAt, secondsLeft }
}

async function tryIncrementBucket(bucket: QuotaBucketSpec): Promise<{ ok: true; count: number } | { ok: false }> {
  // Step 1: Atomically ensure the bucket document exists before conditional CAS.
  // Never pair `upsert: true` with `count: { $lt: limit }`, otherwise exhausted
  // buckets trigger E11000 duplicate-key errors on every rejected request.
  try {
    await EmailQuota.updateOne(
      { _id: bucket.id },
      {
        $setOnInsert: {
          kind: bucket.kind,
          count: 0,
          windowStart: bucket.windowStart,
          expiresAt: bucket.expiresAt,
        },
      },
      { upsert: true }
    )
  } catch (error) {
    if (!isDuplicateKeyError(error)) {
      throw error
    }
  }

  // Step 2: Atomic compare-and-increment strictly within quota limit (`upsert: false`).
  const updated = await EmailQuota.findOneAndUpdate(
    { _id: bucket.id, count: { $lt: bucket.limit } },
    { $inc: { count: 1 } },
    { upsert: false, returnDocument: 'after' }
  ).lean()

  if (!updated) {
    return { ok: false }
  }

  return { ok: true, count: Number(updated.count) }
}

async function rollbackBuckets(bucketIds: string[]): Promise<void> {
  for (const id of bucketIds) {
    try {
      await EmailQuota.findOneAndUpdate(
        { _id: id, count: { $gt: 0 } },
        { $inc: { count: -1 } },
        { returnDocument: 'before' }
      )
    } catch {
      // Best-effort rollback only
    }
  }
}

/**
 * Enforce durable MongoDB-backed quotas across capability token (`jti`),
 * publication slug, verified creator scope, and overall platform email budget.
 * Rolls back acquired counters cleanly on downstream exhaustion and fails closed
 * (503) if the quota backend is unavailable.
 */
export async function consumeEmailQuotas(params: {
  uniqueUrl: string
  creatorScope: string
  capabilityId?: string
  limits?: Partial<EmailQuotaLimits>
  now?: Date
}): Promise<ConsumeEmailQuotaResult> {
  const now = params.now ?? new Date()
  const limits: EmailQuotaLimits = {
    perCapability: params.limits?.perCapability ?? DEFAULT_EMAIL_QUOTA_LIMITS.perCapability,
    perPublicationDaily: params.limits?.perPublicationDaily ?? DEFAULT_EMAIL_QUOTA_LIMITS.perPublicationDaily,
    perCreatorDaily: params.limits?.perCreatorDaily ?? DEFAULT_EMAIL_QUOTA_LIMITS.perCreatorDaily,
    globalHourly: params.limits?.globalHourly ?? DEFAULT_EMAIL_QUOTA_LIMITS.globalHourly,
    globalDaily: params.limits?.globalDaily ?? DEFAULT_EMAIL_QUOTA_LIMITS.globalDaily,
  }

  const day = getUtcDayBounds(now)
  const hour = getUtcHourBounds(now)

  const acquiredIds: string[] = []
  const counts = new Map<EmailQuotaKind, number>()

  try {
    const buckets: QuotaBucketSpec[] = []

    if (params.capabilityId) {
      const capDigest = computeKeyedEmailIdentifier({
        store: 'mongo-quota',
        namespace: 'cap',
        value: params.capabilityId,
      })
      buckets.push({
        id: `cap:${capDigest}`,
        kind: 'capability',
        limit: limits.perCapability,
        windowStart: now,
        expiresAt: new Date(now.getTime() + 48 * 60 * 60 * 1000),
        retryAfterSeconds: 24 * 60 * 60,
        code: 'EMAIL_CAPABILITY_QUOTA_EXCEEDED',
        error: 'Sharing limit reached for this invitation token. Please open your dashboard or create a new gift to send more invites.',
      })
    }

    const pubDigest = computeKeyedEmailIdentifier({
      store: 'mongo-quota',
      namespace: 'pub',
      value: params.uniqueUrl,
    })
    const creatorDigest = computeKeyedEmailIdentifier({
      store: 'mongo-quota',
      namespace: 'creator',
      value: params.creatorScope,
    })

    buckets.push(
      {
        id: `pub:${pubDigest}:${day.key}`,
        kind: 'publication',
        limit: limits.perPublicationDaily,
        windowStart: day.start,
        expiresAt: day.expiresAt,
        retryAfterSeconds: day.secondsLeft,
        code: 'EMAIL_PUBLICATION_QUOTA_EXCEEDED',
        error: 'Daily email sharing limit reached for this WishBloom. You can continue sharing the link directly.',
      },
      {
        id: `creator:${creatorDigest}:${day.key}`,
        kind: 'creator',
        limit: limits.perCreatorDaily,
        windowStart: day.start,
        expiresAt: day.expiresAt,
        retryAfterSeconds: day.secondsLeft,
        code: 'EMAIL_CREATOR_QUOTA_EXCEEDED',
        error: 'Daily email sending quota reached for this account. Please try again tomorrow.',
      },
      {
        id: `global:h:${hour.key}`,
        kind: 'global_hourly',
        limit: limits.globalHourly,
        windowStart: hour.start,
        expiresAt: hour.expiresAt,
        retryAfterSeconds: hour.secondsLeft,
        code: 'EMAIL_GLOBAL_BUDGET_EXCEEDED',
        error: 'Email delivery capacity is temporarily busy. Please copy and share your WishBloom link directly or try again shortly.',
      },
      {
        id: `global:d:${day.key}`,
        kind: 'global_daily',
        limit: limits.globalDaily,
        windowStart: day.start,
        expiresAt: day.expiresAt,
        retryAfterSeconds: day.secondsLeft,
        code: 'EMAIL_GLOBAL_BUDGET_EXCEEDED',
        error: 'Daily platform email budget reached. Please copy and share your WishBloom link directly.',
      }
    )

    for (const bucket of buckets) {
      const res = await tryIncrementBucket(bucket)
      if (!res.ok) {
        await rollbackBuckets(acquiredIds)
        return {
          allowed: false,
          status: 429,
          code: bucket.code,
          error: bucket.error,
          retryAfterSeconds: bucket.retryAfterSeconds,
        }
      }
      acquiredIds.push(bucket.id)
      counts.set(bucket.kind, bucket.limit - res.count)
    }

    return {
      allowed: true,
      remaining: {
        capability: counts.get('capability') ?? null,
        publicationDaily: counts.get('publication') ?? 0,
        creatorDaily: counts.get('creator') ?? 0,
        globalHourly: counts.get('global_hourly') ?? 0,
        globalDaily: counts.get('global_daily') ?? 0,
      },
    }
  } catch (error) {
    await rollbackBuckets(acquiredIds)
    console.error('❌ Email quota guard failure (failing closed):', error instanceof Error ? error.message : 'Unknown error')
    return {
      allowed: false,
      status: 503,
      code: 'EMAIL_QUOTA_UNAVAILABLE',
      error: 'Email dispatch guard is temporarily unavailable. Please copy and share your WishBloom link directly.',
      retryAfterSeconds: 60,
    }
  }
}
