'use client'

import { useEffect, useState } from 'react'
import { useSession } from 'next-auth/react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import useWishBloomStore from '@/store/useWishBloomStore'
import {
  ACCOUNT_SCOPE_HEADER,
  type SessionScopeInput,
  abortRegisteredDraftRequests,
  createDraftCreationId,
  hasPendingUnsyncedWork,
  isHydratedScopeReady,
  isScopeTransitionInProgress,
  registerActiveRequestAbort,
  resolveSessionStorageScope,
  sanitizeDraftForLocalStorage,
  stageAnonymousDraftTransfer,
} from '@/lib/local-draft-storage'

interface SignOutPromptRequest {
  onConfirmLogout: () => Promise<void>
}

interface AnonSignInPromptRequest {
  onProceed: () => void
}

let signOutDialogListener: ((req: SignOutPromptRequest) => void) | null = null
let anonSignInDialogListener: ((req: AnonSignInPromptRequest) => void) | null = null

/**
 * Trigger protected sign-out flow:
 * If unsynced draft changes exist and the confirmation dialog is mounted,
 * prompt the user to save to cloud or explicitly discard before purging local storage.
 * Returns true if the dialog captured the flow, false if caller should sign out immediately.
 */
export function requestProtectedSignOut(onConfirmLogout: () => Promise<void>): boolean {
  const state = useWishBloomStore.getState()
  if (!hasPendingUnsyncedWork(state) || !signOutDialogListener) {
    return false
  }
  signOutDialogListener({ onConfirmLogout })
  return true
}

/**
 * Guard an anonymous-to-authenticated sign-in / sign-up trigger when in-progress
 * anonymous draft work exists in memory, ensuring any transfer is explicit and intentional.
 */
export function requestIntentionalAnonymousSignIn(onProceed: () => void): boolean {
  const state = useWishBloomStore.getState()
  const hasContent = Boolean(
    state.recipientName?.trim() ||
      state.introMessage?.trim() ||
      state.memories.length > 0 ||
      state.messages.length > 0
  )
  if (!hasContent || !anonSignInDialogListener) {
    return false
  }
  anonSignInDialogListener({ onProceed })
  return true
}

export default function DraftTransitionModals() {
  const { data: session, status } = useSession()
  const sessionData = session as SessionScopeInput | null | undefined
  const effectiveStatus = status ?? (sessionData?.user ? 'authenticated' : 'unauthenticated')
  const storageScope = resolveSessionStorageScope(sessionData, effectiveStatus)

  const [signOutReq, setSignOutReq] = useState<SignOutPromptRequest | null>(null)
  const [savingBeforeLogout, setSavingBeforeLogout] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const [anonReq, setAnonReq] = useState<AnonSignInPromptRequest | null>(null)
  const [anonTransferError, setAnonTransferError] = useState<string | null>(null)

  useEffect(() => {
    signOutDialogListener = (req) => {
      setSaveError(null)
      setSavingBeforeLogout(false)
      setSignOutReq(req)
    }
    anonSignInDialogListener = (req) => {
      setAnonTransferError(null)
      setAnonReq(req)
    }
    return () => {
      signOutDialogListener = null
      anonSignInDialogListener = null
    }
  }, [])

  const handleSaveAndSignOut = async () => {
    if (!signOutReq) return
    if (
      !storageScope.startsWith('acct_') ||
      !isHydratedScopeReady(storageScope) ||
      isScopeTransitionInProgress()
    ) {
      setSaveError('Your session state is updating. Please wait a moment or choose Discard.')
      return
    }

    setSavingBeforeLogout(true)
    setSaveError(null)
    abortRegisteredDraftRequests()
    const controller = new AbortController()
    const unregister = registerActiveRequestAbort(controller)

    try {
      const store = useWishBloomStore.getState()
      const scheduledDraftId = store.draftId
      const scheduledCreationId = store.creationId
      const scheduledRevision = store.cloudRevision
      const scheduledEditSeq = store.syncEditSeq

      const payload = sanitizeDraftForLocalStorage({
        recipientName: store.recipientName,
        age: store.age,
        creativeAgeDescription: store.creativeAgeDescription,
        introMessage: store.introMessage,
        presentationSalt: store.presentationSalt,
        createdBy: store.createdBy,
        memories: store.memories,
        messages: store.messages,
        celebrationWishPhrases: store.celebrationWishPhrases,
        currentStep: store.currentStep,
      })

      const completedItems = [
        store.recipientName ? 1 : 0,
        store.introMessage?.length >= 10 ? 1 : 0,
        store.memories.length >= 3 ? 1 : 0,
        store.messages.length >= 1 ? 1 : 0,
      ].reduce((a, b) => a + b, 0)
      const progress = Math.round((completedItems / 6) * 100)

      const response = await fetch('/api/drafts', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          [ACCOUNT_SCOPE_HEADER]: storageScope,
        },
        body: JSON.stringify({
          draftId: scheduledDraftId,
          creationId: scheduledCreationId,
          expectedRevision: scheduledRevision,
          step: store.currentStep,
          progress,
          payload,
        }),
      })

      const resData = (await response.json().catch(() => null)) as {
        success?: boolean
        error?: string
        draft?: { id?: string; creationId?: string | null; revision?: number }
      } | null

      if (!response.ok || !resData?.success) {
        setSaveError(resData?.error || 'Could not save draft to your account before signing out.')
        setSavingBeforeLogout(false)
        return
      }

      store.markCloudSynced({
        draftId: resData.draft?.id ?? scheduledDraftId,
        creationId: resData.draft?.creationId || scheduledCreationId,
        revision:
          typeof resData.draft?.revision === 'number'
            ? resData.draft.revision
            : scheduledRevision + 1,
        syncedEditSeq: scheduledEditSeq,
      })

      if (useWishBloomStore.getState().isDirtyForCloudSync) {
        setSaveError('Newer edits were made while saving. Please review and try signing out again.')
        setSavingBeforeLogout(false)
        return
      }

      const pending = signOutReq
      setSignOutReq(null)
      await pending.onConfirmLogout()
    } catch (error) {
      setSaveError(
        error instanceof Error ? error.message : 'Network error while saving draft to your account.'
      )
      setSavingBeforeLogout(false)
    } finally {
      unregister()
    }
  }

  const handleDiscardAndSignOut = async () => {
    if (!signOutReq) return
    const pending = signOutReq
    setSignOutReq(null)
    await pending.onConfirmLogout()
  }

  const handleBringDraftAndSignIn = () => {
    if (!anonReq) return
    const state = useWishBloomStore.getState()
    let freshCreationId: string
    try {
      freshCreationId = createDraftCreationId()
    } catch (error) {
      setAnonTransferError(
        error instanceof Error && error.message
          ? error.message
          : 'Secure random generation is unavailable in this browser. Your draft was kept; please reload or use an updated browser.'
      )
      return
    }
    setAnonTransferError(null)
    stageAnonymousDraftTransfer({
      draftId: null,
      creationId: freshCreationId,
      cloudRevision: 0,
      currentStep: state.currentStep,
      recipientName: state.recipientName,
      age: state.age,
      creativeAgeDescription: state.creativeAgeDescription,
      introMessage: state.introMessage,
      presentationSalt: state.presentationSalt,
      createdBy: state.createdBy,
      memories: state.memories,
      messages: state.messages,
      celebrationWishPhrases: state.celebrationWishPhrases,
    })
    const pending = anonReq
    setAnonReq(null)
    pending.onProceed()
  }

  const handleSignInCleanly = () => {
    if (!anonReq) return
    const pending = anonReq
    setAnonReq(null)
    pending.onProceed()
  }

  return (
    <>
      <Dialog open={Boolean(signOutReq)} onOpenChange={(open) => !open && setSignOutReq(null)}>
        <DialogContent className="bg-warmCream-50 border-warmCream-300 text-sepiaInk">
          <DialogHeader>
            <DialogTitle className="font-heading text-h5">
              Save unsynced WishBloom draft before signing out?
            </DialogTitle>
            <DialogDescription className="font-body text-warmCream-700">
              Signing out removes all browser-local drafts from this device so shared-browser users
              cannot access them. Save your draft to your account first, or discard local changes.
            </DialogDescription>
          </DialogHeader>

          {saveError && (
            <p className="text-body-sm text-fadedRose font-medium" role="alert">
              {saveError}
            </p>
          )}

          <DialogFooter className="flex flex-col sm:flex-row gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              onClick={() => setSignOutReq(null)}
              disabled={savingBeforeLogout}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={handleDiscardAndSignOut}
              disabled={savingBeforeLogout}
              className="border-fadedRose/40 text-fadedRose hover:bg-fadedRose/10"
              data-testid="signout-discard-and-continue"
            >
              Discard Draft &amp; Sign Out
            </Button>
            <Button
              type="button"
              onClick={handleSaveAndSignOut}
              disabled={savingBeforeLogout}
              className="bg-burntSienna text-warmCream-50 hover:bg-burntSienna/90"
              data-testid="signout-save-and-continue"
            >
              {savingBeforeLogout ? 'Saving...' : 'Save to Account & Sign Out'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(anonReq)} onOpenChange={(open) => !open && setAnonReq(null)}>
        <DialogContent className="bg-warmCream-50 border-warmCream-300 text-sepiaInk">
          <DialogHeader>
            <DialogTitle className="font-heading text-h5">
              Bring your current draft after signing in?
            </DialogTitle>
            <DialogDescription className="font-body text-warmCream-700">
              For privacy on shared browsers, guest drafts are not merged automatically when you sign
              in. Choose whether to transfer your current draft into this tab after sign-in, or
              sign in cleanly.
            </DialogDescription>
          </DialogHeader>

          {anonTransferError && (
            <p className="text-body-sm text-fadedRose font-medium" role="alert">
              {anonTransferError}
            </p>
          )}

          <DialogFooter className="flex flex-col sm:flex-row gap-2 sm:justify-end">
            <Button type="button" variant="outline" onClick={() => setAnonReq(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={handleSignInCleanly}
              data-testid="signin-without-draft-btn"
            >
              Sign In Cleanly
            </Button>
            <Button
              type="button"
              onClick={handleBringDraftAndSignIn}
              className="bg-fadedGold text-warmCream-900 hover:bg-fadedGold/90"
              data-testid="signin-transfer-draft-btn"
            >
              Bring Draft &amp; Sign In
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
