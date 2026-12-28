'use client'

import { motion, useScroll, useTransform, useReducedMotion } from 'framer-motion'
import FloralDecoration from './FloralDecoration'
import { useRouter } from 'next/navigation'
import Link from 'next/link'

interface HeroProps {
  recipientName: string
  age?: number
  creativeAgeDescription?: string
}

export default function Hero({ recipientName, creativeAgeDescription }: HeroProps) {
  const router = useRouter()
  const shouldReduceMotion = useReducedMotion()

  // Parallax effect: Track scroll position
  const { scrollY } = useScroll()

  // Create parallax transforms for background elements (disabled for reduced motion)
  // Background moves slower (0-150px) while foreground moves normally
  const yBgRight = useTransform(scrollY, [0, 500], shouldReduceMotion ? [0, 0] : [0, 150])
  const yBgLeft = useTransform(scrollY, [0, 500], shouldReduceMotion ? [0, 0] : [0, 100])

  return (
    <section
      className="relative min-h-screen flex items-center justify-center bg-gradient-to-b from-warmCream-100 to-rosePetal/10 overflow-hidden px-4 md:px-8 py-16 md:py-32"
      aria-label="Hero section"
    >
      {/* Parallax Background Florals */}
      <motion.div
        className="absolute -top-20 -right-20 md:top-0 md:right-0 opacity-40"
        style={{ y: yBgRight }}
      >
        <FloralDecoration
          size={400}
          color="#D4859D"
        />
      </motion.div>

      <motion.div
        className="absolute top-8 left-8 opacity-25"
        style={{ y: yBgLeft }}
      >
        <FloralDecoration
          size={120}
          color="#A88BC7"
        />
      </motion.div>

      {/* Soft radial warm-paper depth overlay without heavy CPU SVG noise shader */}
      <div className="absolute inset-0 bg-gradient-radial from-transparent via-warmCream-100/20 to-warmCream-200/40 pointer-events-none" aria-hidden="true" />

      {/* Main Content (no parallax - moves with scroll normally) */}
      <div className="relative z-10 text-center max-w-5xl mx-auto">
        <motion.h2
          className="font-heading font-bold text-sepiaInk mb-8"
          style={{ fontSize: 'clamp(48px, 10vw, 120px)' }}
          initial={{ opacity: 0, scale: 0.92 }}
          whileInView={{ opacity: 1, scale: 1 }}
          viewport={{ once: true, amount: 0.3 }}
          transition={{ duration: 0.6 }}
        >
          {recipientName}
        </motion.h2>

        <svg
          className="mx-auto mb-12 w-full max-w-[400px]"
          viewBox="0 0 400 20"
          aria-hidden="true"
        >
          <path
            d="M 10 15 Q 100 5, 200 10 T 390 15"
            stroke="#D4A373"
            strokeWidth="5"
            fill="none"
            strokeLinecap="round"
          />
        </svg>

        {creativeAgeDescription && (
          <p className="text-h4 md:text-h3 font-body text-warmCream-700 mb-16">
            {creativeAgeDescription}
          </p>
        )}

        <motion.button
          className="px-12 py-6 bg-burntSienna text-warmCream-50 rounded-xl text-h5 md:text-h4 font-heading font-semibold shadow-dramatic hover:shadow-elevated transition-all duration-300 focus-visible-ring"
          whileHover={shouldReduceMotion ? {} : {
            scale: 1.05,
            y: -8,
            rotate: -1,
            boxShadow: '0px 8px 24px rgba(212, 163, 115, 0.3)'
          }}
          whileTap={shouldReduceMotion ? {} : { scale: 0.95 }}
          data-testid="explore-memories-button"
          onClick={() => {
            const target = document.getElementById('intro-message') || document.getElementById('memories')
            if (target) {
              target.scrollIntoView({ behavior: 'smooth' })
            } else {
              router.push('/create')
            }
          }}
          aria-label="Explore your memories"
        >
          Explore Your Memories ✨
        </motion.button>

        <div className="mt-4">
          <Link href="/create" prefetch={false} data-testid="cta-create-link" className="underline text-burntSienna hover:text-sepiaInk text-body">
            Start creating →
          </Link>
        </div>

        <div className="absolute bottom-8 left-1/2 -translate-x-1/2 motion-safe:animate-bounce" aria-hidden="true">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" className="text-burntSienna">
            <path d="M12 5v14m0 0l-7-7m7 7l7-7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
      </div>
    </section>
  )
}
