/**
 * Shared blog publication-visibility, timestamp-preservation, and UTC/IST
 * conversion helpers.
 *
 * Conventions:
 * - Effective publication timestamp: `publishedAt ?? createdAt` (legacy live
 *   articles without `publishedAt` retain their original `createdAt`).
 * - Modification timestamp (`dateModified` / sitemap `lastModified`): strictly
 *   independent of `publishedAt` (`updatedAt ?? createdAt`).
 * - Server APIs accept ONLY strict ISO-8601 timestamps carrying an explicit
 *   timezone (`Z` or `±HH:MM`) and valid calendar dates (no rollover).
 * - Admin scheduling UI inputs are interpreted explicitly as IST (`UTC+05:30`)
 *   and converted to canonical UTC ISO strings; unchanged schedules retain
 *   the exact original stored timestamp including seconds/milliseconds.
 */

export const IST_OFFSET_MINUTES = 330
export const IST_TIME_ZONE = 'Asia/Kolkata'

const DATETIME_LOCAL_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/
const STRICT_TZ_ISO_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-](\d{2}):(\d{2}))$/

export interface BlogDateRecord {
  published?: boolean
  publishedAt?: Date | string | null
  createdAt?: Date | string | null
  updatedAt?: Date | string | null
}

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null
  const d = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const check = new Date(Date.UTC(year, month - 1, day))
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  )
}

/**
 * Strictly parse a timezone-aware ISO-8601 timestamp (`Z` or `±HH:MM`).
 * Rejects missing timezones, date-only strings, numeric timestamps,
 * free-form strings, and invalid calendar dates such as Feb 30 or non-leap Feb 29.
 */
export function parseStrictTimestampWithZone(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getTime())
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  const match = STRICT_TZ_ISO_REGEX.exec(trimmed)
  if (!match) return null

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] ? Number(match[6]) : 0
  const millis = match[7] ? Number(match[7].padEnd(3, '0')) : 0
  const zone = match[8]

  if (!isValidCalendarDate(year, month, day)) return null
  if (hour > 23 || minute > 59 || second > 59) return null

  let offsetMinutes = 0
  if (zone !== 'Z') {
    const sign = zone.startsWith('-') ? -1 : 1
    const tzHour = Number(match[9])
    const tzMinute = Number(match[10])
    if (tzHour > 23 || tzMinute > 59) return null
    offsetMinutes = sign * (tzHour * 60 + tzMinute)
  }

  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMinutes * 60_000
  const result = new Date(utcMs)
  return Number.isNaN(result.getTime()) ? null : result
}

/**
 * MongoDB filter matching only articles eligible for public visibility at `now`.
 * Excludes drafts (`published !== true`) and future-scheduled posts (`publishedAt > now`).
 */
export function getPublicBlogFilter(now: Date = new Date()): Record<string, unknown> {
  return {
    published: true,
    $or: [
      { publishedAt: { $exists: false } },
      { publishedAt: null },
      { publishedAt: { $lte: now } },
    ],
  }
}

export function isBlogPostPubliclyVisible(
  post: Pick<BlogDateRecord, 'published' | 'publishedAt'> | null | undefined,
  now: Date = new Date()
): boolean {
  if (!post || post.published !== true) return false
  if (post.publishedAt === undefined || post.publishedAt === null) return true
  const pub = toValidDate(post.publishedAt)
  if (!pub) return false
  return pub.getTime() <= now.getTime()
}

export function getEffectivePublishedDate(post: BlogDateRecord): Date {
  return toValidDate(post.publishedAt) ?? toValidDate(post.createdAt) ?? new Date(0)
}

export function getIndependentModifiedDate(post: BlogDateRecord): Date {
  return toValidDate(post.updatedAt) ?? toValidDate(post.createdAt) ?? new Date(0)
}

export function sortPostsByEffectivePublishedDate<T extends BlogDateRecord>(posts: T[]): T[] {
  return [...posts].sort((a, b) => {
    const pubDiff = getEffectivePublishedDate(b).getTime() - getEffectivePublishedDate(a).getTime()
    if (pubDiff !== 0) return pubDiff
    const createdA = toValidDate(a.createdAt)?.getTime() ?? 0
    const createdB = toValidDate(b.createdAt)?.getTime() ?? 0
    return createdB - createdA
  })
}

/**
 * Format any Date/ISO string as `YYYY-MM-DDTHH:mm` in IST (`UTC+05:30`),
 * independent of the browser or server OS timezone.
 */
export function formatIstDateTimeInput(value?: Date | string | null): string {
  const base = toValidDate(value)
  if (!base) {
    // Default: tomorrow 10:00 IST
    const nowIst = new Date(Date.now() + IST_OFFSET_MINUTES * 60_000)
    nowIst.setUTCDate(nowIst.getUTCDate() + 1)
    nowIst.setUTCHours(10, 0, 0, 0)
    return nowIst.toISOString().slice(0, 16)
  }
  const shifted = new Date(base.getTime() + IST_OFFSET_MINUTES * 60_000)
  return shifted.toISOString().slice(0, 16)
}

/**
 * Strictly parse an IST (`UTC+05:30`) `datetime-local` string (`YYYY-MM-DDTHH:mm`)
 * into a canonical UTC ISO string. Rejects calendar rollovers like `2026-02-30`.
 */
export function parseIstDateTimeInputToIso(value: string): string | null {
  if (typeof value !== 'string') return null
  const match = DATETIME_LOCAL_REGEX.exec(value.trim())
  if (!match) return null

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])

  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59) {
    return null
  }

  const utcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0) - IST_OFFSET_MINUTES * 60_000
  return new Date(utcMs).toISOString()
}

export function formatBlogDisplayDate(value: Date | string): string {
  const date = toValidDate(value)
  if (!date) return ''
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: IST_TIME_ZONE,
  }).format(date)
}

export function formatBlogShortDateTimeIst(value: Date | string): string {
  const date = toValidDate(value)
  if (!date) return ''
  return `${new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: IST_TIME_ZONE,
  }).format(date)} IST`
}

export function resolvePatchPublicationState(params: {
  existing: Pick<BlogDateRecord, 'published' | 'publishedAt' | 'createdAt'>
  requestedPublished?: boolean
  requestedPublishedAt?: unknown
  hasPublishedAtField: boolean
  now?: Date
}): { ok: true; published: boolean; publishedAt: Date | null } | { ok: false; error: string } {
  const now = params.now ?? new Date()
  const existingPublished = Boolean(params.existing.published)
  const existingPublishedAt = toValidDate(params.existing.publishedAt)
  const existingCreatedAt = toValidDate(params.existing.createdAt)
  const existingWasLive =
    existingPublished && (!existingPublishedAt || existingPublishedAt.getTime() <= now.getTime())
  const hasHistoricalPublication =
    existingPublishedAt !== null && existingPublishedAt.getTime() <= now.getTime()

  const nextPublished =
    params.requestedPublished !== undefined ? params.requestedPublished : existingPublished

  let parsedRequestedAt: Date | null | undefined = undefined
  if (params.hasPublishedAtField) {
    if (params.requestedPublishedAt === null) {
      parsedRequestedAt = null
    } else {
      const candidate = parseStrictTimestampWithZone(params.requestedPublishedAt)
      if (!candidate) {
        return {
          ok: false,
          error:
            'Invalid publishedAt timestamp. Use a valid calendar date in ISO-8601 format with an explicit timezone (Z or ±HH:MM).',
        }
      }
      parsedRequestedAt = candidate
    }
  }

  // Server-enforced invariant: editing an already-live published article NEVER
  // overwrites or clears its original publication timestamp (or legacy `null`).
  if (existingWasLive && nextPublished) {
    return {
      ok: true,
      published: true,
      publishedAt: existingPublishedAt,
    }
  }

  // Unpublishing a live article captures its historical publication date
  // (`publishedAt ?? createdAt`) so legacy articles without `publishedAt`
  // preserve their original publication date when republished later.
  if (existingWasLive && !nextPublished) {
    return {
      ok: true,
      published: false,
      publishedAt: existingPublishedAt ?? existingCreatedAt,
    }
  }

  // Republishing an article with preserved historical publication timestamp
  // keeps that original timestamp verbatim (cannot be reset to `now`).
  if (!existingPublished && hasHistoricalPublication && nextPublished) {
    return {
      ok: true,
      published: true,
      publishedAt: existingPublishedAt,
    }
  }

  // Publishing a never-published draft or updating/promoting a future-scheduled post:
  if (nextPublished) {
    const resolved =
      parsedRequestedAt !== undefined && parsedRequestedAt !== null
        ? parsedRequestedAt
        : existingPublishedAt ?? now
    return { ok: true, published: true, publishedAt: resolved }
  }

  // Cancelling a future-scheduled article (never live) clears its scheduled
  // timestamp so it can never be mistaken for a historical publication date
  // when first published after that cancelled date.
  if (existingPublished && !existingWasLive && !nextPublished) {
    return { ok: true, published: false, publishedAt: null }
  }

  // Remaining unpublished: preserve an existing historical publication timestamp
  // on draft saves, but never store a prospective timestamp on a never-published draft.
  if (hasHistoricalPublication) {
    return { ok: true, published: false, publishedAt: existingPublishedAt }
  }
  return { ok: true, published: false, publishedAt: null }
}
