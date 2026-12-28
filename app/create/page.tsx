'use client'

import { Check, ChevronLeft } from 'lucide-react'
import { motion, AnimatePresence } from 'framer-motion'
import dynamic from 'next/dynamic'
import useWishBloomStore from '@/store/useWishBloomStore'
import Step1Info from './steps/Step1Info'
import { useMobile } from '@/hooks/use-mobile'
import { useAutoSave } from '@/hooks/useAutoSave'
import { useToast } from '@/hooks/use-toast'
import { Button } from '@/components/ui/button'
import Link from 'next/link'
import { useRef, useState, useSyncExternalStore } from 'react'

const stepLoadingFallback = () => (
  <div className="py-12 text-center text-body font-body text-warmCream-700" role="status">
    Loading step...
  </div>
)

const Step2Memories = dynamic(() => import('./steps/Step2Memories'), {
  loading: stepLoadingFallback,
})
const Step3Messages = dynamic(() => import('./steps/Step3Messages'), {
  loading: stepLoadingFallback,
})
const Step4Wishes = dynamic(() => import('./steps/Step4Wishes'), {
  loading: stepLoadingFallback,
})
const Step5Preview = dynamic(() => import('./steps/Step5Preview'), {
  loading: stepLoadingFallback,
})
const Step6Publish = dynamic(() => import('./steps/Step6Publish'), {
  loading: stepLoadingFallback,
})
import {
  ACCOUNT_SCOPE_HEADER,
  DRAFT_CREATION_ID_REGEX,
  abortRegisteredDraftRequests,
  clearAnonymousDraftTransfer,
  consumeAnonymousDraftTransfer,
  createDraftCreationId,
  getActiveStorageScope,
  getScopedDraftKey,
  getScopedStorageKey,
  getStorageScopeRevision,
  hasPendingUnsyncedWork,
  isHydratedScopeReady,
  isScopeTransitionInProgress,
  peekAnonymousDraftTransfer,
  registerActiveRequestAbort,
  sanitizeDraftForLocalStorage,
  stageAnonymousDraftTransfer,
  subscribeActiveStorageScope,
} from '@/lib/local-draft-storage'
import type { IMemory, IMessage } from '@/models/WishBloom'

interface StagedTransferDraftData {
  draftId?: string | null
  creationId?: string
  cloudRevision?: number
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

function computeDraftProgress(input: {
  recipientName?: string
  introMessage?: string
  memories?: unknown[]
  messages?: unknown[]
}): number {
  const completed = [
    input.recipientName ? 1 : 0,
    (input.introMessage?.length ?? 0) >= 10 ? 1 : 0,
    (input.memories?.length ?? 0) >= 3 ? 1 : 0,
    (input.messages?.length ?? 0) >= 1 ? 1 : 0,
  ].reduce((a, b) => a + b, 0)
  return Math.round((completed / 6) * 100)
}

export default function CreatePage() {
  const currentStep = useWishBloomStore((state) => state.currentStep)
  const draftGeneration = useWishBloomStore((state) => state.draftGeneration)
  const cryptoError = useWishBloomStore((state) => state.cryptoError)
  const clearCryptoError = useWishBloomStore((state) => state.clearCryptoError)
  const scopeRevision = useSyncExternalStore(
    subscribeActiveStorageScope,
    getStorageScopeRevision,
    () => 0
  )

  const isHydrated = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  )
  const [isMounted] = useState(true)
  const [transferDismissed, setTransferDismissed] = useState(false)
  const [importingTransfer, setImportingTransfer] = useState(false)
  const [transferError, setTransferError] = useState<string | null>(null)
  const [transferSuccess, setTransferSuccess] = useState<string | null>(null)
  const importingRef = useRef(false)
  const isMobileView = useMobile()
  const { toast } = useToast()

  // Auto-save hook
  const {
    isAutoSaving,
    lastSaved,
    storageScope,
    syncStatus,
    syncError,
    retrySync,
    saveAsNewDraft,
  } = useAutoSave()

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

  const handleImportAnonymousTransfer = async () => {
    if (
      importingRef.current ||
      !storageScope.startsWith('acct_') ||
      !isHydratedScopeReady(storageScope) ||
      isScopeTransitionInProgress()
    ) {
      return
    }

    const transfer = peekAnonymousDraftTransfer<StagedTransferDraftData>()
    if (!transfer?.data) {
      clearAnonPartitions()
      setTransferDismissed(true)
      return
    }

    importingRef.current = true
    setImportingTransfer(true)
    setTransferError(null)
    setTransferSuccess(null)

    const targetScope = storageScope
    abortRegisteredDraftRequests()
    const controller = new AbortController()
    const unregister = registerActiveRequestAbort(controller)

    try {
      // 1. Preserve any unsaved authenticated work before replacing active editor state
      const currentState = useWishBloomStore.getState()
      if (hasPendingUnsyncedWork(currentState)) {
        const existingPayload = sanitizeDraftForLocalStorage({
          recipientName: currentState.recipientName,
          age: currentState.age,
          creativeAgeDescription: currentState.creativeAgeDescription,
          introMessage: currentState.introMessage,
          presentationSalt: currentState.presentationSalt,
          createdBy: currentState.createdBy,
          memories: currentState.memories,
          messages: currentState.messages,
          celebrationWishPhrases: currentState.celebrationWishPhrases,
          currentStep: currentState.currentStep,
        })

        const preSaveSeq = currentState.syncEditSeq
        const preSaveRes = await fetch('/api/drafts', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            [ACCOUNT_SCOPE_HEADER]: targetScope,
          },
          body: JSON.stringify({
            draftId: currentState.draftId,
            creationId: currentState.creationId,
            expectedRevision: currentState.cloudRevision,
            step: currentState.currentStep,
            progress: computeDraftProgress(currentState),
            payload: existingPayload,
          }),
        })

        const preSaveData = (await preSaveRes.json().catch(() => null)) as {
          success?: boolean
          error?: string
          draft?: { id?: string; creationId?: string | null; revision?: number }
        } | null

        if (!preSaveRes.ok || !preSaveData?.success) {
          throw new Error(
            preSaveData?.error ||
              'Could not save your current draft before importing. Your guest draft and current edits are still preserved.'
          )
        }

        if (getActiveStorageScope() !== targetScope || controller.signal.aborted) {
          return
        }

        currentState.markCloudSynced({
          draftId: preSaveData.draft?.id ?? currentState.draftId,
          creationId: preSaveData.draft?.creationId || currentState.creationId,
          revision:
            typeof preSaveData.draft?.revision === 'number'
              ? preSaveData.draft.revision
              : currentState.cloudRevision + 1,
          syncedEditSeq: preSaveSeq,
        })
      }

      // 2. Allocate & persist a fresh logical creationId inside staged transfer before POST
      // so failed-response retries are idempotent and never collide with existing drafts.
      const importCreationId =
        typeof transfer.data.creationId === 'string' &&
        DRAFT_CREATION_ID_REGEX.test(transfer.data.creationId.trim()) &&
        transfer.data.creationId.trim() !== currentState.creationId
          ? transfer.data.creationId.trim()
          : createDraftCreationId()

      if (transfer.data.creationId !== importCreationId) {
        stageAnonymousDraftTransfer({
          ...transfer.data,
          draftId: null,
          cloudRevision: 0,
          creationId: importCreationId,
        })
      }

      const importStep =
        typeof transfer.data.currentStep === 'number' &&
        transfer.data.currentStep >= 1 &&
        transfer.data.currentStep <= 5
          ? transfer.data.currentStep
          : 1

      const importedCloudPayload = sanitizeDraftForLocalStorage({
        recipientName: transfer.data.recipientName || '',
        age: transfer.data.age ?? null,
        creativeAgeDescription: transfer.data.creativeAgeDescription || '',
        introMessage: transfer.data.introMessage || '',
        presentationSalt: transfer.data.presentationSalt,
        createdBy: transfer.data.createdBy,
        memories: Array.isArray(transfer.data.memories) ? transfer.data.memories : [],
        messages: Array.isArray(transfer.data.messages) ? transfer.data.messages : [],
        celebrationWishPhrases: transfer.data.celebrationWishPhrases,
        currentStep: importStep,
      })

      const importRes = await fetch('/api/drafts', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          [ACCOUNT_SCOPE_HEADER]: targetScope,
        },
        body: JSON.stringify({
          draftId: null,
          creationId: importCreationId,
          expectedRevision: 0,
          step: importStep,
          progress: computeDraftProgress(transfer.data),
          payload: importedCloudPayload,
        }),
      })

      const importData = (await importRes.json().catch(() => null)) as {
        success?: boolean
        error?: string
        draft?: { id?: string; creationId?: string | null; revision?: number }
      } | null

      if (!importRes.ok || !importData?.success || !importData.draft?.id) {
        throw new Error(
          importData?.error ||
            'Could not import guest draft. Your existing account drafts and guest draft are preserved — please retry.'
        )
      }

      if (getActiveStorageScope() !== targetScope || controller.signal.aborted) {
        return
      }

      const persistedId = importData.draft.id
      const persistedCreationId = importData.draft.creationId || importCreationId
      const persistedRevision =
        typeof importData.draft.revision === 'number' ? importData.draft.revision : 1

      // 3. Only after confirmed cloud persistence, consume guest transfer & hydrate store
      consumeAnonymousDraftTransfer()
      clearAnonPartitions()

      useWishBloomStore.getState().loadDraftSnapshot({
        draftId: persistedId,
        creationId: persistedCreationId,
        cloudRevision: persistedRevision,
        currentStep: importStep,
        recipientName: transfer.data.recipientName || '',
        age: transfer.data.age ?? null,
        creativeAgeDescription: transfer.data.creativeAgeDescription || '',
        introMessage: transfer.data.introMessage || '',
        presentationSalt: transfer.data.presentationSalt,
        createdBy: transfer.data.createdBy,
        memories: Array.isArray(transfer.data.memories) ? transfer.data.memories : [],
        messages: Array.isArray(transfer.data.messages) ? transfer.data.messages : [],
        celebrationWishPhrases: transfer.data.celebrationWishPhrases,
        markDirty: false,
      })

      const acctDraftKey = getScopedDraftKey(targetScope)
      if (acctDraftKey) {
        try {
          window.localStorage.setItem(
            acctDraftKey,
            JSON.stringify({
              timestamp: new Date().toISOString(),
              data: {
                ...importedCloudPayload,
                draftId: persistedId,
                creationId: persistedCreationId,
                cloudRevision: persistedRevision,
                localChangesPendingSync: false,
              },
            })
          )
        } catch {
          // ignore localStorage quota errors
        }
      }

      setTransferDismissed(true)
      setTransferSuccess(
        'Guest draft saved as a separate draft in your account. Existing drafts were preserved.'
      )
      toast({
        title: '✨ Guest Draft Imported',
        description: 'Saved as a new draft alongside any existing drafts in your account.',
      })
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'name' in error &&
        (error as { name?: string }).name === 'AbortError'
      ) {
        return
      }
      const message =
        error instanceof Error
          ? error.message
          : 'Could not import guest draft. Your guest draft and existing account drafts are safe.'
      setTransferError(message)
      toast({
        title: 'Import Paused',
        description: message,
      })
    } finally {
      unregister()
      importingRef.current = false
      setImportingTransfer(false)
    }
  }

  const handleDiscardAnonymousTransfer = () => {
    if (importingTransfer) return
    clearAnonymousDraftTransfer()
    clearAnonPartitions()
    setTransferError(null)
    setTransferDismissed(true)
  }

  const renderStatusBanners = (containerClassName: string) => (
    <>
      {cryptoError && (
        <div
          role="alert"
          data-testid="crypto-unavailable-banner"
          className={`${containerClassName} rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-body-sm text-amber-900 flex flex-wrap items-center justify-between gap-2`}
        >
          <span>{cryptoError}</span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={clearCryptoError}>
              Dismiss
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
                  window.location.reload()
                }
              }}
            >
              Reload Page
            </Button>
          </div>
        </div>
      )}
      {storageScope === 'ambiguous' && (
        <div
          data-testid="ambiguous-session-draft-banner"
          className={`${containerClassName} rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-body-sm text-amber-900`}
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
          className={`${containerClassName} rounded-xl border border-fadedGold/50 bg-fadedGold/10 px-4 py-3 text-body-sm text-sepiaInk space-y-2`}
        >
          <p>
            Import your staged guest draft
            {pendingTransfer.data.recipientName ? ` for "${pendingTransfer.data.recipientName}"` : ''} into
            your signed-in account? Existing account drafts will remain untouched.
          </p>
          {transferError && (
            <p role="alert" data-testid="anonymous-transfer-error" className="text-body-sm text-red-700 font-medium">
              {transferError}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={handleImportAnonymousTransfer}
              disabled={importingTransfer}
              data-testid="confirm-anonymous-transfer-btn"
              className="bg-fadedGold text-warmCream-900 hover:bg-fadedGold/90"
            >
              {importingTransfer ? 'Importing...' : transferError ? 'Retry Import' : 'Import Into My Account'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={handleDiscardAnonymousTransfer}
              disabled={importingTransfer}
              data-testid="discard-anonymous-transfer-btn"
            >
              Discard Guest Draft
            </Button>
          </div>
        </div>
      )}
      {transferSuccess && (
        <div
          role="status"
          data-testid="anonymous-transfer-success"
          className={`${containerClassName} rounded-xl border border-mossGreen/40 bg-mossGreen/10 px-4 py-3 text-body-sm text-sepiaInk flex items-center justify-between gap-3`}
        >
          <span>{transferSuccess}</span>
          <Link href="/dashboard" className="underline font-semibold text-burntSienna shrink-0">
            View Drafts
          </Link>
        </div>
      )}
      {(syncStatus === 'conflict' || syncStatus === 'error') && syncError && (
        <div
          role="alert"
          data-testid="draft-sync-error-banner"
          className={`${containerClassName} rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-body-sm text-amber-900 space-y-2`}
        >
          <p>{syncError}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={retrySync} data-testid="draft-retry-sync-btn">
              Retry Save
            </Button>
            {syncStatus === 'conflict' && (
              <Button size="sm" onClick={saveAsNewDraft} data-testid="draft-save-as-new-btn" className="bg-burntSienna text-warmCream-50 hover:bg-burntSienna/90">
                Save as Separate New Draft
              </Button>
            )}
          </div>
        </div>
      )}
    </>
  )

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

  if (!isHydrated || !isMounted || storageScope === 'loading') {
    return (
      <main id="main-content" tabIndex={-1} className="min-h-screen bg-gradient-to-b from-warmCream-100 to-rosePetal/10 py-16 pb-56 px-4 md:px-8 focus:outline-none">
        <div className="text-center mb-12">
          <h1 className="text-h1 md:text-display font-heading font-bold text-sepiaInk mb-4">
            Create a WishBloom
          </h1>
          <p className="text-body-lg font-body text-warmCream-700">
            Preserve memories, one bloom at a time
          </p>
        </div>
        <div className="max-w-3xl mx-auto">
          <h2 className="text-h2 font-heading font-bold text-sepiaInk mb-3">Recipient Information</h2>
          <p className="text-body-lg font-body text-warmCream-700 mb-8">
            Tell us who this keepsake book celebrates and write a heartfelt opening dedication.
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
            - pb-72: Adds bottom clearance above mobile nav & consent banner
        */}
        <main id="main-content" tabIndex={-1} className="flex-1 px-5 py-6 pb-72 focus:outline-none">
          {renderStatusBanners('mb-6')}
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
    <main id="main-content" tabIndex={-1} className="min-h-screen bg-gradient-to-b from-warmCream-100 to-rosePetal/10 py-16 pb-56 px-4 md:px-8 focus:outline-none">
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

      {renderStatusBanners('max-w-3xl mx-auto mb-8')}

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