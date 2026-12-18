import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals'
import {
  CONSENT_COOKIE_NAME,
  CONSENT_STORAGE_KEY,
  buildConsentCookieString,
  closeCookieSettings,
  getCookieSettingsOpenSnapshot,
  getStoredConsent,
  isAllowedAnalyticsPathname,
  isValidConsentChoice,
  openCookieSettings,
  revokeAnalyticsGlobals,
  sanitizeAnalyticsEvent,
  sanitizeAnalyticsReferrer,
  sanitizeAnalyticsUrl,
  saveConsent,
  subscribeCookieSettings,
} from '@/lib/consent'
import { canTransmitTelemetry, reportWebVitals, type Metric } from '@/lib/performance'

describe('Cookie Consent, URL Redaction & Telemetry Withdrawal Utilities', () => {
  const originalWindow = (globalThis as Record<string, unknown>).window
  const originalDocument = (globalThis as Record<string, unknown>).document
  const originalFetch = (globalThis as Record<string, unknown>).fetch
  const originalNodeEnv = process.env.NODE_ENV

  afterEach(() => {
    ;(globalThis as Record<string, unknown>).window = originalWindow
    ;(globalThis as Record<string, unknown>).document = originalDocument
    ;(globalThis as Record<string, unknown>).fetch = originalFetch
    ;(process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv
  })

  it('validates recognized consent choices strictly', () => {
    expect(isValidConsentChoice('accepted')).toBe(true)
    expect(isValidConsentChoice('essential')).toBe(true)
    expect(isValidConsentChoice('all')).toBe(false)
    expect(isValidConsentChoice(null)).toBe(false)
    expect(isValidConsentChoice(undefined)).toBe(false)
    expect(isValidConsentChoice('')).toBe(false)
  })

  it('uses stable storage and cookie identifiers and returns null in SSR', () => {
    expect(CONSENT_STORAGE_KEY).toBe('wishbloom_cookie_consent')
    expect(CONSENT_COOKIE_NAME).toBe('wishbloom_consent')
    expect(getStoredConsent()).toBeNull()
    expect(canTransmitTelemetry()).toBe(false)
  })

  it('sets Secure attribute over HTTPS and preserves SameSite=Lax', () => {
    const httpsCookie = buildConsentCookieString('accepted', true)
    expect(httpsCookie).toContain('wishbloom_consent=accepted')
    expect(httpsCookie).toContain('SameSite=Lax')
    expect(httpsCookie).toContain('; Secure')

    const httpCookie = buildConsentCookieString('essential', false)
    expect(httpCookie).toContain('wishbloom_consent=essential')
    expect(httpCookie).toContain('SameSite=Lax')
    expect(httpCookie).not.toContain('; Secure')
  })

  it('allows only public editorial/wizard paths and blocks keepsakes, dashboard, auth, and api routes', () => {
    expect(isAllowedAnalyticsPathname('/')).toBe(true)
    expect(isAllowedAnalyticsPathname('/create')).toBe(true)
    expect(isAllowedAnalyticsPathname('/blog')).toBe(true)
    expect(isAllowedAnalyticsPathname('/blog/birthday-letter-ideas')).toBe(true)
    expect(isAllowedAnalyticsPathname('/privacy')).toBe(true)
    expect(isAllowedAnalyticsPathname('/how-it-works/')).toBe(true)

    expect(isAllowedAnalyticsPathname('/AbCdEf1234')).toBe(false)
    expect(isAllowedAnalyticsPathname('/emma-25th-birthday')).toBe(false)
    expect(isAllowedAnalyticsPathname('/dashboard')).toBe(false)
    expect(isAllowedAnalyticsPathname('/dashboard/blog/edit/test-post')).toBe(false)
    expect(isAllowedAnalyticsPathname('/auth/signin')).toBe(false)
    expect(isAllowedAnalyticsPathname('/api/wishblooms')).toBe(false)
  })

  it('strips query parameters/hashes and filters analytics events by consent + allowlist', () => {
    expect(
      sanitizeAnalyticsUrl('https://wishblooms.in/blog/birthday-ideas/?utm_source=x&token=secret#top')
    ).toBe('https://wishblooms.in/blog/birthday-ideas')

    expect(
      sanitizeAnalyticsUrl('https://wishblooms.in/AbCdEf1234?ref=email')
    ).toBeNull()

    expect(
      sanitizeAnalyticsUrl('https://wishblooms.in/dashboard?tab=drafts')
    ).toBeNull()

    expect(
      sanitizeAnalyticsEvent(
        { type: 'pageview', url: 'https://wishblooms.in/blog/gift-guide?email=a@b.com' },
        'accepted'
      )
    ).toEqual({
      type: 'pageview',
      url: 'https://wishblooms.in/blog/gift-guide',
    })

    expect(
      sanitizeAnalyticsEvent(
        { type: 'pageview', url: 'https://wishblooms.in/AbCdEf1234' },
        'accepted'
      )
    ).toBeNull()

    expect(
      sanitizeAnalyticsEvent(
        { type: 'pageview', url: 'https://wishblooms.in/' },
        'essential'
      )
    ).toBeNull()
  })

  describe('consent withdrawal & telemetry gating in browser environment', () => {
    let storageMap: Map<string, string>
    let writtenCookies: string[]
    let removedSelectors: string[]
    let mockVa: jest.Mock
    let mockGtag: jest.Mock
    let mockFetch: jest.Mock

    beforeEach(() => {
      storageMap = new Map()
      writtenCookies = []
      removedSelectors = []
      mockVa = jest.fn()
      mockGtag = jest.fn()
      mockFetch = jest.fn(async () => new Response(null, { status: 200 }))

      ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'

      global.fetch = mockFetch as unknown as typeof fetch

      const fakeWindow = {
        location: { protocol: 'https:' },
        localStorage: {
          getItem: (k: string) => storageMap.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storageMap.set(k, v)
          },
          removeItem: (k: string) => {
            storageMap.delete(k)
          },
        },
        dispatchEvent: jest.fn(),
        va: mockVa,
        vaq: [['pageview', { route: '/' }]],
        gtag: mockGtag,
      }

      ;(globalThis as Record<string, unknown>).window = fakeWindow
      ;(globalThis as Record<string, unknown>).CustomEvent = class {
        type: string
        detail: unknown
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type
          this.detail = init?.detail
        }
      }

      let cookieVal = ''
      ;(globalThis as Record<string, unknown>).document = {
        set cookie(v: string) {
          cookieVal = v
          writtenCookies.push(v)
        },
        get cookie() {
          return cookieVal
        },
        querySelectorAll: (selector: string) => {
          removedSelectors.push(selector)
          return [{ remove: jest.fn() }]
        },
      }
    })

    it('blocks telemetry transmission after consent withdrawal even for existing metric listeners', () => {
      const sampleMetric: Metric = {
        id: 'v1-lcp',
        name: 'LCP',
        value: 1450,
        rating: 'good',
        delta: 1450,
        entries: [],
      }

      // No consent stored yet -> blocked
      reportWebVitals(sampleMetric)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockGtag).not.toHaveBeenCalled()

      // Visitor accepts -> cookie has Secure flag and telemetry sends
      saveConsent('accepted')
      expect(writtenCookies[0]).toContain('; Secure')
      expect(canTransmitTelemetry()).toBe(true)

      reportWebVitals(sampleMetric)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(mockGtag).toHaveBeenCalledTimes(1)

      mockFetch.mockClear()
      mockGtag.mockClear()
      mockVa.mockClear()

      // Visitor withdraws consent -> disarms va, clears queue, removes scripts, blocks subsequent metrics
      saveConsent('essential')
      expect(canTransmitTelemetry()).toBe(false)
      expect(mockVa).toHaveBeenCalledWith('beforeSend', expect.any(Function))
      const registeredFn = mockVa.mock.calls[0][1] as (e: unknown) => unknown
      expect(registeredFn({ type: 'pageview', url: 'https://wishblooms.in/' })).toBeNull()
      expect(((globalThis as Record<string, unknown>).window as { vaq: unknown[] }).vaq).toHaveLength(0)
      expect(removedSelectors.length).toBeGreaterThan(0)

      reportWebVitals(sampleMetric)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockGtag).not.toHaveBeenCalled()

      revokeAnalyticsGlobals()
      expect(mockVa).toHaveBeenCalledTimes(2)
    })

    it('drops sensitive gift/auth referrers, blocks private-path WebVitals, and keeps cookie settings store race-free', () => {
      // Referrer scrubbing
      expect(
        sanitizeAnalyticsReferrer('https://wishblooms.in/secret-gift-slug?token=abc', 'https://wishblooms.in/create')
      ).toBeUndefined()
      expect(
        sanitizeAnalyticsReferrer('https://wishblooms.in/dashboard?tab=drafts', 'https://wishblooms.in/create')
      ).toBeUndefined()
      expect(
        sanitizeAnalyticsReferrer('https://wishblooms.in/blog/my-post?utm=123', 'https://wishblooms.in/')
      ).toBe('https://wishblooms.in/blog/my-post')
      expect(
        sanitizeAnalyticsReferrer('https://google.com/search?q=secret+name', 'https://wishblooms.in/')
      ).toBe('https://google.com')

      expect(
        sanitizeAnalyticsEvent(
          {
            type: 'pageview',
            url: 'https://wishblooms.in/create?draftId=999',
            referrer: 'https://wishblooms.in/emma-25th-birthday?invite=1',
          },
          'accepted'
        )
      ).toEqual({
        type: 'pageview',
        url: 'https://wishblooms.in/create',
      })

      // Disallowed pathname blocks WebVitals even when consent is accepted
      saveConsent('accepted')
      ;((globalThis as Record<string, unknown>).window as { location: { protocol: string; pathname?: string } }).location.pathname =
        '/emma-private-keepsake'
      expect(canTransmitTelemetry()).toBe(false)
      reportWebVitals({
        id: 'v1-cls',
        name: 'CLS',
        value: 0.05,
        rating: 'good',
        delta: 0.05,
        entries: [],
      })
      expect(mockFetch).not.toHaveBeenCalled()

      // Cookie settings store remembers reopen requests before late subscribers attach
      closeCookieSettings()
      expect(getCookieSettingsOpenSnapshot()).toBe(false)
      openCookieSettings()
      expect(getCookieSettingsOpenSnapshot()).toBe(true)

      const notifications: boolean[] = []
      const unsub = subscribeCookieSettings(() => {
        notifications.push(getCookieSettingsOpenSnapshot())
      })
      saveConsent('essential')
      expect(getCookieSettingsOpenSnapshot()).toBe(false)
      expect(notifications).toContain(false)
      unsub()
    })
  })
})
