import { describe, it, expect } from '@jest/globals'
import {
  CONSENT_COOKIE_NAME,
  CONSENT_STORAGE_KEY,
  getStoredConsent,
  isValidConsentChoice,
} from '@/lib/consent'

describe('Cookie Consent Utilities', () => {
  it('validates recognized consent choices strictly', () => {
    expect(isValidConsentChoice('accepted')).toBe(true)
    expect(isValidConsentChoice('essential')).toBe(true)
    expect(isValidConsentChoice('all')).toBe(false)
    expect(isValidConsentChoice(null)).toBe(false)
    expect(isValidConsentChoice(undefined)).toBe(false)
    expect(isValidConsentChoice('')).toBe(false)
  })

  it('uses stable storage and cookie identifiers', () => {
    expect(CONSENT_STORAGE_KEY).toBe('wishbloom_cookie_consent')
    expect(CONSENT_COOKIE_NAME).toBe('wishbloom_consent')
  })

  it('returns null safely when invoked in SSR/node environment', () => {
    expect(getStoredConsent()).toBeNull()
  })
})
