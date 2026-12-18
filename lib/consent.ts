export type ConsentChoice = 'accepted' | 'essential'

export const CONSENT_STORAGE_KEY = 'wishbloom_cookie_consent'
export const CONSENT_COOKIE_NAME = 'wishbloom_consent'
export const CONSENT_CHANGE_EVENT = 'wishbloom:consent-change'
export const OPEN_COOKIE_SETTINGS_EVENT = 'wishbloom:open-cookie-settings'

const CONSENT_COOKIE_MAX_AGE_SECONDS = 180 * 24 * 60 * 60 // 180 days

export const ALLOWED_ANALYTICS_STATIC_PATHS = new Set([
  '/',
  '/create',
  '/how-it-works',
  '/about',
  '/contact',
  '/privacy',
  '/terms',
  '/offline',
  '/blog',
])

const ALLOWED_BLOG_POST_PATH_REGEX = /^\/blog\/[a-z0-9-]+$/i

export interface AnalyticsEventLike {
  type: 'pageview' | 'event' | string
  url: string
}

interface WindowWithAnalytics extends Window {
  va?: (event: 'beforeSend' | 'event' | 'pageview', properties?: unknown) => void
  vaq?: [string, unknown?][]
}

export function isValidConsentChoice(value: unknown): value is ConsentChoice {
  return value === 'accepted' || value === 'essential'
}

export function normalizePathnameForAnalytics(rawPathname: string): string {
  if (!rawPathname || rawPathname === '/') return '/'
  return rawPathname.replace(/\/+$/, '') || '/'
}

/**
 * Strict allowlist for public marketing/editorial/wizard paths safe to record
 * when analytics consent is granted. Never permits personal /[id] keepsakes,
 * /dashboard/*, /auth/*, or /api/* paths.
 */
export function isAllowedAnalyticsPathname(rawPathname: string): boolean {
  const normalized = normalizePathnameForAnalytics(rawPathname)
  if (ALLOWED_ANALYTICS_STATIC_PATHS.has(normalized)) {
    return true
  }
  return ALLOWED_BLOG_POST_PATH_REGEX.test(normalized)
}

/**
 * Strip query strings/hashes and drop disallowed private or keepsake URLs.
 */
export function sanitizeAnalyticsUrl(rawUrl: string): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null

  try {
    const parsed = new URL(rawUrl.trim(), 'https://wishblooms.in')
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    const normalizedPath = normalizePathnameForAnalytics(parsed.pathname)
    if (!isAllowedAnalyticsPathname(normalizedPath)) {
      return null
    }
    return `${parsed.origin}${normalizedPath}`
  } catch {
    return null
  }
}

/**
 * Analytics `beforeSend` filter enforcing both current opt-in consent and
 * sensitive-path/query-string redaction.
 */
export function sanitizeAnalyticsEvent<T extends AnalyticsEventLike>(
  event: T,
  consentOverride?: ConsentChoice | null
): T | null {
  const effectiveConsent =
    consentOverride !== undefined ? consentOverride : getStoredConsent()

  if (effectiveConsent !== 'accepted') {
    return null
  }

  const sanitizedUrl = sanitizeAnalyticsUrl(event?.url)
  if (!sanitizedUrl) {
    return null
  }

  return {
    ...event,
    url: sanitizedUrl,
  }
}

/**
 * Disable any active analytics queue/beforeSend handler and remove third-party
 * telemetry/ad scripts from the DOM when consent is absent or withdrawn.
 */
export function revokeAnalyticsGlobals(): void {
  if (typeof window === 'undefined') {
    return
  }

  const win = window as WindowWithAnalytics
  if (typeof win.va === 'function') {
    try {
      win.va('beforeSend', () => null)
    } catch {
      // Ignore third-party stub errors
    }
  }
  if (Array.isArray(win.vaq)) {
    win.vaq.length = 0
  }

  if (typeof document !== 'undefined') {
    const selectors = [
      'script[data-sdkn^="@vercel/analytics"]',
      'script[src*="va.vercel-scripts.com"]',
      'script[src*="/_vercel/insights/script"]',
      'script#monetag-inpage-push',
      'script[src*="nap5k.com"]',
    ]
    for (const selector of selectors) {
      document.querySelectorAll(selector).forEach((el) => el.remove())
    }
  }
}

export function getStoredConsent(): ConsentChoice | null {
  if (typeof window === 'undefined') {
    return null
  }

  try {
    const raw = window.localStorage.getItem(CONSENT_STORAGE_KEY)
    return isValidConsentChoice(raw) ? raw : null
  } catch {
    return null
  }
}

export function buildConsentCookieString(
  choice: ConsentChoice,
  isHttps: boolean
): string {
  const secureAttr = isHttps ? '; Secure' : ''
  return `${CONSENT_COOKIE_NAME}=${choice}; path=/; max-age=${CONSENT_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax${secureAttr}`
}

export function saveConsent(choice: ConsentChoice): void {
  if (typeof window === 'undefined') {
    return
  }

  try {
    window.localStorage.setItem(CONSENT_STORAGE_KEY, choice)
  } catch {
    // Ignore storage errors (private browsing / restricted storage)
  }

  try {
    const isHttps = window.location?.protocol === 'https:'
    document.cookie = buildConsentCookieString(choice, isHttps)
  } catch {
    // Ignore cookie errors if blocked
  }

  if (choice !== 'accepted') {
    revokeAnalyticsGlobals()
  }

  window.dispatchEvent(new CustomEvent(CONSENT_CHANGE_EVENT, { detail: choice }))
}

export function openCookieSettings(): void {
  if (typeof window === 'undefined') {
    return
  }
  window.dispatchEvent(new Event(OPEN_COOKIE_SETTINGS_EVENT))
}
