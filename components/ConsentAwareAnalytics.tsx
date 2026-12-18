'use client'

import { useEffect, useSyncExternalStore } from 'react'
import { Analytics } from '@vercel/analytics/next'
import { WebVitals } from '@/app/web-vitals'
import {
  CONSENT_CHANGE_EVENT,
  getStoredConsent,
  revokeAnalyticsGlobals,
  sanitizeAnalyticsEvent,
} from '@/lib/consent'

function subscribeConsent(callback: () => void): () => void {
  window.addEventListener(CONSENT_CHANGE_EVENT, callback)
  window.addEventListener('storage', callback)
  return () => {
    window.removeEventListener(CONSENT_CHANGE_EVENT, callback)
    window.removeEventListener('storage', callback)
  }
}

function getAnalyticsSnapshot(): boolean {
  return getStoredConsent() === 'accepted'
}

function getServerAnalyticsSnapshot(): boolean {
  return false
}

/**
 * Mounts non-essential performance telemetry and Vercel Analytics only
 * when the visitor has explicitly opted into analytics tracking.
 * Strips sensitive paths (personal /[id] keepsakes, /dashboard, /auth) and
 * disarms analytics globals immediately upon consent withdrawal.
 */
export default function ConsentAwareAnalytics() {
  const hasAnalyticsConsent = useSyncExternalStore(
    subscribeConsent,
    getAnalyticsSnapshot,
    getServerAnalyticsSnapshot
  )

  useEffect(() => {
    if (!hasAnalyticsConsent) {
      revokeAnalyticsGlobals()
    }
  }, [hasAnalyticsConsent])

  if (!hasAnalyticsConsent) {
    return null
  }

  return (
    <>
      <WebVitals />
      {process.env.NODE_ENV === 'production' && (
        <Analytics beforeSend={(event) => sanitizeAnalyticsEvent(event)} />
      )}
    </>
  )
}
