/**
 * 🌸 WishBloom Auto-Save Hook
 * WB-001-R2 Privacy Hardening:
 * - Partitions browser-local drafts strictly by opaque server-verified account scope
 *   (`acct_<hash>` derived from verified provider + user ID) or `anonymous`.
 * - Fails closed on `'loading'` and `'ambiguous'` sessions without falling back to
 *   `'anonymous'` or unverified emails.
 * - Never auto-loads or auto-promotes historical unscoped keys (`wishbloom-draft` / `wishbloom-storage`).
 * - Strips email / raw account ID PII before writing to browser storage.
 */

import { useEffect, useState, useRef, useCallback } from 'react'
import { useSession } from 'next-auth/react'
import useWishBloomStore from '@/store/useWishBloomStore'
import { useToast } from '@/hooks/use-toast'
import { useShallow } from 'zustand/shallow'
import type { IMemory, IMessage } from '@/models/WishBloom'
import {
  LOCAL_DRAFT_RECOVERY_NOTICE,
  StorageScope,
  type SessionScopeInput,
  getActiveStorageScope,
  getScopedDraftKey,
  hasLegacyUnscopedDraft,
  isWritableScope,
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
  syncStatus: 'idle' | 'syncing' | 'synced' | 'error'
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
  recipientName: string
  age: number | null
  creativeAgeDescription: string
  introMessage: string
  createdBy: DraftCreatedBy
  memories: IMemory[]
  messages: IMessage[]
  celebrationWishPhrases: string[]
  currentStep?: number
}

const AUTO_SAVE_DEBOUNCE = 2000 // 2 seconds

export function useAutoSave(): UseAutoSaveReturn {
  const { data: session, status } = useSession()
  const sessionData = session as SessionScopeInput | null | undefined
  const effectiveStatus = status ?? (sessionData?.user ? 'authenticated' : 'unauthenticated')
  const storageScope = resolveSessionStorageScope(sessionData, effectiveStatus)

  // Key transient UI states by storageScope so scope transitions reset them immediately
  // without needing synchronous setState inside effects.
  const [autoSavingScope, setAutoSavingScope] = useState<StorageScope | null>(null)
  const [lastSavedEntry, setLastSavedEntry] = useState<{
    scope: StorageScope
    date: Date
  } | null>(null)
  const [draftFoundScope, setDraftFoundScope] = useState<StorageScope | null>(null)
  const [legacyUnscopedDetected, setLegacyUnscopedDetected] = useState(false)
  const [syncState, setSyncState] = useState<{
    scope: StorageScope
    status: 'idle' | 'syncing' | 'synced' | 'error'
  }>({ scope: 'loading', status: 'idle' })

  const isAutoSaving = autoSavingScope === storageScope
  const lastSaved = lastSavedEntry?.scope === storageScope ? lastSavedEntry.date : null
  const hasDraft = draftFoundScope === storageScope
  const syncStatus = syncState.scope === storageScope ? syncState.status : 'idle'

  const { toast } = useToast()

  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const syncStatusTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const activeScopeRef = useRef<StorageScope>(storageScope)
  const offeredForScopeRef = useRef<StorageScope | null>(null)

  const store = useWishBloomStore()

  const storeState = useWishBloomStore(
    useShallow((state) => ({
      recipientName: state.recipientName,
      age: state.age,
      creativeAgeDescription: state.creativeAgeDescription,
      introMessage: state.introMessage,
      createdBy: state.createdBy,
      memories: state.memories,
      messages: state.messages,
      celebrationWishPhrases: state.celebrationWishPhrases,
      currentStep: state.currentStep,
    }))
  )

  const restoreDraft = useCallback(() => {
    try {
      const currentScope = activeScopeRef.current
      if (!isWritableScope(currentScope)) return

      const draftKey = getScopedDraftKey(currentScope)
      if (!draftKey) return

      const stored = window.localStorage.getItem(draftKey)
      if (!stored) return

      const draft = JSON.parse(stored) as { timestamp: string; data: DraftData }
      if (!draft?.data) return

      const storeActions = useWishBloomStore.getState()
      // Reset before restoring so memories/messages/step never blend with stale state.
      storeActions.resetStore()

      storeActions.setRecipientName(draft.data.recipientName || '')
      storeActions.setAge(draft.data.age ?? null)
      storeActions.setCreativeAgeDescription(draft.data.creativeAgeDescription || '')
      storeActions.setIntroMessage(draft.data.introMessage || '')
      storeActions.setCreatedBy({
        name: draft.data.createdBy?.name || '',
        contributionCount: draft.data.createdBy?.contributionCount || 1,
      })

      if (Array.isArray(draft.data.memories)) {
        draft.data.memories.forEach((memory: IMemory) => storeActions.addMemory(memory))
      }
      if (Array.isArray(draft.data.messages)) {
        draft.data.messages.forEach((message: IMessage) => storeActions.addMessage(message))
      }
      if (Array.isArray(draft.data.celebrationWishPhrases)) {
        storeActions.setCelebrationWishPhrases(draft.data.celebrationWishPhrases)
      }
      if (
        typeof draft.data.currentStep === 'number' &&
        draft.data.currentStep >= 1 &&
        draft.data.currentStep <= 5
      ) {
        storeActions.setCurrentStep(draft.data.currentStep)
      }

      storeActions.bumpDraftGeneration()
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

  // Auto-save on state change (debounced and isolated per verified account scope)
  useEffect(() => {
    activeScopeRef.current = storageScope
    if (typeof window === 'undefined') return

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
      saveTimeoutRef.current = undefined
    }

    if (!isWritableScope(storageScope)) {
      return
    }

    if (!storeState.recipientName && storeState.memories.length === 0) {
      return
    }

    const scheduledScope = storageScope
    const rafId = requestAnimationFrame(() => {
      if (activeScopeRef.current === scheduledScope) {
        setAutoSavingScope(scheduledScope)
      }
    })

    saveTimeoutRef.current = setTimeout(async () => {
      try {
        if (
          activeScopeRef.current !== scheduledScope ||
          getActiveStorageScope() !== scheduledScope ||
          !isWritableScope(scheduledScope)
        ) {
          return
        }

        const draftKey = getScopedDraftKey(scheduledScope)
        if (!draftKey) return

        const localPayload = sanitizeDraftForLocalStorage(storeState)
        const draft = {
          timestamp: new Date().toISOString(),
          data: localPayload,
        }

        window.localStorage.setItem(draftKey, JSON.stringify(draft))

        if (scheduledScope.startsWith('acct_') && session?.user) {
          setSyncState({ scope: scheduledScope, status: 'syncing' })

          const totalSteps = 6
          const completedItems = [
            storeState.recipientName ? 1 : 0,
            storeState.introMessage?.length >= 10 ? 1 : 0,
            storeState.memories.length >= 3 ? 1 : 0,
            storeState.messages.length >= 1 ? 1 : 0,
          ].reduce((a, b) => a + b, 0)
          const progress = Math.round((completedItems / totalSteps) * 100)

          const response = await fetch('/api/drafts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              step: storeState.currentStep,
              progress,
              payload: localPayload,
            }),
          })

          // Discard stale response if user switched accounts or signed out mid-flight
          if (activeScopeRef.current !== scheduledScope) {
            return
          }

          if (response.ok) {
            setSyncState({ scope: scheduledScope, status: 'synced' })
            syncStatusTimeoutRef.current = setTimeout(() => {
              if (activeScopeRef.current === scheduledScope) {
                setSyncState({ scope: scheduledScope, status: 'idle' })
              }
            }, 2000)
          } else {
            setSyncState({ scope: scheduledScope, status: 'error' })
            console.warn('Backend draft save failed, localStorage backup active')
          }
        }

        if (activeScopeRef.current === scheduledScope) {
          setLastSavedEntry({ scope: scheduledScope, date: new Date() })
          setAutoSavingScope(null)
        }
      } catch (error) {
        console.error('Error auto-saving draft:', error)
        if (activeScopeRef.current === scheduledScope) {
          setSyncState({ scope: scheduledScope, status: 'error' })
          setAutoSavingScope(null)
        }
      }
    }, AUTO_SAVE_DEBOUNCE)

    return () => {
      cancelAnimationFrame(rafId)
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
        saveTimeoutRef.current = undefined
      }
    }
  }, [storeState, storageScope, session])

  const clearDraft = useCallback(() => {
    try {
      const currentScope = activeScopeRef.current
      const draftKey = getScopedDraftKey(currentScope)
      if (!draftKey || !isWritableScope(currentScope)) return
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
    storageScope,
    hasLegacyUnscopedDraft: legacyUnscopedDetected,
    recoveryNotice: LOCAL_DRAFT_RECOVERY_NOTICE,
  }
}
