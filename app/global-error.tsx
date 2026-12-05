'use client'

import { useEffect } from 'react'
import './globals.css'

/**
 * Root-level Error Boundary for Next.js App Router.
 * Catches fatal errors thrown inside app/layout.tsx or global providers.
 * Must render its own <html> and <body> tags and avoid heavy client dependencies.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    console.error('Global root error:', error)
  }, [error])

  return (
    <html lang="en">
      <body
        className="min-h-screen bg-warmCream-100 text-sepiaInk antialiased flex items-center justify-center px-4"
        style={{
          backgroundColor: '#FBF7F0',
          color: '#7A5C47',
          fontFamily: 'Georgia, serif',
          margin: 0,
        }}
      >
        <main className="max-w-2xl w-full text-center py-12">
          {/* Decorative pressed flower (pure SVG, zero animation library dependency) */}
          <svg
            className="w-28 h-28 mx-auto mb-8 text-fadedRose opacity-60"
            style={{ color: '#C97B84' }}
            viewBox="0 0 100 100"
            aria-hidden="true"
          >
            <circle cx="50" cy="50" r="12" fill="currentColor" />
            {Array.from({ length: 6 }).map((_, i) => {
              const angle = (i * 360) / 6
              return (
                <ellipse
                  key={i}
                  cx="50"
                  cy="30"
                  rx="8"
                  ry="16"
                  fill="currentColor"
                  opacity="0.8"
                  transform={`rotate(${angle} 50 50)`}
                />
              )
            })}
          </svg>

          <h1
            className="text-h2 font-heading font-bold text-sepiaInk mb-4"
            style={{ color: '#7A5C47' }}
          >
            A Petal Fell Out of Place
          </h1>

          <p
            className="text-body-lg font-body text-warmCream-700 leading-loose mb-8"
            style={{ color: '#6B5D52' }}
          >
            We ran into an unexpected snag loading the keepsake garden. Please try refreshing or return to the homepage.
          </p>

          {error.digest && (
            <p
              className="text-caption font-mono text-warmCream-500 mb-6"
              style={{ color: '#9B8B7E' }}
            >
              Reference ID: {error.digest}
            </p>
          )}

          {process.env.NODE_ENV === 'development' && error.message && (
            <div className="mb-8 p-4 bg-warmCream-200 rounded-xl text-left max-w-xl mx-auto">
              <p className="text-body-sm font-mono text-burntSienna break-words">
                <strong>Error:</strong> {error.message}
              </p>
            </div>
          )}

          <div className="flex flex-wrap gap-4 justify-center">
            <button
              type="button"
              onClick={() => reset()}
              className="px-8 py-4 bg-burntSienna text-warmCream-50 rounded-xl text-h6 font-heading font-semibold hover:shadow-colored-gold transition-all cursor-pointer"
              style={{
                backgroundColor: '#A0522D',
                color: '#FFFDF9',
              }}
            >
              Try Again
            </button>
            <button
              type="button"
              onClick={() => {
                window.location.href = '/'
              }}
              className="px-8 py-4 bg-warmCream-300 text-warmCream-800 rounded-xl text-h6 font-heading font-semibold hover:bg-warmCream-400 transition-all cursor-pointer"
              style={{
                backgroundColor: '#EBE0D3',
                color: '#4A3F37',
              }}
            >
              Return Home
            </button>
          </div>
        </main>
      </body>
    </html>
  )
}
