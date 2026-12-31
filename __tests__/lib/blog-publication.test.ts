import { describe, it, expect } from '@jest/globals'
import {
  formatBlogDisplayDate,
  formatIstDateTimeInput,
  getEffectivePublishedDate,
  getIndependentModifiedDate,
  getPublicBlogFilter,
  isBlogPostPubliclyVisible,
  parseIstDateTimeInputToIso,
  parseStrictTimestampWithZone,
  resolvePatchPublicationState,
  sortPostsByEffectivePublishedDate,
} from '@/lib/blog-publication'
import { safeJsonLdStringify, sanitizeBlogHtml } from '@/lib/safe-content'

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

  it('validates strict timezone-aware timestamps and rejects ambiguous or invalid dates', () => {
    expect(parseStrictTimestampWithZone('2026-12-30T18:30:00.000Z')?.toISOString()).toBe(
      '2026-12-30T18:30:00.000Z'
    )
    expect(parseStrictTimestampWithZone('2026-12-31T00:00:45.123+05:30')?.toISOString()).toBe(
      '2026-12-30T18:30:45.123Z'
    )
    // Leap day valid in 2028, invalid in 2026
    expect(parseStrictTimestampWithZone('2028-02-29T00:00:00Z')?.toISOString()).toBe(
      '2028-02-29T00:00:00.000Z'
    )
    expect(parseStrictTimestampWithZone('2026-02-29T00:00:00Z')).toBeNull()
    expect(parseStrictTimestampWithZone('2026-02-30T10:00:00+05:30')).toBeNull()
    // Ambiguous / missing timezone rejected
    expect(parseStrictTimestampWithZone('2026-12-31T10:00')).toBeNull()
    expect(parseStrictTimestampWithZone('2026-12-31T10:00:00')).toBeNull()
    expect(parseStrictTimestampWithZone('2026-12-31')).toBeNull()
    expect(parseStrictTimestampWithZone('March 5, 2026')).toBeNull()
    expect(parseStrictTimestampWithZone(1767139200000)).toBeNull()
    expect(parseStrictTimestampWithZone('2026-12-31T10:00:00+25:00')).toBeNull()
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
    const midnightIso = parseIstDateTimeInputToIso('2026-12-31T00:00')
    expect(midnightIso).toBe('2026-12-30T18:30:00.000Z')
    expect(formatIstDateTimeInput(midnightIso)).toBe('2026-12-31T00:00')
    expect(formatBlogDisplayDate(midnightIso!)).toBe('December 31, 2026')

    const endOfDayIso = parseIstDateTimeInputToIso('2026-12-31T23:59')
    expect(endOfDayIso).toBe('2026-12-31T18:29:00.000Z')
    expect(formatIstDateTimeInput(endOfDayIso)).toBe('2026-12-31T23:59')

    expect(parseIstDateTimeInputToIso('2027-01-01T00:00')).toBe('2026-12-31T18:30:00.000Z')
    expect(formatBlogDisplayDate('2026-12-31T18:30:00.000Z')).toBe('January 1, 2027')

    expect(parseIstDateTimeInputToIso('2026-02-30T10:00')).toBeNull()
    expect(parseIstDateTimeInputToIso('not-a-date')).toBeNull()
  })

  it('preserves original publication history across edits, unpublish, and republish (including legacy articles)', () => {
    const originalPub = new Date('2026-04-10T06:00:00.000Z')
    const legacyCreated = new Date('2026-02-10T08:00:00.000Z')

    // Client tries to overwrite live publishedAt with "now" -> server preserves original
    expect(
      resolvePatchPublicationState({
        existing: { published: true, publishedAt: originalPub, createdAt: legacyCreated },
        requestedPublished: true,
        requestedPublishedAt: now.toISOString(),
        hasPublishedAtField: true,
        now,
      })
    ).toEqual({ ok: true, published: true, publishedAt: originalPub })

    // Legacy live article without publishedAt stays null while live
    expect(
      resolvePatchPublicationState({
        existing: { published: true, publishedAt: null, createdAt: legacyCreated },
        requestedPublished: true,
        requestedPublishedAt: now.toISOString(),
        hasPublishedAtField: true,
        now,
      })
    ).toEqual({ ok: true, published: true, publishedAt: null })

    // Unpublishing a legacy live article captures createdAt so republishing keeps original date
    const unpubLegacy = resolvePatchPublicationState({
      existing: { published: true, publishedAt: null, createdAt: legacyCreated },
      requestedPublished: false,
      hasPublishedAtField: false,
      now,
    })
    expect(unpubLegacy).toEqual({ ok: true, published: false, publishedAt: legacyCreated })

    // Republishing that legacy article preserves createdAt even if client sends `now`
    expect(
      resolvePatchPublicationState({
        existing: { published: false, publishedAt: legacyCreated, createdAt: legacyCreated },
        requestedPublished: true,
        requestedPublishedAt: now.toISOString(),
        hasPublishedAtField: true,
        now,
      })
    ).toEqual({ ok: true, published: true, publishedAt: legacyCreated })

    // Unpublishing & republishing a standard live article preserves original publishedAt
    expect(
      resolvePatchPublicationState({
        existing: { published: true, publishedAt: originalPub, createdAt: legacyCreated },
        requestedPublished: false,
        hasPublishedAtField: false,
        now,
      })
    ).toEqual({ ok: true, published: false, publishedAt: originalPub })
    expect(
      resolvePatchPublicationState({
        existing: { published: false, publishedAt: originalPub, createdAt: legacyCreated },
        requestedPublished: true,
        requestedPublishedAt: now.toISOString(),
        hasPublishedAtField: true,
        now,
      })
    ).toEqual({ ok: true, published: true, publishedAt: originalPub })

    // Future-scheduled article CAN be rescheduled with strict tz timestamp; preserves exact timestamp if omitted
    const oldSched = new Date('2026-12-30T04:30:45.123Z')
    const newSched = new Date('2027-01-05T04:30:00.000Z')
    expect(
      resolvePatchPublicationState({
        existing: { published: true, publishedAt: oldSched, createdAt: legacyCreated },
        requestedPublished: true,
        hasPublishedAtField: false,
        now,
      })
    ).toEqual({ ok: true, published: true, publishedAt: oldSched })
    expect(
      resolvePatchPublicationState({
        existing: { published: true, publishedAt: oldSched, createdAt: legacyCreated },
        requestedPublished: true,
        requestedPublishedAt: newSched.toISOString(),
        hasPublishedAtField: true,
        now,
      })
    ).toEqual({ ok: true, published: true, publishedAt: newSched })

    // Cancelling a future-scheduled article (with or without publishedAt in payload) clears publishedAt
    expect(
      resolvePatchPublicationState({
        existing: { published: true, publishedAt: oldSched, createdAt: legacyCreated },
        requestedPublished: false,
        hasPublishedAtField: false,
        now,
      })
    ).toEqual({ ok: true, published: false, publishedAt: null })
    expect(
      resolvePatchPublicationState({
        existing: { published: true, publishedAt: oldSched, createdAt: legacyCreated },
        requestedPublished: false,
        requestedPublishedAt: oldSched.toISOString(),
        hasPublishedAtField: true,
        now,
      })
    ).toEqual({ ok: true, published: false, publishedAt: null })

    // First publishing that cancelled article AFTER its old schedule date stamps the new publish time
    const afterCancelledDate = new Date('2027-01-02T09:00:00.000Z')
    expect(
      resolvePatchPublicationState({
        existing: { published: false, publishedAt: null, createdAt: legacyCreated },
        requestedPublished: true,
        hasPublishedAtField: false,
        now: afterCancelledDate,
      })
    ).toEqual({ ok: true, published: true, publishedAt: afterCancelledDate })

    // Saving a never-published draft with a future publishedAt must NOT store a phantom publication timestamp
    expect(
      resolvePatchPublicationState({
        existing: { published: false, publishedAt: null, createdAt: legacyCreated },
        requestedPublished: false,
        requestedPublishedAt: newSched.toISOString(),
        hasPublishedAtField: true,
        now,
      })
    ).toEqual({ ok: true, published: false, publishedAt: null })

    // Editing an unpublished previously-live article as a draft (even passing publishedAt: null) preserves history
    expect(
      resolvePatchPublicationState({
        existing: { published: false, publishedAt: originalPub, createdAt: legacyCreated },
        requestedPublished: false,
        requestedPublishedAt: null,
        hasPublishedAtField: true,
        now,
      })
    ).toEqual({ ok: true, published: false, publishedAt: originalPub })

    // Draft published without explicit publishedAt stamps `now`
    expect(
      resolvePatchPublicationState({
        existing: { published: false, publishedAt: null, createdAt: legacyCreated },
        requestedPublished: true,
        hasPublishedAtField: false,
        now,
      })
    ).toEqual({ ok: true, published: true, publishedAt: now })

    // Ambiguous timezone and invalid calendar date rejected
    expect(
      resolvePatchPublicationState({
        existing: { published: false, publishedAt: null, createdAt: legacyCreated },
        requestedPublished: true,
        requestedPublishedAt: '2026-12-31T10:00:00',
        hasPublishedAtField: true,
        now,
      }).ok
    ).toBe(false)
    expect(
      resolvePatchPublicationState({
        existing: { published: false, publishedAt: null, createdAt: legacyCreated },
        requestedPublished: true,
        requestedPublishedAt: '2026-02-30T10:00:00Z',
        hasPublishedAtField: true,
        now,
      }).ok
    ).toBe(false)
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

describe('blog HTML sanitization and safe JSON-LD serialization', () => {
  it('preserves safe editorial markup, links, images, and tables', () => {
    const html =
      '<h2>Heading</h2><p>Hello <strong>bold</strong> &amp; <em>italic</em> <a href="https://wishblooms.in/create" target="_blank">Create</a></p>' +
      '<ul><li>Item <a href="/blog">Journal</a></li></ul>' +
      '<blockquote><p>Quote <a href="#faq">FAQ</a></p></blockquote>' +
      '<img src="https://res.cloudinary.com/demo/image/upload/v1/sample.jpg" alt="Sample" width="600" height="400" loading="lazy">' +
      '<table><thead><tr><th scope="col">Col</th></tr></thead><tbody><tr><td colspan="1">Val</td></tr></tbody></table><hr><br>'
    const clean = sanitizeBlogHtml(html)
    expect(clean).toContain('<h2>Heading</h2>')
    expect(clean).toContain('<strong>bold</strong>')
    expect(clean).toContain('<em>italic</em>')
    expect(clean).toContain('href="https://wishblooms.in/create"')
    expect(clean).toContain('rel="noopener noreferrer"')
    expect(clean).toContain('href="/blog"')
    expect(clean).toContain('href="#faq"')
    expect(clean).toContain('<img src="https://res.cloudinary.com/demo/image/upload/v1/sample.jpg" alt="Sample" width="600" height="400" loading="lazy" />')
    expect(clean).toContain('<table>')
    expect(clean).toContain('<hr />')
    expect(clean).toContain('<br />')
  })

  it('strips scripts, iframes, svg, event handlers, styles, comments, and unsafe URL schemes', () => {
    const dirty =
      '<!-- secret --><p onclick="alert(1)" onmouseover=alert(2) style="color:red">Safe</p>' +
      '<script>alert("xss")</script>' +
      '<style>body{display:none}</style>' +
      '<iframe src="https://evil.example" srcdoc="<script>alert(1)</script>"></iframe>' +
      '<svg onload="alert(1)"><circle/></svg>' +
      '<a href="javascript:alert(1)">bad1</a>' +
      '<a href="&#106;avascript:alert(2)">bad2</a>' +
      '<a href="java\tscript:alert(3)">bad3</a>' +
      '<a href="//evil.example/x">bad4</a>' +
      '<img src="data:text/html,<script>alert(1)</script>" onerror="alert(1)" alt="x">' +
      '<form action="https://evil.example"><input name="pw"></form>'
    const clean = sanitizeBlogHtml(dirty)
    expect(clean).not.toMatch(/<script/i)
    expect(clean).not.toContain('alert("xss")')
    expect(clean).not.toMatch(/<style/i)
    expect(clean).not.toContain('display:none')
    expect(clean).not.toMatch(/<iframe/i)
    expect(clean).not.toMatch(/<svg/i)
    expect(clean).not.toMatch(/<form/i)
    expect(clean).not.toMatch(/<!--/)
    expect(clean).not.toMatch(/on(click|mouseover|load|error)/i)
    expect(clean).not.toMatch(/style=/i)
    expect(clean).not.toMatch(/javascript:/i)
    expect(clean).not.toMatch(/data:text\/html/i)
    expect(clean).not.toContain('//evil.example')
    expect(clean).toContain('<p>Safe</p>')
    expect(clean).toContain('<a>bad1</a>')
  })

  it('escapes HTML breakout chars and line terminators in JSON-LD while preserving parsed data', () => {
    const payload = {
      '@type': 'BlogPosting',
      headline: 'Gift Guide </script><script>alert(1)</script> & More',
      text: 'line1\u2028line2\u2029line3',
    }
    const serialized = safeJsonLdStringify(payload)
    expect(serialized).not.toContain('</script>')
    expect(serialized).not.toContain('<')
    expect(serialized).not.toContain('>')
    expect(serialized).not.toContain('&')
    expect(serialized).not.toContain('\u2028')
    expect(serialized).not.toContain('\u2029')
    expect(serialized).toContain('\\u003c/script\\u003e')
    expect(JSON.parse(serialized)).toEqual(payload)
  })
})
