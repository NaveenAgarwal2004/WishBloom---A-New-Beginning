'use client'

import { useEffect, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { ShieldCheck } from 'lucide-react'
import {
  CONSENT_CHANGE_EVENT,
  ConsentChoice,
  OPEN_COOKIE_SETTINGS_EVENT,
  getStoredConsent,
  saveConsent,
} from '@/lib/consent'

function subscribeConsentChoice(callback: () => void): () => void {
  window.addEventListener(CONSENT_CHANGE_EVENT, callback)
  window.addEventListener('storage', callback)
  return () => {
    window.removeEventListener(CONSENT_CHANGE_EVENT, callback)
    window.removeEventListener('storage', callback)
  }
}

function getHasStoredChoice(): boolean {
  return getStoredConsent() !== null
}

function getServerHasStoredChoice(): boolean {
  // Default true on server so the banner is hidden during SSR and appears only on client if unset
  return true
}

/**
 * Lightweight, accessible GDPR/ePrivacy Cookie & Analytics Consent banner.
 * Uses useSyncExternalStore to stay hydration-safe, and sits above the mobile
 * bottom navigation bar without obscuring primary page actions.
 */
export default function CookieConsent() {
  const hasStoredChoice = useSyncExternalStore(
    subscribeConsentChoice,
    getHasStoredChoice,
    getServerHasStoredChoice
  )
  const [reopened, setReopened] = useState(false)

  useEffect(() => {
    const handleOpenSettings = () => {
      setReopened(true)
    }

    window.addEventListener(OPEN_COOKIE_SETTINGS_EVENT, handleOpenSettings)
    return () => {
      window.removeEventListener(OPEN_COOKIE_SETTINGS_EVENT, handleOpenSettings)
    }
  }, [])

  const handleChoice = (choice: ConsentChoice) => {
    saveConsent(choice)
    setReopened(false)
  }

  if (hasStoredChoice && !reopened) {
    return null
  }

  return (
    <aside
      role="region"
      aria-label="Cookie preferences"
      data-testid="cookie-consent-banner"
      className="fixed bottom-20 left-3 right-3 md:bottom-4 md:left-4 md:right-auto md:max-w-xs z-40 rounded-2xl bg-warmCream-50/95 backdrop-blur-md border border-warmCream-300 shadow-medium p-3.5 sm:p-4 text-warmCream-900"
    >
      <div className="flex items-start gap-2.5">
        <div
          className="mt-0.5 rounded-full bg-fadedGold/15 p-1.5 text-sepiaInk flex-shrink-0"
          aria-hidden="true"
        >
          <ShieldCheck className="w-4 h-4" />
        </div>

        <div className="space-y-2 flex-1">
          <h2 className="text-body-sm font-heading font-bold text-sepiaInk leading-snug">
            Cookie &amp; Privacy Preferences
          </h2>

          <p className="text-caption font-body text-warmCream-700 leading-snug">
            Essential storage keeps sessions and isolated drafts working. Optional analytics only measure public pages.{' '}
            <Link
              href="/privacy"
              className="underline font-medium text-burntSienna hover:text-sepiaInk transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burntSienna rounded"
            >
              Privacy Policy
            </Link>
          </p>

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <button
              type="button"
              onClick={() => handleChoice('essential')}
              data-testid="cookie-essential-btn"
              className="px-3.5 py-2 rounded-lg text-caption font-body font-semibold bg-warmCream-200 text-warmCream-900 border border-warmCream-400 hover:bg-warmCream-300 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sepiaInk"
            >
              Essential Only
            </button>
            <button
              type="button"
              onClick={() => handleChoice('accepted')}
              data-testid="cookie-accept-btn"
              className="px-3.5 py-2 rounded-lg text-caption font-body font-semibold bg-burntSienna text-white hover:bg-burntSienna/90 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burntSienna focus-visible:ring-offset-2 focus-visible:ring-offset-warmCream-50"
            >
              Accept All
            </button>
          </div>
        </div>
      </div>
    </aside>
  )
}
