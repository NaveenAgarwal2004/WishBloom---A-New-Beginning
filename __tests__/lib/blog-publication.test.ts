import { describe, it, expect } from '@jest/globals'
import {
  formatBlogDisplayDate,
  formatIstDateTimeInput,
  getEffectivePublishedDate,
  getIndependentModifiedDate,
  getPublicBlogFilter,
  isBlogPostPubliclyVisible,
  parseIstDateTimeInputToIso,
  resolvePatchPublicationState,
  sortPostsByEffectivePublishedDate,
} from '@/lib/blog-publication'

describe('blog-publication helpers', () => {
  const now = new Date('2026-12-28T12:00:00.000Z')

  it('enforces public visibility for drafts, scheduled, live, and legacy posts', () => {
    expect(isBlogPostPubliclyVisible({ published: false, publishedAt: null }, now)).toBe(false)
    expect(
      isBlogPostPubliclyVisible({ published: false, publishedAt: '2026-01-01T00:00:00.000Z' }, now)
    ).toBe(false)
    expect(
      isBlogPostPubliclyVisible({ published: true, publishedAt: '2026-12-29T00:00:00.000Z' }, now)
    ).toBe(false)
    expect(
      isBlogPostPubliclyVisible({ published: true, publishedAt: '2026-12-28T12:00:00.000Z' }, now)
    ).toBe(true)
    expect(isBlogPostPubliclyVisible({ published: true, publishedAt: null }, now)).toBe(true)
    expect(isBlogPostPubliclyVisible({ published: true }, now)).toBe(true)
    expect(isBlogPostPubliclyVisible({ published: true, publishedAt: 'invalid-date' }, now)).toBe(
      false
    )

    expect(getPublicBlogFilter(now)).toEqual({
      published: true,
      $or: [
        { publishedAt: { $exists: false } },
        { publishedAt: null },
        { publishedAt: { $lte: now } },
      ],
    })
  })

  it('uses publishedAt ?? createdAt for publication date and keeps dateModified independent', () => {
    const legacy = {
      createdAt: '2026-02-10T08:00:00.000Z',
      updatedAt: '2026-05-01T10:00:00.000Z',
      publishedAt: null,
    }
    expect(getEffectivePublishedDate(legacy).toISOString()).toBe('2026-02-10T08:00:00.000Z')
    expect(getIndependentModifiedDate(legacy).toISOString()).toBe('2026-05-01T10:00:00.000Z')

    const scheduledLive = {
      createdAt: '2026-01-01T00:00:00.000Z',
      publishedAt: '2026-03-15T18:30:00.000Z',
      updatedAt: '2026-04-20T09:15:00.000Z',
    }
    expect(getEffectivePublishedDate(scheduledLive).toISOString()).toBe('2026-03-15T18:30:00.000Z')
    expect(getIndependentModifiedDate(scheduledLive).toISOString()).toBe('2026-04-20T09:15:00.000Z')
  })

  it('converts UTC and IST accurately across midnight boundaries and rejects invalid dates', () => {
    // 2026-12-31 00:00 IST == 2026-12-30 18:30 UTC
    const midnightIso = parseIstDateTimeInputToIso('2026-12-31T00:00')
    expect(midnightIso).toBe('2026-12-30T18:30:00.000Z')
    expect(formatIstDateTimeInput(midnightIso)).toBe('2026-12-31T00:00')
    expect(formatBlogDisplayDate(midnightIso!)).toBe('December 31, 2026')

    // 2026-12-31 23:59 IST == 2026-12-31 18:29 UTC
    const endOfDayIso = parseIstDateTimeInputToIso('2026-12-31T23:59')
    expect(endOfDayIso).toBe('2026-12-31T18:29:00.000Z')
    expect(formatIstDateTimeInput(endOfDayIso)).toBe('2026-12-31T23:59')

    // 2027-01-01 00:00 IST == 2026-12-31 18:30 UTC (year rollover)
    expect(parseIstDateTimeInputToIso('2027-01-01T00:00')).toBe('2026-12-31T18:30:00.000Z')
    expect(formatBlogDisplayDate('2026-12-31T18:30:00.000Z')).toBe('January 1, 2027')

    // Invalid calendar date (no rollover to Mar 2)
    expect(parseIstDateTimeInputToIso('2026-02-30T10:00')).toBeNull()
    expect(parseIstDateTimeInputToIso('not-a-date')).toBeNull()
  })

  it('preserves original publication timestamp server-side when editing published articles', () => {
    const originalPub = new Date('2026-04-10T06:00:00.000Z')

    // Client tries to overwrite live publishedAt with "now" -> server preserves original
    const editLive = resolvePatchPublicationState({
      existing: { published: true, publishedAt: originalPub },
      requestedPublished: true,
      requestedPublishedAt: now.toISOString(),
      hasPublishedAtField: true,
      now,
    })
    expect(editLive).toEqual({ ok: true, published: true, publishedAt: originalPub })

    // Legacy live article without publishedAt stays null (uses createdAt)
    const editLegacy = resolvePatchPublicationState({
      existing: { published: true, publishedAt: null },
      requestedPublished: true,
      requestedPublishedAt: now.toISOString(),
      hasPublishedAtField: true,
      now,
    })
    expect(editLegacy).toEqual({ ok: true, published: true, publishedAt: null })

    // Future-scheduled article CAN be rescheduled
    const oldSched = new Date('2026-12-30T00:00:00.000Z')
    const newSched = new Date('2027-01-05T04:30:00.000Z')
    const reschedule = resolvePatchPublicationState({
      existing: { published: true, publishedAt: oldSched },
      requestedPublished: true,
      requestedPublishedAt: newSched.toISOString(),
      hasPublishedAtField: true,
      now,
    })
    expect(reschedule).toEqual({ ok: true, published: true, publishedAt: newSched })

    // Draft published without explicit publishedAt stamps `now`
    const publishDraft = resolvePatchPublicationState({
      existing: { published: false, publishedAt: null },
      requestedPublished: true,
      hasPublishedAtField: false,
      now,
    })
    expect(publishDraft).toEqual({ ok: true, published: true, publishedAt: now })

    // Unpublishing live post without clearing publishedAt keeps original history
    const unpublish = resolvePatchPublicationState({
      existing: { published: true, publishedAt: originalPub },
      requestedPublished: false,
      hasPublishedAtField: false,
      now,
    })
    expect(unpublish).toEqual({ ok: true, published: false, publishedAt: originalPub })

    // Invalid timestamp rejected
    const bad = resolvePatchPublicationState({
      existing: { published: false, publishedAt: null },
      requestedPublished: true,
      requestedPublishedAt: 'not-a-timestamp',
      hasPublishedAtField: true,
      now,
    })
    expect(bad.ok).toBe(false)
  })

  it('sorts articles descending by effective publishedAt ?? createdAt', () => {
    const sorted = sortPostsByEffectivePublishedDate([
      { slug: 'old-pub', createdAt: '2026-06-01T00:00:00.000Z', publishedAt: '2026-01-01T00:00:00.000Z' },
      { slug: 'legacy-mid', createdAt: '2026-04-01T00:00:00.000Z', publishedAt: null },
      { slug: 'newest-sched', createdAt: '2026-02-01T00:00:00.000Z', publishedAt: '2026-08-01T00:00:00.000Z' },
    ])
    expect(sorted.map((p) => p.slug)).toEqual(['newest-sched', 'legacy-mid', 'old-pub'])
  })
})
