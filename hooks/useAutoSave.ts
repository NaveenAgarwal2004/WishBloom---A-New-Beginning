/**
 * 🌸 WishBloom Auto-Save Hook
 * WB-001-R2 & R3 Privacy & Race-Condition Hardening:
 * - Partitions browser-local drafts strictly by opaque server-verified account scope
 *   (`acct_<hash>` derived from verified provider + user ID) or `anonymous`.
 * - Preserves stable, opaque, draft-scoped contributor IDs without storing auth IDs or emails.
 * - Uses AbortController to cancel in-flight autosave requests on scope change / unmount,
 *   sends X-WishBloom-Account-Scope preconditions, and clears dirty flags only after confirmed sync.
 */

import { useEffect, useState, useRef, useCallback } from 'react'
import { useSession } from 'next-auth/react'
import useWishBloomStore from '@/store/useWishBloomStore'
import { useToast } from '@/hooks/use-toast'
import { useShallow } from 'zustand/shallow'
import type { IMemory, IMessage } from '@/models/WishBloom'
import {
  ACCOUNT_SCOPE_HEADER,
  DRAFT_CREATION_ID_REGEX,
  LOCAL_DRAFT_RECOVERY_NOTICE,
  StorageScope,
  type SessionScopeInput,
  getActiveStorageScope,
  getScopedDraftKey,
  hasLegacyUnscopedDraft,
  isHydratedScopeReady,
  isScopeTransitionInProgress,
  isWritableScope,
  registerActiveRequestAbort,
  resolveSessionStorageScope,
  sanitizeDraftForLocalStorage,
  syncClientDraftScope,
} from '@/lib/local-draft-storage'

interface UseAutoSaveReturn {
  isAutoSaving: boolean
  lastSaved: Date | null
  hasDraft: boolean
  restoreDraft: () => void
  clearDraft: () => void
  syncStatus: 'idle' | 'syncing' | 'synced' | 'error' | 'conflict'
  syncError: string | null
  retrySync: () => void
  saveAsNewDraft: () => void
  storageScope: StorageScope
  hasLegacyUnscopedDraft: boolean
  recoveryNotice: string
}

interface DraftCreatedBy {
  id?: string
  name: string
  email?: string
  contributionCount?: number
}

interface DraftData {
  draftId?: string | null
  creationId?: string
  cloudRevision?: number
  recipientName: string
  age: number | null
  creativeAgeDescription: string
  introMessage: string
  presentationSalt?: string
  createdBy: DraftCreatedBy
  memories: IMemory[]
  messages: IMessage[]
  celebrationWishPhrases: string[]
  currentStep?: number
  localChangesPendingSync?: boolean
}

const AUTO_SAVE_DEBOUNCE = 2000 // 2 seconds

function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: string }).name === 'AbortError'
  )
}

export function useAutoSave(): UseAutoSaveReturn {
  const { data: session, status } = useSession()
  const sessionData = session as SessionScopeInput | null | undefined
  const effectiveStatus = status ?? (sessionData?.user ? 'authenticated' : 'unauthenticated')
  const storageScope = resolveSessionStorageScope(sessionData, effectiveStatus)

  // Key transient UI states by storageScope so scope transitions reset them immediately
  const [autoSavingScope, setAutoSavingScope] = useState<StorageScope | null>(null)
  const [lastSavedEntry, setLastSavedEntry] = useState<{
    scope: StorageScope
    date: Date
  } | null>(null)
  const [draftFoundScope, setDraftFoundScope] = useState<StorageScope | null>(null)
  const [legacyUnscopedDetected, setLegacyUnscopedDetected] = useState(false)
  const [syncState, setSyncState] = useState<{
    scope: StorageScope
    status: 'idle' | 'syncing' | 'synced' | 'error' | 'conflict'
    error?: string | null
  }>({ scope: 'loading', status: 'idle', error: null })
  const [retryTrigger, setRetryTrigger] = useState(0)

  const isAutoSaving = autoSavingScope === storageScope
  const lastSaved = lastSavedEntry?.scope === storageScope ? lastSavedEntry.date : null
  const hasDraft = draftFoundScope === storageScope
  const syncStatus = syncState.scope === storageScope ? syncState.status : 'idle'
  const syncError = syncState.scope === storageScope ? (syncState.error ?? null) : null

  const { toast } = useToast()

  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const syncStatusTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const saveAbortControllerRef = useRef<AbortController | null>(null)
  const activeScopeRef = useRef<StorageScope>(storageScope)
  const offeredForScopeRef = useRef<StorageScope | null>(null)

  const store = useWishBloomStore()

  const storeState = useWishBloomStore(
    useShallow((state) => ({
      draftId: state.draftId,
      creationId: state.creationId,
      cloudRevision: state.cloudRevision,
      recipientName: state.recipientName,
      age: state.age,
      creativeAgeDescription: state.creativeAgeDescription,
      introMessage: state.introMessage,
      presentationSalt: state.presentationSalt,
      createdBy: state.createdBy,
      memories: state.memories,
      messages: state.messages,
      celebrationWishPhrases: state.celebrationWishPhrases,
      currentStep: state.currentStep,
      localChangesPendingSync: state.localChangesPendingSync,
      isDirtyForCloudSync: state.isDirtyForCloudSync,
      draftGeneration: state.draftGeneration,
      syncEditSeq: state.syncEditSeq,
    }))
  )

  const restoreDraft = useCallback(() => {
    try {
      const currentScope = activeScopeRef.current
      if (!isHydratedScopeReady(currentScope) || isScopeTransitionInProgress()) return

      const draftKey = getScopedDraftKey(currentScope)
      if (!draftKey) return

      const stored = window.localStorage.getItem(draftKey)
      if (!stored) return

      const draft = JSON.parse(stored) as { timestamp: string; data: DraftData }
      if (!draft?.data) return

      const storeActions = useWishBloomStore.getState()
      const hasUnsaved = Boolean(
        draft.data.localChangesPendingSync ?? !draft.data.draftId
      )

      storeActions.loadDraftSnapshot({
        draftId: draft.data.draftId ?? null,
        creationId:
          typeof draft.data.creationId === 'string' &&
          DRAFT_CREATION_ID_REGEX.test(draft.data.creationId)
            ? draft.data.creationId
            : undefined,
        cloudRevision:
          typeof draft.data.cloudRevision === 'number'
            ? draft.data.cloudRevision
            : draft.data.draftId
              ? 1
              : 0,
        recipientName: draft.data.recipientName || '',
        age: draft.data.age ?? null,
        creativeAgeDescription: draft.data.creativeAgeDescription || '',
        introMessage: draft.data.introMessage || '',
        presentationSalt: draft.data.presentationSalt,
        createdBy: {
          id: draft.data.createdBy?.id || undefined,
          name: draft.data.createdBy?.name || '',
          contributionCount: draft.data.createdBy?.contributionCount || 1,
        },
        memories: Array.isArray(draft.data.memories) ? draft.data.memories : [],
        messages: Array.isArray(draft.data.messages) ? draft.data.messages : [],
        celebrationWishPhrases: Array.isArray(draft.data.celebrationWishPhrases)
          ? draft.data.celebrationWishPhrases
          : undefined,
        currentStep:
          typeof draft.data.currentStep === 'number' &&
          draft.data.currentStep >= 1 &&
          draft.data.currentStep <= 5
            ? draft.data.currentStep
            : 1,
        markDirty: hasUnsaved,
      })

      setDraftFoundScope(null)

      toast({
        title: '✨ Draft Restored',
        description: 'Your previous work has been loaded.',
      })
    } catch (error) {
      console.error('Error restoring draft:', error)
      toast({
        title: 'Error',
        description: 'Could not restore draft. Please start fresh.',
      })
    }
  }, [toast])

  // Synchronize scope transitions and check scoped local drafts cleanly
  useEffect(() => {
    activeScopeRef.current = storageScope
    if (typeof window === 'undefined') return

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
      saveTimeoutRef.current = undefined
    }
    if (syncStatusTimeoutRef.current) {
      clearTimeout(syncStatusTimeoutRef.current)
      syncStatusTimeoutRef.current = undefined
    }
    if (saveAbortControllerRef.current) {
      saveAbortControllerRef.current.abort()
      saveAbortControllerRef.current = null
    }

    if (storageScope === 'loading') {
      return
    }

    let cancelled = false

    const syncAndInspectDraft = async () => {
      try {
        await syncClientDraftScope({
          nextScope: storageScope,
          resetInMemoryStore: () => useWishBloomStore.getState().resetStore(),
          rehydrateStore: () => useWishBloomStore.persist.rehydrate(),
        })

        if (cancelled || activeScopeRef.current !== storageScope) return

        // Report only boolean existence of pre-R2 unscoped keys without loading/exposing contents.
        setLegacyUnscopedDetected(hasLegacyUnscopedDraft(window.localStorage))

        const draftKey = getScopedDraftKey(storageScope)
        if (!draftKey || !isWritableScope(storageScope)) {
          return
        }

        const stored = window.localStorage.getItem(draftKey)
        if (!stored) return

        const draft = JSON.parse(stored) as { timestamp: string; data: DraftData }
        const draftDate = new Date(draft.timestamp)
        const now = new Date()
        const hoursSinceDraft = (now.getTime() - draftDate.getTime()) / (1000 * 60 * 60)

        // Only offer draft if it's less than 7 days old and has content
        if (hoursSinceDraft < 168 && draft.data?.recipientName) {
          setDraftFoundScope(storageScope)

          if (offeredForScopeRef.current !== storageScope) {
            offeredForScopeRef.current = storageScope
            toast({
              title: '🌸 Draft Found',
              description:
                'Would you like to continue where you left off? You can restore your draft from the create page.',
            })
          }
        } else {
          window.localStorage.removeItem(draftKey)
        }
      } catch (error) {
        console.error('Error checking for draft:', error)
      }
    }

    void syncAndInspectDraft()

    return () => {
      cancelled = true
    }
  }, [storageScope, toast])

  // Auto-save on state change (debounced, abortable, and isolated per verified account scope)
  useEffect(() => {
    activeScopeRef.current = storageScope
    if (typeof window === 'undefined') return

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
      saveTimeoutRef.current = undefined
    }
    if (saveAbortControllerRef.current) {
      saveAbortControllerRef.current.abort()
      saveAbortControllerRef.current = null
    }

    if (!isWritableScope(storageScope)) {
      return
    }

    if (!storeState.recipientName && storeState.memories.length === 0) {
      return
    }

    if (!storeState.isDirtyForCloudSync && !storeState.localChangesPendingSync) {
      return
    }

    const scheduledScope = storageScope
    const scheduledDraftId = storeState.draftId
    const scheduledCreationId = storeState.creationId
    const scheduledCloudRevision = storeState.cloudRevision
    const scheduledDraftGeneration = storeState.draftGeneration
    const scheduledSyncEditSeq = storeState.syncEditSeq

    const rafId = requestAnimationFrame(() => {
      if (activeScopeRef.current === scheduledScope) {
        setAutoSavingScope(scheduledScope)
      }
    })

    saveTimeoutRef.current = setTimeout(async () => {
      let abortController: AbortController | null = null
      let unregisterAbort: (() => void) | null = null

      try {
        const preflightState = useWishBloomStore.getState()
        if (
          activeScopeRef.current !== scheduledScope ||
          getActiveStorageScope() !== scheduledScope ||
          !isHydratedScopeReady(scheduledScope) ||
          isScopeTransitionInProgress() ||
          preflightState.creationId !== scheduledCreationId ||
          preflightState.draftGeneration !== scheduledDraftGeneration
        ) {
          return
        }

        const draftKey = getScopedDraftKey(scheduledScope)
        if (!draftKey) return

        const localPayload = sanitizeDraftForLocalStorage({
          draftId: scheduledDraftId,
          creationId: scheduledCreationId,
          cloudRevision: scheduledCloudRevision,
          recipientName: storeState.recipientName,
          age: storeState.age,
          creativeAgeDescription: storeState.creativeAgeDescription,
          introMessage: storeState.introMessage,
          presentationSalt: storeState.presentationSalt,
          createdBy: storeState.createdBy,
          memories: storeState.memories,
          messages: storeState.messages,
          celebrationWishPhrases: storeState.celebrationWishPhrases,
          currentStep: storeState.currentStep,
          localChangesPendingSync: storeState.localChangesPendingSync,
        })
        const draft = {
          timestamp: new Date().toISOString(),
          data: localPayload,
        }

        window.localStorage.setItem(draftKey, JSON.stringify(draft))

        if (scheduledScope.startsWith('acct_') && session?.user) {
          if (!scheduledCreationId || !DRAFT_CREATION_ID_REGEX.test(scheduledCreationId)) {
            setSyncState({
              scope: scheduledScope,
              status: 'error',
              error:
                'Secure random generation is unavailable in this browser, so cloud saving is paused. Your local draft remains intact.',
            })
            return
          }
          setSyncState({ scope: scheduledScope, status: 'syncing', error: null })

          abortController = new AbortController()
          saveAbortControllerRef.current = abortController
          unregisterAbort = registerActiveRequestAbort(abortController)

          const totalSteps = 6
          const completedItems = [
            storeState.recipientName ? 1 : 0,
            storeState.introMessage?.length >= 10 ? 1 : 0,
            storeState.memories.length >= 3 ? 1 : 0,
            storeState.messages.length >= 1 ? 1 : 0,
          ].reduce((a, b) => a + b, 0)
          const progress = Math.round((completedItems / totalSteps) * 100)

          const cloudPayload = sanitizeDraftForLocalStorage({
            recipientName: storeState.recipientName,
            age: storeState.age,
            creativeAgeDescription: storeState.creativeAgeDescription,
            introMessage: storeState.introMessage,
            presentationSalt: storeState.presentationSalt,
            createdBy: storeState.createdBy,
            memories: storeState.memories,
            messages: storeState.messages,
            celebrationWishPhrases: storeState.celebrationWishPhrases,
            currentStep: storeState.currentStep,
          })

          const response = await fetch('/api/drafts', {
            method: 'POST',
            signal: abortController.signal,
            headers: {
              'Content-Type': 'application/json',
              [ACCOUNT_SCOPE_HEADER]: scheduledScope,
            },
            body: JSON.stringify({
              draftId: scheduledDraftId,
              creationId: scheduledCreationId,
              expectedRevision: scheduledCloudRevision,
              step: storeState.currentStep,
              progress,
              payload: cloudPayload,
            }),
          })

          const responseData = (await response.json().catch(() => null)) as {
            success?: boolean
            code?: string
            error?: string
            draft?: {
              id?: string
              creationId?: string | null
              revision?: number
            }
          } | null

          // Discard stale response if user switched accounts, signed out, or resumed/reset draft mid-flight
          const currentStore = useWishBloomStore.getState()
          if (
            abortController.signal.aborted ||
            activeScopeRef.current !== scheduledScope ||
            !isHydratedScopeReady(scheduledScope) ||
            currentStore.creationId !== scheduledCreationId ||
            currentStore.draftGeneration !== scheduledDraftGeneration
          ) {
            return
          }

          if (response.ok && responseData?.success) {
            const savedId = responseData.draft?.id ?? scheduledDraftId
            const savedCreationId = responseData.draft?.creationId || scheduledCreationId
            const savedRevision =
              typeof responseData.draft?.revision === 'number'
                ? responseData.draft.revision
                : scheduledCloudRevision + 1

            currentStore.markCloudSynced({
              draftId: savedId,
              creationId: savedCreationId,
              revision: savedRevision,
              syncedEditSeq: scheduledSyncEditSeq,
            })

            const updatedLocalSnapshot = {
              timestamp: new Date().toISOString(),
              data: {
                ...localPayload,
                draftId: savedId,
                creationId: savedCreationId,
                cloudRevision: savedRevision,
                localChangesPendingSync:
                  useWishBloomStore.getState().localChangesPendingSync,
              },
            }
            window.localStorage.setItem(draftKey, JSON.stringify(updatedLocalSnapshot))

            const stillDirtyAfterSync = useWishBloomStore.getState().isDirtyForCloudSync
            if (!stillDirtyAfterSync) {
              setSyncState({ scope: scheduledScope, status: 'synced', error: null })
              syncStatusTimeoutRef.current = setTimeout(() => {
                if (activeScopeRef.current === scheduledScope) {
                  setSyncState({ scope: scheduledScope, status: 'idle', error: null })
                }
              }, 2000)
            } else {
              setSyncState({ scope: scheduledScope, status: 'idle', error: null })
            }
          } else {
            const isConflictOrMissing =
              response.status === 404 ||
              responseData?.code === 'DRAFT_NOT_FOUND' ||
              responseData?.code === 'DRAFT_CONFLICT' ||
              responseData?.code === 'DRAFT_IDENTITY_MISMATCH'

            setSyncState({
              scope: scheduledScope,
              status: isConflictOrMissing ? 'conflict' : 'error',
              error:
                responseData?.error ||
                'Could not save changes to your account. Your local draft content is preserved.',
            })
            console.warn('Backend draft save failed, localStorage backup preserved')
          }
        }

        if (activeScopeRef.current === scheduledScope) {
          if (!scheduledScope.startsWith('acct_') || !useWishBloomStore.getState().isDirtyForCloudSync) {
            setLastSavedEntry({ scope: scheduledScope, date: new Date() })
          }
          setAutoSavingScope(null)
        }
      } catch (error) {
        if (isAbortError(error)) {
          return
        }
        console.error('Error auto-saving draft:', error)
        if (activeScopeRef.current === scheduledScope) {
          setSyncState({
            scope: scheduledScope,
            status: 'error',
            error: 'Network error while syncing draft. Your edits are preserved locally.',
          })
          setAutoSavingScope(null)
        }
      } finally {
        if (unregisterAbort) unregisterAbort()
        if (saveAbortControllerRef.current === abortController) {
          saveAbortControllerRef.current = null
        }
      }
    }, AUTO_SAVE_DEBOUNCE)

    return () => {
      cancelAnimationFrame(rafId)
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
        saveTimeoutRef.current = undefined
      }
      if (saveAbortControllerRef.current) {
        saveAbortControllerRef.current.abort()
        saveAbortControllerRef.current = null
      }
    }
  }, [storeState, storageScope, session, retryTrigger])

  const retrySync = useCallback(() => {
    setSyncState({ scope: activeScopeRef.current, status: 'idle', error: null })
    setRetryTrigger((n) => n + 1)
  }, [])

  const saveAsNewDraft = useCallback(() => {
    useWishBloomStore.getState().detachCloudDraftIdentity()
    setSyncState({ scope: activeScopeRef.current, status: 'idle', error: null })
    setRetryTrigger((n) => n + 1)
  }, [])

  const clearDraft = useCallback(() => {
    try {
      const currentScope = activeScopeRef.current
      const draftKey = getScopedDraftKey(currentScope)
      if (!draftKey || !isHydratedScopeReady(currentScope) || isScopeTransitionInProgress()) {
        return
      }
      window.localStorage.removeItem(draftKey)
      setDraftFoundScope(null)
    } catch (error) {
      console.error('Error clearing draft:', error)
    }
  }, [])

  void store

  return {
    isAutoSaving,
    lastSaved,
    hasDraft,
    restoreDraft,
    clearDraft,
    syncStatus,
    syncError,
    retrySync,
    saveAsNewDraft,
    storageScope,
    hasLegacyUnscopedDraft: legacyUnscopedDetected,
    recoveryNotice: LOCAL_DRAFT_RECOVERY_NOTICE,
  }
}
