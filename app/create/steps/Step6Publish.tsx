'use client'

import { useState, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { useSession } from 'next-auth/react'
import { motion } from 'framer-motion'
import { Loader2, Sparkles } from 'lucide-react'
import useWishBloomStore from '@/store/useWishBloomStore'
import FloralLoader from '@/components/FloralLoader'
import {
  ACCOUNT_SCOPE_HEADER,
  isHydratedScopeReady,
  isScopeTransitionInProgress,
  registerActiveRequestAbort,
  resolveSessionStorageScope,
  type SessionScopeInput,
} from '@/lib/local-draft-storage'

export default function Step6Publish() {
  const router = useRouter()
  const store = useWishBloomStore()
  const { data: session, status } = useSession()
  const sessionData = session as SessionScopeInput | null | undefined
  const effectiveStatus = status ?? (sessionData?.user ? 'authenticated' : 'unauthenticated')
  const storageScope = resolveSessionStorageScope(sessionData, effectiveStatus)
  const publishAbortRef = useRef<AbortController | null>(null)
  const activeScopeRef = useRef(storageScope)

  useEffect(() => {
    activeScopeRef.current = storageScope
  }, [storageScope])

  useEffect(() => {
    return () => {
      if (publishAbortRef.current) {
        publishAbortRef.current.abort()
        publishAbortRef.current = null
      }
    }
  }, [])

  const [publishing, setPublishing] = useState(false)
  const [publishError, setPublishError] = useState<{ message: string; details?: { field: string; message: string }[] } | null>(null)
  const [publishedUrl, setPublishedUrl] = useState<string | null>(null)
  const [emailCapabilityToken, setEmailCapabilityToken] = useState<string | null>(null)

  const [emailForm, setEmailForm] = useState({
    recipientEmail: '',
    customMessage: '',
  })
  const [sendingEmail, setSendingEmail] = useState(false)
  const [emailSent, setEmailSent] = useState(false)

  const handlePublish = async () => {
    if (
      storageScope === 'loading' ||
      storageScope === 'ambiguous' ||
      !isHydratedScopeReady(storageScope) ||
      isScopeTransitionInProgress()
    ) {
      setPublishError({
        message:
          'Your account session changed or still needs verification. Please reload or sign in again before publishing.',
      })
      return
    }

    if (publishAbortRef.current) {
      publishAbortRef.current.abort()
    }
    const controller = new AbortController()
    publishAbortRef.current = controller
    const unregister = registerActiveRequestAbort(controller)
    const scheduledScope = storageScope

    setPublishing(true)
    setPublishError(null)

    try {
      if (!store.creationId || store.creationId.trim().length < 6) {
        setPublishError({
          message:
            'Your publication identifier is missing. Your draft remains saved — please refresh the page and try again.',
        })
        return
      }

      const anonymousCapability =
        scheduledScope === 'anonymous'
          ? store.ensureAnonymousPublishCapability()
          : undefined

      const response = await fetch('/api/wishblooms', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          [ACCOUNT_SCOPE_HEADER]: scheduledScope,
        },
        body: JSON.stringify({
          creationId: store.creationId,
          ...(anonymousCapability ? { creationCapability: anonymousCapability } : {}),
          recipientName: store.recipientName,
          age: store.age ?? undefined, // null → undefined: Zod .optional() accepts undefined, not null
          creativeAgeDescription: store.creativeAgeDescription,
          introMessage: store.introMessage,
          createdBy: store.createdBy,
          memories: store.memories,
          messages: store.messages,
          celebrationWishPhrases: store.celebrationWishPhrases,
        }),
      })

      if (controller.signal.aborted || activeScopeRef.current !== scheduledScope) {
        return
      }

      let data: (Record<string, unknown> & { success?: boolean; wishbloom?: { uniqueUrl?: string; emailCapabilityToken?: string }; error?: string; message?: string; details?: unknown }) | null = null
      try {
        data = await response.json()
      } catch {
        // In case response is not JSON
      }

      if (response.ok && data?.success && data.wishbloom?.uniqueUrl) {
        const fullUrl = `${window.location.origin}/${data.wishbloom.uniqueUrl}`
        // Clear the session flag now that publish is done.
        // If the user navigates back to /create later, Step6 will show the
        // "go back to preview" screen instead of silently republishing.
        store.markCloudSynced()
        store.setSessionPublishInitiated(false)
        setEmailCapabilityToken(data.wishbloom.emailCapabilityToken ?? null)
        setPublishedUrl(fullUrl)
      } else {
        const errorMsg = data?.error || data?.message || `Failed to publish (Status: ${response.status})`
        // Capture field-level details if the API returned them (moderation or validation failures)
        const details = data?.details
          ? Array.isArray(data.details)
            ? data.details  // moderation returns [{ field, message }]
            : Object.entries(data.details as Record<string, unknown>).flatMap(([field, msgs]) =>
                (Array.isArray(msgs) ? msgs : [msgs]).map((msg: unknown) => ({ field, message: String(msg) }))
              )  // Zod flatten returns { field: string[] }
          : undefined
        setPublishError({ message: errorMsg, details })
      }
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'name' in error &&
        (error as { name?: string }).name === 'AbortError'
      ) {
        return
      }
      setPublishError({ message: error instanceof Error ? error.message : 'Failed to publish. Please try again.' })
      console.error('Publish error:', error)
    } finally {
      unregister()
      if (publishAbortRef.current === controller) {
        publishAbortRef.current = null
      }
      setPublishing(false)
    }
  }

  const handleSendEmail = async () => {
    if (!emailForm.recipientEmail) {
      alert('Please enter recipient email')
      return
    }

    setSendingEmail(true)

    try {
      const response = await fetch('/api/email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(storageScope === 'anonymous' || storageScope.startsWith('acct_')
            ? { [ACCOUNT_SCOPE_HEADER]: storageScope }
            : {}),
        },
        body: JSON.stringify({
          recipientEmail: emailForm.recipientEmail,
          recipientName: store.recipientName,
          wishbloomUrl: publishedUrl,
          senderName: store.createdBy.name,
          customMessage: emailForm.customMessage,
          ...(emailCapabilityToken ? { shareToken: emailCapabilityToken } : {}),
        }),
      })

      const data = await response.json()

      if (data.success) {
        setEmailSent(true)
      } else {
        alert('Failed to send email: ' + (data.error || 'Unknown error'))
      }
    } catch (error) {
      alert('Failed to send email. Please try again.')
      console.error('Email error:', error)
    } finally {
      setSendingEmail(false)
    }
  }

  // Auto-publish on mount — but ONLY if the user explicitly clicked "Publish WishBloom"
  // in Step5 during this session. Without this guard, navigating back to /create with
  // currentStep=6 persisted in localStorage would silently create a duplicate WishBloom.
  useEffect(() => {
    if (!publishing && !publishedUrl && !publishError && store.sessionPublishInitiated) {
      handlePublish()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Guard: Step6 was reached without going through Step5's Publish button
  // (e.g. user returned to /create via URL with currentStep=6 in localStorage,
  // or refreshed the page mid-flow). Show a safe recovery screen instead of
  // publishing with stale data.
  if (!store.sessionPublishInitiated && !publishing && !publishedUrl && !publishError) {
    return (
      <div className="max-w-3xl mx-auto text-center py-20">
        <h2 className="text-h2 font-heading font-bold text-sepiaInk mb-4">
          Ready to publish? 🌸
        </h2>
        <p className="text-body font-body text-warmCream-700 mb-8">
          Go back to the preview to review your WishBloom and click &ldquo;Publish WishBloom&rdquo; when you&apos;re ready.
        </p>
        <button
          onClick={() => store.previousStep()}
          type="button"
          className="px-8 py-4 bg-burntSienna text-warmCream-50 rounded-xl text-h6 font-heading font-semibold hover:shadow-colored-gold transition-all"
        >
          ← Back to Preview
        </button>
      </div>
    )
  }

  // Loading State - Using FloralLoader (Part 7)
  if (publishing) {
    return (
      <div className="max-w-3xl mx-auto text-center py-20">
        <FloralLoader size={140} message="Creating Your WishBloom..." />
        <motion.p
          className="text-body font-body text-warmCream-700 mt-4"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.5 }}
        >
          Pressing the flowers, preserving the memories ✨
        </motion.p>
      </div>
    )
  }

  // Error State
  if (publishError) {
    return (
      <div className="max-w-3xl mx-auto text-center py-20">
        <h2 className="text-h2 font-heading font-bold text-fadedRose mb-4">
          Oops! Something went wrong
        </h2>
        <p className="text-body font-body text-warmCream-700 mb-4">
          {publishError.message}
        </p>

        {/* Field-level details — shown when API returns moderation or validation specifics */}
        {publishError.details && publishError.details.length > 0 && (
          <div className="text-left bg-warmCream-50 border border-fadedRose/30 rounded-xl p-6 mb-6 mx-auto max-w-lg">
            <p className="text-body-sm font-body font-semibold text-sepiaInk mb-3">
              Please review these fields:
            </p>
            <ul className="space-y-1">
              {publishError.details.map((detail, i) => (
                <li key={i} className="text-body-sm font-body text-warmCream-700">
                  <span className="font-semibold text-fadedRose">{detail.field}:</span>{' '}
                  {detail.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        <p className="text-body-sm font-body text-warmCream-700 mb-8">
          Your work is saved as a draft — go back to any step to review your content, then return here to publish.
        </p>
        <button
          onClick={handlePublish}
          className="px-8 py-4 bg-burntSienna text-warmCream-50 rounded-xl text-h6 font-heading font-semibold hover:shadow-colored-gold transition-all scroll-mb-56 md:scroll-mb-40 scroll-mt-24"
        >
          Try Again
        </button>
      </div>
    )
  }

  // Success State
  if (publishedUrl) {
    return (
      <div className="max-w-4xl mx-auto">
        <div className="text-center mb-12">
          <h2 className="text-h1 font-heading font-bold text-sepiaInk mb-4">
            ✨ WishBloom Created! ✨
          </h2>
          <p className="text-body-lg font-body text-warmCream-700">
            Your beautiful memory collection is ready to share
          </p>
        </div>

        {/* Sign Up Prompt for Anonymous Users */}
        {!session && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            className="bg-gradient-to-r from-burntSienna to-deepPlum text-white rounded-2xl p-8 mb-8 shadow-dramatic"
          >
            <div className="flex items-start gap-4">
              <Sparkles size={32} className="flex-shrink-0 mt-1" />
              <div className="flex-1">
                <h3 className="text-h5 font-heading font-bold mb-3">
                  🎉 Want to save this WishBloom?
                </h3>
                <p className="text-body font-body mb-6 text-warmCream-50">
                  Create a free account to save this WishBloom to your dashboard and access all your creations anytime!
                </p>
                <div className="flex flex-wrap gap-3">
                  <button
                    onClick={() => router.push('/auth/signup')}
                    className="px-6 py-3 bg-white text-burntSienna rounded-lg font-heading font-bold hover:shadow-lg transition-all"
                  >
                    Create Free Account
                  </button>
                  <button
                    onClick={() => router.push('/api/auth/signin?callbackUrl=/dashboard')}
                    className="px-6 py-3 bg-transparent border-2 border-white text-white rounded-lg font-heading font-semibold hover:bg-white/10 transition-all"
                  >
                    Sign In
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        )}

        {/* Published URL */}
        <div className="bg-warmCream-50 rounded-2xl p-8 border-4 border-fadedGold/60 shadow-dramatic mb-8">
          <label htmlFor="published-wishbloom-url" className="text-body-sm font-body font-semibold text-sepiaInk mb-3 block">
            Your Unique WishBloom URL
          </label>
          <div className="flex gap-3">
            <input
              id="published-wishbloom-url"
              type="text"
              value={publishedUrl}
              readOnly
              data-testid="published-wishbloom-url"
              className="flex-1 bg-white border-2 border-warmCream-300 rounded-lg px-4 py-3 text-body font-mono outline-none"
            />
            <button
              onClick={() => {
                navigator.clipboard.writeText(publishedUrl)
                alert('Link copied to clipboard!')
              }}
              className="px-6 py-3 bg-mossGreen text-warmCream-50 rounded-lg font-body font-semibold hover:shadow-colored-green transition-all"
            >
              Copy Link
            </button>
          </div>
        </div>

        {/* Email notification */}
        <div className="bg-warmCream-50 rounded-2xl p-8 border-2 border-warmCream-300 mb-8">
          <h3 className="text-h5 font-heading font-bold text-sepiaInk mb-4">
            Send to Recipient
          </h3>
          {!emailSent ? (
            <div className="space-y-4">
              <div>
                <label htmlFor="recipient-email-input" className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
                  Recipient Email
                </label>
                <input
                  id="recipient-email-input"
                  type="email"
                  value={emailForm.recipientEmail}
                  onChange={(e) =>
                    setEmailForm({ ...emailForm, recipientEmail: e.target.value })
                  }
                  className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none"
                  placeholder="emma@example.com"
                />
              </div>
              <div>
                <label htmlFor="recipient-email-message" className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
                  Personal Message (optional)
                </label>
                <textarea
                  id="recipient-email-message"
                  value={emailForm.customMessage}
                  onChange={(e) =>
                    setEmailForm({ ...emailForm, customMessage: e.target.value })
                  }
                  maxLength={300}
                  rows={3}
                  className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none resize-none"
                  placeholder="Add a personal note..."
                />
              </div>
              <button
                onClick={handleSendEmail}
                disabled={sendingEmail}
                className="px-6 py-3 bg-burntSienna text-warmCream-50 rounded-lg font-body font-semibold hover:shadow-colored-gold transition-all disabled:opacity-50 flex items-center gap-2"
              >
                {sendingEmail ? <Loader2 size={20} className="animate-spin" /> : null}
                {sendingEmail ? 'Sending...' : 'Send Email'}
              </button>
            </div>
          ) : (
            <div className="text-center py-8">
              <div className="text-6xl mb-4">✔️</div>
              <p className="text-body-lg font-body text-mossGreen font-semibold">
                Email sent successfully!
              </p>
            </div>
          )}
        </div>

        {/* Share & View buttons */}
        <div className="flex gap-4 justify-center">
          <button
            onClick={() => window.open(publishedUrl, '_blank')}
            className="px-8 py-4 bg-burntSienna text-warmCream-50 rounded-xl text-h6 font-heading font-bold shadow-dramatic hover:bg-burntSienna/90 hover:shadow-colored-gold transition-all scroll-mb-56 md:scroll-mb-40 scroll-mt-24"
          >
            View WishBloom ✨
          </button>
          <button
            onClick={() => {
              store.resetStore()
              router.push('/')
            }}
            className="px-8 py-4 bg-warmCream-300 text-warmCream-800 rounded-xl text-h6 font-heading font-semibold hover:bg-warmCream-400 transition-all"
          >
            Create Another
          </button>
        </div>
      </div>
    )
  }

  return null
}