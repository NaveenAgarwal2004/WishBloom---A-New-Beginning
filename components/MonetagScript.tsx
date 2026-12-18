'use client'

import { useEffect } from 'react'
import { usePathname } from 'next/navigation'
import { getStoredConsent } from '@/lib/consent'

/**
 * Monetag Ad Script — Temporarily Disabled Across All Routes
 *
 * Retained in source only for a potential future, separately approved and
 * explicitly consent-gated advertising release. Execution is hard-disabled
 * (`MONETAG_ENABLED = false`) and unmounted from app/blog/layout.tsx in Stage 1A.
 */
export const MONETAG_ENABLED = false

const AD_ALLOWED_PATHS = ['/blog']

export function isAdAllowed(pathname: string | null): boolean {
  if (!pathname) return false
  if (AD_ALLOWED_PATHS.includes(pathname)) return true
  if (pathname.startsWith('/blog/')) return true
  return false
}

function removeInjectedMonetagScripts(): void {
  if (typeof document === 'undefined') return
  const existing = document.getElementById('monetag-inpage-push')
  if (existing) {
    existing.remove()
  }
  document
    .querySelectorAll('script[src*="nap5k.com"], script[src*="n6wxm.com"], script[src*="3nbf4.com"]')
    .forEach((node) => node.remove())
}

export default function MonetagScript() {
  const pathname = usePathname()

  useEffect(() => {
    // Hard kill-switch: Monetag execution is temporarily disabled
    if (!MONETAG_ENABLED) {
      removeInjectedMonetagScripts()
      return
    }

    if (!isAdAllowed(pathname) || getStoredConsent() !== 'accepted') {
      removeInjectedMonetagScripts()
      return
    }

    if (!document.getElementById('monetag-inpage-push')) {
      const s1 = document.createElement('script')
      s1.id = 'monetag-inpage-push'
      s1.dataset.zone = '11946408'
      s1.src = 'https://nap5k.com/tag.min.js'
      s1.async = true
      document.body.appendChild(s1)
    }

    return () => {
      removeInjectedMonetagScripts()
    }
  }, [pathname])

  return null
}
