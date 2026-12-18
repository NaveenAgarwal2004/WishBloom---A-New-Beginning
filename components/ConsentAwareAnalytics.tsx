'use client'

import { useEffect, useSyncExternalStore } from 'react'
import { usePathname } from 'next/navigation'
import { Analytics } from '@vercel/analytics/next'
import { WebVitals } from '@/app/web-vitals'
import {
  CONSENT_CHANGE_EVENT,
  getStoredConsent,
  isAllowedAnalyticsPathname,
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
 * Mounts non-essential performance telemetry and Vercel Analytics only when
 * the visitor has actively opted in AND is viewing an allowlisted public route.
 * Never mounts or dispatches telemetry on personal /[id] keepsakes, /dashboard,
 * or /auth/*, and disarms analytics globals immediately upon withdrawal.
 */
export default function ConsentAwareAnalytics() {
  const pathname = usePathname()
  const hasAnalyticsConsent = useSyncExternalStore(
    subscribeConsent,
    getAnalyticsSnapshot,
    getServerAnalyticsSnapshot
  )
  const isAllowedPath = pathname ? isAllowedAnalyticsPathname(pathname) : false
  const shouldEnableTelemetry = hasAnalyticsConsent && isAllowedPath

  useEffect(() => {
    if (!shouldEnableTelemetry) {
      revokeAnalyticsGlobals()
    }
  }, [shouldEnableTelemetry])

  if (!shouldEnableTelemetry) {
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
