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

export interface AnalyticsEventLike<TType extends string = string> {
  type: TType
  url: string
  referrer?: string | null
  ref?: string | null
}

interface WindowWithAnalytics extends Window {
  va?: (event: 'beforeSend' | 'event' | 'pageview', properties?: unknown) => void
  vaq?: [string, unknown?][]
}

let cookieSettingsRequested = false
const cookieSettingsListeners = new Set<() => void>()

function notifyCookieSettingsListeners(): void {
  for (const listener of cookieSettingsListeners) {
    try {
      listener()
    } catch {
      // Ignore listener failure
    }
  }
}

export function subscribeCookieSettings(callback: () => void): () => void {
  cookieSettingsListeners.add(callback)
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener(OPEN_COOKIE_SETTINGS_EVENT, callback)
  }
  return () => {
    cookieSettingsListeners.delete(callback)
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener(OPEN_COOKIE_SETTINGS_EVENT, callback)
    }
  }
}

export function getCookieSettingsOpenSnapshot(): boolean {
  return cookieSettingsRequested
}

export function getCookieSettingsServerSnapshot(): boolean {
  return false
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
 * Sanitize optional analytics referrer values:
 * - Same-origin or WishBloom referrers must match the public path allowlist and lose query/hash tokens.
 * - Cross-origin referrers retain origin only so third-party referrer query/path secrets never leak.
 */
export function sanitizeAnalyticsReferrer(
  rawReferrer: string | null | undefined,
  currentUrl?: string
): string | undefined {
  if (!rawReferrer || typeof rawReferrer !== 'string') {
    return undefined
  }

  const trimmed = rawReferrer.trim()
  if (!trimmed) {
    return undefined
  }

  try {
    const parsed = new URL(trimmed, 'https://wishblooms.in')
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined
    }

    let currentOrigin = 'https://wishblooms.in'
    if (currentUrl) {
      try {
        currentOrigin = new URL(currentUrl, 'https://wishblooms.in').origin
      } catch {
        // Fallback to default origin
      }
    } else if (typeof window !== 'undefined' && window.location?.origin) {
      currentOrigin = window.location.origin
    }

    const isSameApp =
      parsed.origin === currentOrigin ||
      parsed.hostname === 'wishblooms.in' ||
      parsed.hostname.endsWith('.wishblooms.in')

    if (isSameApp) {
      const normalizedPath = normalizePathnameForAnalytics(parsed.pathname)
      return isAllowedAnalyticsPathname(normalizedPath)
        ? `${parsed.origin}${normalizedPath}`
        : undefined
    }

    return parsed.origin
  } catch {
    return undefined
  }
}

/**
 * Analytics `beforeSend` filter enforcing current opt-in consent,
 * sensitive-path/query-string redaction, and safe referrer scrubbing.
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

  const rawRef =
    typeof event?.referrer === 'string'
      ? event.referrer
      : typeof event?.ref === 'string'
        ? event.ref
        : undefined
  const sanitizedReferrer = sanitizeAnalyticsReferrer(rawRef, sanitizedUrl)

  const sanitized: AnalyticsEventLike<T['type']> = {
    type: (typeof event?.type === 'string' ? event.type : 'pageview') as T['type'],
    url: sanitizedUrl,
    ...(sanitizedReferrer ? { referrer: sanitizedReferrer } : {}),
  }
  return sanitized as T
}

/**
 * Disable any active analytics queue/beforeSend handler and remove third-party
 * telemetry/ad scripts from the DOM when consent is absent, withdrawn, or on
 * private routes.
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
  if ('webAnalyticsBeforeSend' in win) {
    try {
      ;(win as unknown as Record<string, unknown>).webAnalyticsBeforeSend = () => null
    } catch {
      // Ignore readonly window globals
    }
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

  cookieSettingsRequested = false
  notifyCookieSettingsListeners()
  window.dispatchEvent(new CustomEvent(CONSENT_CHANGE_EVENT, { detail: choice }))
}

export function openCookieSettings(): void {
  if (typeof window === 'undefined') {
    return
  }
  cookieSettingsRequested = true
  notifyCookieSettingsListeners()
  window.dispatchEvent(new Event(OPEN_COOKIE_SETTINGS_EVENT))
}

export function closeCookieSettings(): void {
  cookieSettingsRequested = false
  notifyCookieSettingsListeners()
}
