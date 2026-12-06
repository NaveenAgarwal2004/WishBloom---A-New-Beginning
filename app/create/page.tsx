'use client'

import { motion, AnimatePresence } from 'framer-motion'
import { Check, ChevronLeft } from 'lucide-react'
import dynamic from 'next/dynamic'
import useWishBloomStore from '@/store/useWishBloomStore'
import Step1Info from './steps/Step1Info'
import { useMobile } from '@/hooks/use-mobile'
import { useAutoSave } from '@/hooks/useAutoSave'
import { Button } from '@/components/ui/button'
import Link from 'next/link'
import { useState, useSyncExternalStore } from 'react'

const Step2Memories = dynamic(() => import('./steps/Step2Memories'))
const Step3Messages = dynamic(() => import('./steps/Step3Messages'))
const Step4Wishes = dynamic(() => import('./steps/Step4Wishes'))
const Step5Preview = dynamic(() => import('./steps/Step5Preview'))
const Step6Publish = dynamic(() => import('./steps/Step6Publish'))
import {
  clearAnonymousDraftTransfer,
  consumeAnonymousDraftTransfer,
  getScopedDraftKey,
  getScopedStorageKey,
  getStorageScopeRevision,
  isHydratedScopeReady,
  peekAnonymousDraftTransfer,
  subscribeActiveStorageScope,
} from '@/lib/local-draft-storage'
import type { IMemory, IMessage } from '@/models/WishBloom'

interface StagedTransferDraftData {
  currentStep?: number
  recipientName?: string
  age?: number | null
  creativeAgeDescription?: string
  introMessage?: string
  presentationSalt?: string
  createdBy?: { id?: string; name?: string; contributionCount?: number }
  memories?: IMemory[]
  messages?: IMessage[]
  celebrationWishPhrases?: string[]
}

export default function CreatePage() {
  const currentStep = useWishBloomStore((state) => state.currentStep)
  const draftGeneration = useWishBloomStore((state) => state.draftGeneration)
  const scopeRevision = useSyncExternalStore(
    subscribeActiveStorageScope,
    getStorageScopeRevision,
    () => 0
  )

  // Use initial state instead of useEffect to avoid cascading renders
  const [isMounted] = useState(true)
  const [transferDismissed, setTransferDismissed] = useState(false)
  const isMobileView = useMobile()

  // Auto-save hook
  const { isAutoSaving, lastSaved, storageScope } = useAutoSave()

  const pendingTransfer =
    storageScope.startsWith('acct_') && isHydratedScopeReady(storageScope) && !transferDismissed
      ? peekAnonymousDraftTransfer<StagedTransferDraftData>()
      : null

  const clearAnonPartitions = () => {
    if (typeof window === 'undefined') return
    try {
      const anonDraft = getScopedDraftKey('anonymous')
      const anonStorage = getScopedStorageKey('anonymous')
      if (anonDraft) window.localStorage.removeItem(anonDraft)
      if (anonStorage) window.localStorage.removeItem(anonStorage)
    } catch {
      // ignore storage errors
    }
  }

  const handleImportAnonymousTransfer = () => {
    if (!storageScope.startsWith('acct_') || !isHydratedScopeReady(storageScope)) return
    const transfer = consumeAnonymousDraftTransfer<StagedTransferDraftData>()
    clearAnonPartitions()
    setTransferDismissed(true)
    if (!transfer?.data) return

    const store = useWishBloomStore.getState()
    store.resetStore()
    if (transfer.data.presentationSalt) {
      store.setPresentationSalt(transfer.data.presentationSalt)
    }
    if (transfer.data.recipientName) store.setRecipientName(transfer.data.recipientName)
    if (transfer.data.age !== undefined) store.setAge(transfer.data.age)
    if (transfer.data.creativeAgeDescription) {
      store.setCreativeAgeDescription(transfer.data.creativeAgeDescription)
    }
    if (transfer.data.introMessage) store.setIntroMessage(transfer.data.introMessage)
    if (transfer.data.createdBy) {
      store.setCreatedBy({
        id: transfer.data.createdBy.id || undefined,
        name: transfer.data.createdBy.name || '',
        contributionCount: transfer.data.createdBy.contributionCount || 1,
      })
    }
    if (Array.isArray(transfer.data.memories)) {
      transfer.data.memories.forEach((m) => store.addMemory(m))
    }
    if (Array.isArray(transfer.data.messages)) {
      transfer.data.messages.forEach((m) => store.addMessage(m))
    }
    if (Array.isArray(transfer.data.celebrationWishPhrases)) {
      store.setCelebrationWishPhrases(transfer.data.celebrationWishPhrases)
    }
    if (typeof transfer.data.currentStep === 'number' && transfer.data.currentStep <= 5) {
      store.setCurrentStep(transfer.data.currentStep)
    }
    store.bumpDraftGeneration()
  }

  const handleDiscardAnonymousTransfer = () => {
    clearAnonymousDraftTransfer()
    clearAnonPartitions()
    setTransferDismissed(true)
  }

  const steps = [
    { step: 1, label: 'Info', component: Step1Info },
    { step: 2, label: 'Memories', component: Step2Memories },
    { step: 3, label: 'Messages', component: Step3Messages },
    { step: 4, label: 'Wishes', component: Step4Wishes },
    { step: 5, label: 'Preview', component: Step5Preview },
    { step: 6, label: 'Publish', component: Step6Publish },
  ]

  const CurrentStepComponent = steps.find((s) => s.step === currentStep)?.component || Step1Info
  const stepInstanceKey = `${currentStep}:${storageScope}:${scopeRevision}:${draftGeneration}`

  if (!isMounted || storageScope === 'loading') {
    return (
      <main id="main-content" tabIndex={-1} className="min-h-screen bg-warmCream-50 py-16 px-4 md:px-8 focus:outline-none">
        <div className="text-center mb-12">
          <h1 className="text-h1 md:text-display font-heading font-bold text-sepiaInk mb-4">
            Create a WishBloom
          </h1>
          <p className="text-body-lg font-body text-warmCream-700">
            Preserve memories, one bloom at a time
          </p>
        </div>
      </main>
    )
  }

  // 📱 MOBILE LAYOUT: Standard Flow (Sticky Header)
  // This relies on native body scrolling, which handles the keyboard perfectly.
  if (isMobileView) {
    return (
      <div className="min-h-dvh bg-warmCream-50 flex flex-col">
        {/* 1. Sticky Header */}
        <header className="sticky top-0 z-50 bg-white/90 backdrop-blur-md border-b border-warmCream-200 px-4 py-3 pt-safe">
          <div className="flex items-center justify-between">
            <Link
              href="/"
              aria-label="Back to home"
              className="inline-flex h-10 w-10 items-center justify-center rounded-md -ml-2 text-sepiaInk hover:bg-warmCream-200/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burntSienna"
            >
              <ChevronLeft className="h-6 w-6" aria-hidden="true" />
            </Link>
            <div className="flex flex-col items-center">
              <h1 className="font-heading font-bold text-lg text-sepiaInk leading-none">
                Create
              </h1>
              <div className="flex items-center gap-2 mt-1">
                <span className="text-[10px] text-warmCream-700 uppercase tracking-widest">
                  Step {currentStep} of 6
                </span>
                {/*  Auto-save indicator */}
                {!isAutoSaving && lastSaved && (
                  <span className="text-[9px] text-mossGreen font-mono">
                    • Saved
                  </span>
                )}
                {isAutoSaving && (
                  <span className="text-[9px] text-burntSienna font-mono animate-pulse">
                    • Saving...
                  </span>
                )}
              </div>
            </div>
            <div className="w-10" /> {/* Balance spacer */}
          </div>

          {/* Progress Bar (Integrated into Header) */}
          <div className="absolute bottom-0 left-0 h-1 w-full bg-warmCream-200">
            <motion.div
              className="h-full bg-burntSienna"
              initial={{ width: 0 }}
              animate={{ width: `${(currentStep / 6) * 100}%` }}
              transition={{ duration: 0.3 }}
            />
          </div>
        </header>

        {/* 2. Content Area
            - flex-1: Pushes footer down if content is short
            - pb-60: Adds bottom clearance above mobile nav & consent banner
        */}
        <main id="main-content" tabIndex={-1} className="flex-1 px-5 py-6 pb-60 focus:outline-none">
          {storageScope === 'ambiguous' && (
            <div
              data-testid="ambiguous-session-draft-banner"
              className="mb-6 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-body-sm text-amber-900"
            >
              Your sign-in session needs verification before drafts can be restored or saved. Please{' '}
              <Link href="/auth/signin?error=SessionRenewalRequired&callbackUrl=/create" className="underline font-semibold">
                sign in again
              </Link>
              .
            </div>
          )}
          {pendingTransfer && (
            <div
              data-testid="anonymous-transfer-prompt"
              className="mb-6 rounded-xl border border-fadedGold/50 bg-fadedGold/10 px-4 py-3 text-body-sm text-sepiaInk space-y-2"
            >
              <p>
                Import your staged guest draft
                {pendingTransfer.data.recipientName ? ` for "${pendingTransfer.data.recipientName}"` : ''} into
                your signed-in account?
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  onClick={handleImportAnonymousTransfer}
                  data-testid="confirm-anonymous-transfer-btn"
                  className="bg-fadedGold text-warmCream-900 hover:bg-fadedGold/90"
                >
                  Import Into My Account
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={handleDiscardAnonymousTransfer}
                  data-testid="discard-anonymous-transfer-btn"
                >
                  Discard Guest Draft
                </Button>
              </div>
            </div>
          )}
          <AnimatePresence mode="wait">
            <motion.div
              key={currentStep}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              transition={{ duration: 0.2 }}
            >
              <CurrentStepComponent key={stepInstanceKey} />
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
    )
  }

  // 💻 DESKTOP LAYOUT
  return (
    <main id="main-content" tabIndex={-1} className="min-h-screen bg-gradient-to-b from-warmCream-100 to-rosePetal/10 py-16 pb-40 px-4 md:px-8 focus:outline-none">
      <div className="text-center mb-12">
        <h1 className="text-h1 md:text-display font-heading font-bold text-sepiaInk mb-4">
          Create a WishBloom
        </h1>
        <p className="text-body-lg font-body text-warmCream-700">
          Preserve memories, one bloom at a time
        </p>
        {/* Desktop auto-save indicator */}
        <div className="mt-4 min-h-[20px]">
          {!isAutoSaving && lastSaved && (
            <p className="text-caption font-mono text-mossGreen">
              ✓ Saved
            </p>
          )}
          {isAutoSaving && (
            <p className="text-caption font-mono text-burntSienna animate-pulse">
              Saving...
            </p>
          )}
        </div>
      </div>

      {/* Steps Progress Bar */}
      {currentStep < 6 && (
        <div className="max-w-4xl mx-auto mb-16">
          <div className="flex items-center justify-between">
            {steps.slice(0, 5).map((item, index) => (
              <div key={item.step} className="flex items-center flex-1">
                <div className="flex flex-col items-center">
                  <div
                    className={`w-12 h-12 md:w-16 md:h-16 rounded-full flex items-center justify-center font-heading font-bold text-h6 transition-all ${currentStep === item.step
                        ? 'bg-fadedGold text-warmCream-900 scale-110'
                        : currentStep > item.step
                          ? 'bg-mossGreen text-white'
                          : 'bg-warmCream-300 text-warmCream-800'
                      }`}
                  >
                    {currentStep > item.step ? <Check size={24} /> : item.step}
                  </div>
                  <span className="text-caption md:text-body-sm font-body mt-2 text-center">
                    {item.label}
                  </span>
                </div>
                {index < 4 && (
                  <div
                    className={`flex-1 h-1 mx-2 transition-all ${currentStep > item.step ? 'bg-mossGreen' : 'bg-warmCream-300'
                      }`}
                  />
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {storageScope === 'ambiguous' && (
        <div
          data-testid="ambiguous-session-draft-banner"
          className="max-w-3xl mx-auto mb-8 rounded-xl border border-amber-300 bg-amber-50 px-5 py-4 text-body-sm text-amber-900"
        >
          Your sign-in session needs verification before drafts can be restored or saved. Please{' '}
          <Link href="/auth/signin?error=SessionRenewalRequired&callbackUrl=/create" className="underline font-semibold">
            sign in again
          </Link>
          .
        </div>
      )}
      {pendingTransfer && (
        <div
          data-testid="anonymous-transfer-prompt"
          className="max-w-3xl mx-auto mb-8 rounded-xl border border-fadedGold/50 bg-fadedGold/10 px-5 py-4 text-body-sm text-sepiaInk flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
        >
          <p>
            Import your staged guest draft
            {pendingTransfer.data.recipientName ? ` for "${pendingTransfer.data.recipientName}"` : ''} into
            your signed-in account?
          </p>
          <div className="flex flex-wrap gap-2 shrink-0">
            <Button
              size="sm"
              onClick={handleImportAnonymousTransfer}
              data-testid="confirm-anonymous-transfer-btn"
              className="bg-fadedGold text-warmCream-900 hover:bg-fadedGold/90"
            >
              Import Into My Account
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={handleDiscardAnonymousTransfer}
              data-testid="discard-anonymous-transfer-btn"
            >
              Discard Guest Draft
            </Button>
          </div>
        </div>
      )}

      <AnimatePresence mode="wait">
        <motion.div
          key={currentStep}
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -20 }}
          transition={{ duration: 0.3 }}
        >
          <CurrentStepComponent key={stepInstanceKey} />
        </motion.div>
      </AnimatePresence>
    </main>
  )
}