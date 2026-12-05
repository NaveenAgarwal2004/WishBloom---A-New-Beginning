export type ConsentChoice = 'accepted' | 'essential'

export const CONSENT_STORAGE_KEY = 'wishbloom_cookie_consent'
export const CONSENT_COOKIE_NAME = 'wishbloom_consent'
export const CONSENT_CHANGE_EVENT = 'wishbloom:consent-change'
export const OPEN_COOKIE_SETTINGS_EVENT = 'wishbloom:open-cookie-settings'

const CONSENT_COOKIE_MAX_AGE_SECONDS = 180 * 24 * 60 * 60 // 180 days

export function isValidConsentChoice(value: unknown): value is ConsentChoice {
  return value === 'accepted' || value === 'essential'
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
    document.cookie = `${CONSENT_COOKIE_NAME}=${choice}; path=/; max-age=${CONSENT_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`
  } catch {
    // Ignore cookie errors if blocked
  }

  window.dispatchEvent(new CustomEvent(CONSENT_CHANGE_EVENT, { detail: choice }))
}

export function openCookieSettings(): void {
  if (typeof window === 'undefined') {
    return
  }
  window.dispatchEvent(new Event(OPEN_COOKIE_SETTINGS_EVENT))
}
