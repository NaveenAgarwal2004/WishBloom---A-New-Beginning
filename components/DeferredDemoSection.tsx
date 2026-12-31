'use client'

import { useEffect, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import { sampleWishBloom } from '@/lib/sampleData'

const Hero = dynamic(() => import('@/components/Hero'), { ssr: false })
const IntroMessage = dynamic(() => import('@/components/IntroMessage'), { ssr: false })
const MemoryGallery = dynamic(() => import('@/components/MemoryGallery'), { ssr: false })
const MessagesSection = dynamic(() => import('@/components/MessagesSection'), { ssr: false })
const CelebrationSection = dynamic(() => import('@/components/CelebrationSection'), { ssr: false })

const DEMO_HASHES = new Set(['#demo-section', '#intro-message', '#memories'])

/**
 * Defers downloading and hydrating the below-the-fold interactive sample
 * WishBloom (which pulls framer-motion and interactive cake/gallery widgets)
 * until the visitor scrolls near #demo-section or clicks to view it.
 */
export default function DeferredDemoSection() {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const pendingHashRef = useRef<string | null>(null)
  const [shouldLoad, setShouldLoad] = useState(false)

  useEffect(() => {
    if (shouldLoad || typeof window === 'undefined') return

    let cancelled = false
    const triggerLoad = (targetHash?: string) => {
      if (targetHash && DEMO_HASHES.has(targetHash)) {
        pendingHashRef.current = targetHash
      }
      if (!cancelled) {
        setShouldLoad(true)
      }
    }

    let rafId: number | null = null
    if (DEMO_HASHES.has(window.location.hash)) {
      pendingHashRef.current = window.location.hash
      rafId = window.requestAnimationFrame(() => triggerLoad(window.location.hash))
    } else if (window.scrollY > 24) {
      rafId = window.requestAnimationFrame(() => triggerLoad())
    }

    const onScroll = () => {
      if (window.scrollY > 24) {
        triggerLoad()
      }
    }

    const onHashChange = () => {
      triggerLoad(window.location.hash)
    }

    // Handle clicks on same-page demo anchor links even if the hash already matches
    const onDocumentClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      const anchor = target?.closest?.('a[href^="#"]') as HTMLAnchorElement | null
      if (!anchor) return
      const href = anchor.getAttribute('href')
      if (href && DEMO_HASHES.has(href)) {
        triggerLoad(href)
      }
    }

    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('hashchange', onHashChange, { passive: true })
    document.addEventListener('click', onDocumentClick, { capture: true })
    return () => {
      cancelled = true
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('hashchange', onHashChange)
      document.removeEventListener('click', onDocumentClick, { capture: true })
    }
  }, [shouldLoad])

  // Once the deferred chunks mount the requested anchor target, scroll it into view.
  useEffect(() => {
    if (!shouldLoad || typeof document === 'undefined') return
    const hash = pendingHashRef.current
    if (!hash || !DEMO_HASHES.has(hash)) return

    const targetId = hash.slice(1)
    const scrollToTarget = (): boolean => {
      const el = document.getElementById(targetId)
      if (!el) return false
      pendingHashRef.current = null
      el.scrollIntoView({ behavior: 'auto', block: 'start' })
      return true
    }

    if (scrollToTarget()) return

    const root = containerRef.current ?? document.body
    const observer = new MutationObserver(() => {
      if (scrollToTarget()) {
        observer.disconnect()
      }
    })
    observer.observe(root, { childList: true, subtree: true })

    const timer = window.setTimeout(() => {
      observer.disconnect()
    }, 10000)

    return () => {
      observer.disconnect()
      window.clearTimeout(timer)
    }
  }, [shouldLoad])

  return (
    <div
      id="demo-section"
      ref={containerRef}
      className="border-t border-warmCream-200"
      style={{ contentVisibility: 'auto', containIntrinsicSize: '0 4000px' }}
    >
      <div className="bg-warmCream-200/50 py-6 text-center border-b border-warmCream-300">
        <p className="text-body-lg font-heading italic text-sepiaInk">
          Below is a live interactive preview of a WishBloom birthday scrapbook
        </p>
      </div>

      {shouldLoad ? (
        <>
          <Hero
            recipientName={sampleWishBloom.recipientName}
            age={sampleWishBloom.age}
            creativeAgeDescription={sampleWishBloom.creativeAgeDescription}
          />
          <IntroMessage message={sampleWishBloom.introMessage} />
          <MemoryGallery memories={sampleWishBloom.memories} />
          <MessagesSection messages={sampleWishBloom.messages} />
          <CelebrationSection
            age={sampleWishBloom.age}
            celebrationWishPhrases={sampleWishBloom.celebrationWishPhrases}
            contributors={sampleWishBloom.contributors}
          />
        </>
      ) : (
        <div className="min-h-[600px] flex items-center justify-center bg-gradient-to-b from-warmCream-100 to-rosePetal/10 px-4 py-20 text-center">
          <div className="max-w-xl mx-auto space-y-4">
            <p className="text-h5 font-heading font-semibold text-sepiaInk">
              Interactive WishBloom Preview
            </p>
            <p className="text-body font-body text-warmCream-700">
              Scroll to explore Emma&apos;s sample birthday scrapbook with pressed-flower memories,
              letters, and interactive candles.
            </p>
            <button
              type="button"
              onClick={() => setShouldLoad(true)}
              className="inline-flex items-center justify-center px-6 py-3 rounded-full bg-burntSienna text-warmCream-50 font-heading font-semibold text-body-sm hover:bg-burntSienna/90 transition-colors focus-visible-ring"
            >
              Load Interactive Preview
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
