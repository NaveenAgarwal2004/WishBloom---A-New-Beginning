import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { nanoid } from 'nanoid'
import type { IContributor, IMemory, IMessage } from '@/models/WishBloom'
import {
  ANONYMOUS_PUBLISH_CAPABILITY_REGEX,
  DRAFT_CREATION_ID_REGEX,
  LEGACY_STORAGE_KEY,
  createAnonymousPublishCapability,
  createDraftCreationId,
  createDraftPresentationSalt,
  createScopedZustandStorage,
  sanitizeDraftForLocalStorage,
} from '@/lib/local-draft-storage'

interface ValidationState {
  step1Valid: boolean
  step2Valid: boolean
  step3Valid: boolean
  step4Valid: boolean
}

export interface CloudSyncConfirmationMeta {
  draftId?: string | null
  creationId?: string
  revision?: number
  syncedEditSeq?: number
}

export interface LoadDraftSnapshotInput {
  draftId?: string | null
  creationId?: string
  anonymousPublishCapability?: string
  cloudRevision?: number
  currentStep?: number
  recipientName?: string
  age?: number | null
  creativeAgeDescription?: string
  introMessage?: string
  presentationSalt?: string
  createdBy?: Partial<IContributor>
  memories?: IMemory[]
  messages?: IMessage[]
  celebrationWishPhrases?: string[]
  markDirty?: boolean
}

interface WishBloomStore {
  // Form state & persistent draft identity
  draftId: string | null
  creationId: string
  anonymousPublishCapability: string
  cloudRevision: number
  currentStep: number
  recipientName: string
  age: number | null
  creativeAgeDescription: string
  introMessage: string
  createdBy: IContributor
  memories: IMemory[]
  messages: IMessage[]
  celebrationWishPhrases: string[]
  presentationSalt: string
  localChangesPendingSync: boolean
  isDirtyForCloudSync: boolean
  syncEditSeq: number
  
  // Validation state
  validationState: ValidationState
  
  // Validation methods
  validateStep1: () => boolean
  validateStep2: () => boolean
  validateStep3: () => boolean
  
  // Navigation actions
  setCurrentStep: (step: number) => void
  nextStep: () => void
  previousStep: () => void
  
  // Form actions
  setRecipientName: (name: string) => void
  setAge: (age: number | null) => void
  setCreativeAgeDescription: (desc: string) => void
  setIntroMessage: (msg: string) => void
  setCreatedBy: (creator: Partial<IContributor>) => void
  
  // Memory actions
  addMemory: (memory: IMemory) => void
  updateMemory: (id: string, updates: Partial<IMemory>) => void
  deleteMemory: (id: string) => void
  
  // Message actions
  addMessage: (message: IMessage) => void
  updateMessage: (id: string, updates: Partial<IMessage>) => void
  deleteMessage: (id: string) => void
  
  // Celebration phrases actions
  setCelebrationWishPhrases: (phrases: string[]) => void
  addWishPhrase: (phrase: string) => void
  removeWishPhrase: (index: number) => void
  updateWishPhrase: (index: number, phrase: string) => void
  
  // Session-only flag (never persisted to localStorage).
  // Set to true only when the user clicks "Publish WishBloom" in Step5.
  // Guards Step6's useEffect from auto-publishing when the user navigates
  // back to /create with currentStep=6 still in localStorage from a prior session.
  sessionPublishInitiated: boolean
  setSessionPublishInitiated: (value: boolean) => void

  // Session-only counter bumped when store resets/restores so form inputs resync cleanly
  draftGeneration: number
  // Session-only recoverable Web Crypto error (never persisted to localStorage)
  cryptoError: string | null
  clearCryptoError: () => void
  bumpDraftGeneration: () => void
  setPresentationSalt: (salt: string) => void
  markCloudSynced: (meta?: CloudSyncConfirmationMeta) => void
  loadDraftSnapshot: (snapshot: LoadDraftSnapshotInput) => void
  detachCloudDraftIdentity: () => void
  ensureAnonymousPublishCapability: () => string

  // Reset
  resetStore: () => void
}

const defaultPhrases = [
  'Endless joy! ✨',
  'So proud of you',
  'Best year yet! 🎉',
  'You are amazing 💛',
  'Keep shining bright',
  'Here is to you!',
  'Another beautiful chapter',
  'You deserve the world',
  'Grateful for you',
  'The best is yet to come',
  'Forever your friend',
  'Cheers! 🥂',
]

const CRYPTO_UNAVAILABLE_FALLBACK_MESSAGE =
  'Secure random number generation is unavailable in this browser environment. Your draft content is preserved, but creating new draft identifiers or publishing requires an updated browser with Web Crypto support.'

function tryGenerateSecurityToken(generator: () => string): {
  value: string
  error: string | null
} {
  try {
    return { value: generator(), error: null }
  } catch (error) {
    return {
      value: '',
      error:
        error instanceof Error && error.message
          ? error.message
          : CRYPTO_UNAVAILABLE_FALLBACK_MESSAGE,
    }
  }
}

function createInitialSecurityIdentity(): {
  creationId: string
  anonymousPublishCapability: string
  presentationSalt: string
  cryptoError: string | null
} {
  const creation = tryGenerateSecurityToken(createDraftCreationId)
  const capability = tryGenerateSecurityToken(createAnonymousPublishCapability)
  const salt = tryGenerateSecurityToken(createDraftPresentationSalt)
  return {
    creationId: creation.value,
    anonymousPublishCapability: capability.value,
    presentationSalt: salt.value,
    cryptoError: creation.error || capability.error || salt.error,
  }
}

const initialSecurityIdentity = createInitialSecurityIdentity()

const useWishBloomStore = create<WishBloomStore>()(
  persist(
    (set, get) => ({
      // Initial state
      draftId: null,
      creationId: initialSecurityIdentity.creationId,
      anonymousPublishCapability: initialSecurityIdentity.anonymousPublishCapability,
      cloudRevision: 0,
      currentStep: 1,
      recipientName: '',
      age: null,
      creativeAgeDescription: '',
      introMessage: '',
      createdBy: { id: '', name: '', email: '', contributionCount: 1 },
      memories: [],
      messages: [],
      celebrationWishPhrases: [...defaultPhrases],
      presentationSalt: initialSecurityIdentity.presentationSalt,
      localChangesPendingSync: false,
      isDirtyForCloudSync: false,
      syncEditSeq: 0,
      cryptoError: initialSecurityIdentity.cryptoError,
      
      validationState: {
        step1Valid: false,
        step2Valid: false,
        step3Valid: false,
        step4Valid: true,
      },

      // Session-only — always starts false; never goes to localStorage
      sessionPublishInitiated: false,
      draftGeneration: 0,
      
      // Validation methods
      validateStep1: () => {
        const state = get()
        const isValid = Boolean(
          state.recipientName.trim().length > 0 &&
          state.introMessage.trim().length >= 10
        )
        
        if (state.validationState.step1Valid !== isValid) {
          set({ 
            validationState: { 
              ...state.validationState, 
              step1Valid: isValid
            } 
          })
        }
        
        return isValid
      },
      
      validateStep2: () => {
        const state = get()
        const isValid = state.memories.length >= 3
        
        if (state.validationState.step2Valid !== isValid) {
          set({ 
            validationState: { 
              ...state.validationState, 
              step2Valid: isValid
            } 
          })
        }
        
        return isValid
      },
      
      validateStep3: () => {
        const state = get()
        const isValid = state.messages.length >= 1
        
        if (state.validationState.step3Valid !== isValid) {
          set({ 
            validationState: { 
              ...state.validationState, 
              step3Valid: isValid
            } 
          })
        }
        
        return isValid
      },
      
      // Navigation actions
      setCurrentStep: (step) => set({ currentStep: step }),
      nextStep: () => set((state) => ({ currentStep: Math.min(state.currentStep + 1, 6) })),
      previousStep: () => set((state) => ({ currentStep: Math.max(state.currentStep - 1, 1) })),
      
      // Form actions
      setRecipientName: (name) =>
        set((state) => ({
          recipientName: name,
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),
      setAge: (age) =>
        set((state) => ({
          age,
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),
      setCreativeAgeDescription: (desc) =>
        set((state) => ({
          creativeAgeDescription: desc,
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),
      setIntroMessage: (msg) =>
        set((state) => ({
          introMessage: msg,
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),
      setCreatedBy: (creator) =>
        set((state) => ({
          createdBy: {
            ...creator,
            id: creator.id || state.createdBy.id || nanoid(8),
            name: creator.name || '',
            contributionCount: creator.contributionCount || 1,
          } as IContributor,
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),

      // Memory actions
      addMemory: (memory) => {
        set((state) => ({
          memories: [...state.memories, { ...memory, id: memory.id || nanoid(8) }],
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        }))
        setTimeout(() => get().validateStep2(), 0)
      },

      updateMemory: (id, updates) =>
        set((state) => ({
          memories: state.memories.map((mem) => (mem.id === id ? { ...mem, ...updates } : mem)),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),

      deleteMemory: (id) => {
        set((state) => ({
          memories: state.memories.filter((mem) => mem.id !== id),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        }))
        setTimeout(() => get().validateStep2(), 0)
      },

      // Message actions
      addMessage: (message) => {
        set((state) => ({
          messages: [...state.messages, { ...message, id: message.id || nanoid(8) }],
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        }))
        setTimeout(() => get().validateStep3(), 0)
      },

      updateMessage: (id, updates) =>
        set((state) => ({
          messages: state.messages.map((msg) => (msg.id === id ? { ...msg, ...updates } : msg)),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),

      deleteMessage: (id) => {
        set((state) => ({
          messages: state.messages.filter((msg) => msg.id !== id),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        }))
        setTimeout(() => get().validateStep3(), 0)
      },

      // Celebration phrases actions
      setCelebrationWishPhrases: (phrases) =>
        set((state) => ({
          celebrationWishPhrases: phrases,
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),
      addWishPhrase: (phrase) =>
        set((state) => ({
          celebrationWishPhrases: [...state.celebrationWishPhrases, phrase],
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),
      removeWishPhrase: (index) =>
        set((state) => ({
          celebrationWishPhrases: state.celebrationWishPhrases.filter((_, i) => i !== index),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),
      updateWishPhrase: (index, phrase) =>
        set((state) => ({
          celebrationWishPhrases: state.celebrationWishPhrases.map((p, i) =>
            i === index ? phrase : p
          ),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
          syncEditSeq: state.syncEditSeq + 1,
        })),

      setSessionPublishInitiated: (value) => set({ sessionPublishInitiated: value }),
      clearCryptoError: () => set({ cryptoError: null }),
      bumpDraftGeneration: () =>
        set((state) => ({ draftGeneration: state.draftGeneration + 1 })),
      setPresentationSalt: (salt) => {
        if (salt) {
          set({ presentationSalt: salt })
          return
        }
        const generated = tryGenerateSecurityToken(createDraftPresentationSalt)
        set((state) => ({
          presentationSalt: generated.value || state.presentationSalt,
          cryptoError: generated.error,
        }))
      },
      markCloudSynced: (meta) =>
        set((state) => {
          if (meta?.creationId && state.creationId !== meta.creationId) {
            return state
          }
          const hasNewerLocalEdits =
            typeof meta?.syncedEditSeq === 'number' && state.syncEditSeq > meta.syncedEditSeq
          return {
            draftId: meta?.draftId !== undefined ? meta.draftId : state.draftId,
            creationId: meta?.creationId ?? state.creationId,
            cloudRevision:
              typeof meta?.revision === 'number' ? meta.revision : state.cloudRevision,
            localChangesPendingSync: hasNewerLocalEdits,
            isDirtyForCloudSync: hasNewerLocalEdits,
          }
        }),

      loadDraftSnapshot: (snapshot) =>
        set((state) => {
          const recipientName = snapshot.recipientName || ''
          const introMessage = snapshot.introMessage || ''
          const memories = Array.isArray(snapshot.memories)
            ? snapshot.memories.map((m) => ({ ...m, id: m.id || nanoid(8) }))
            : []
          const messages = Array.isArray(snapshot.messages)
            ? snapshot.messages.map((m) => ({ ...m, id: m.id || nanoid(8) }))
            : []
          const stepCandidate = snapshot.currentStep
          const currentStep =
            typeof stepCandidate === 'number' && stepCandidate >= 1 && stepCandidate <= 6
              ? stepCandidate
              : 1
          const creationResult =
            typeof snapshot.creationId === 'string' &&
            DRAFT_CREATION_ID_REGEX.test(snapshot.creationId.trim())
              ? { value: snapshot.creationId.trim(), error: null }
              : tryGenerateSecurityToken(createDraftCreationId)
          const nextCreationId = creationResult.value
          const nextDraftId =
            typeof snapshot.draftId === 'string' && snapshot.draftId.trim()
              ? snapshot.draftId.trim()
              : null
          const nextRevision =
            typeof snapshot.cloudRevision === 'number' && snapshot.cloudRevision >= 0
              ? Math.floor(snapshot.cloudRevision)
              : nextDraftId
                ? 1
                : 0
          const markDirty = Boolean(snapshot.markDirty)

          const capResult = nextDraftId
            ? { value: '', error: null }
            : typeof snapshot.anonymousPublishCapability === 'string' &&
                ANONYMOUS_PUBLISH_CAPABILITY_REGEX.test(snapshot.anonymousPublishCapability.trim())
              ? { value: snapshot.anonymousPublishCapability.trim(), error: null }
              : nextCreationId &&
                  state.creationId === nextCreationId &&
                  ANONYMOUS_PUBLISH_CAPABILITY_REGEX.test(state.anonymousPublishCapability)
                ? { value: state.anonymousPublishCapability, error: null }
                : tryGenerateSecurityToken(createAnonymousPublishCapability)

          const saltResult = snapshot.presentationSalt
            ? { value: snapshot.presentationSalt, error: null }
            : tryGenerateSecurityToken(createDraftPresentationSalt)

          return {
            draftId: nextDraftId,
            creationId: nextCreationId,
            anonymousPublishCapability: capResult.value,
            cloudRevision: nextRevision,
            currentStep,
            recipientName,
            age: snapshot.age !== undefined ? snapshot.age : null,
            creativeAgeDescription: snapshot.creativeAgeDescription || '',
            introMessage,
            presentationSalt: saltResult.value,
            cryptoError: creationResult.error || capResult.error || saltResult.error,
            createdBy: {
              id: snapshot.createdBy?.id || '',
              name: snapshot.createdBy?.name || '',
              email: '',
              contributionCount: snapshot.createdBy?.contributionCount || 1,
            },
            memories,
            messages,
            celebrationWishPhrases: Array.isArray(snapshot.celebrationWishPhrases)
              ? snapshot.celebrationWishPhrases
              : [...defaultPhrases],
            localChangesPendingSync: markDirty,
            isDirtyForCloudSync: markDirty,
            syncEditSeq: markDirty ? 1 : 0,
            sessionPublishInitiated: false,
            draftGeneration: state.draftGeneration + 1,
            validationState: {
              step1Valid: Boolean(recipientName.trim().length > 0 && introMessage.trim().length >= 10),
              step2Valid: memories.length >= 3,
              step3Valid: messages.length >= 1,
              step4Valid: true,
            },
          }
        }),

      detachCloudDraftIdentity: () =>
        set((state) => {
          const nextCreation = tryGenerateSecurityToken(createDraftCreationId)
          const nextCap = tryGenerateSecurityToken(createAnonymousPublishCapability)
          if (nextCreation.error || nextCap.error) {
            // Preserve existing draft identity and content cleanly if Web Crypto is unavailable
            return {
              cryptoError: nextCreation.error || nextCap.error,
            }
          }
          return {
            draftId: null,
            creationId: nextCreation.value,
            anonymousPublishCapability: nextCap.value,
            cloudRevision: 0,
            localChangesPendingSync: true,
            isDirtyForCloudSync: true,
            syncEditSeq: state.syncEditSeq + 1,
            draftGeneration: state.draftGeneration + 1,
            cryptoError: null,
          }
        }),

      ensureAnonymousPublishCapability: () => {
        const current = get().anonymousPublishCapability
        if (typeof current === 'string' && ANONYMOUS_PUBLISH_CAPABILITY_REGEX.test(current.trim())) {
          return current.trim()
        }
        try {
          const fresh = createAnonymousPublishCapability()
          set({ anonymousPublishCapability: fresh, cryptoError: null })
          return fresh
        } catch (error) {
          const message =
            error instanceof Error && error.message
              ? error.message
              : CRYPTO_UNAVAILABLE_FALLBACK_MESSAGE
          set({ cryptoError: message })
          throw error
        }
      },

      // Reset — clears everything including the session flag; NEVER throws if Web Crypto is unavailable
      // so sign-out and scope-switch cleanup always complete.
      resetStore: () =>
        set((state) => {
          const identity = createInitialSecurityIdentity()
          return {
            draftId: null,
            creationId: identity.creationId,
            anonymousPublishCapability: identity.anonymousPublishCapability,
            cloudRevision: 0,
            currentStep: 1,
            recipientName: '',
            age: null,
            creativeAgeDescription: '',
            introMessage: '',
            createdBy: { id: '', name: '', email: '', contributionCount: 1 },
            memories: [],
            messages: [],
            celebrationWishPhrases: [...defaultPhrases],
            presentationSalt: identity.presentationSalt,
            localChangesPendingSync: false,
            isDirtyForCloudSync: false,
            syncEditSeq: 0,
            cryptoError: identity.cryptoError,
            validationState: {
              step1Valid: false,
              step2Valid: false,
              step3Valid: false,
              step4Valid: true,
            },
            sessionPublishInitiated: false,
            draftGeneration: state.draftGeneration + 1,
          }
        }),
    }),
    {
      name: LEGACY_STORAGE_KEY,
      storage: createJSONStorage(() => createScopedZustandStorage()),
      // Defer hydration until DraftScopeSynchronizer/useAutoSave resolves the active verified scope.
      skipHydration: true,
      // Explicitly list what IS persisted — sessionPublishInitiated, draftGeneration, and isDirtyForCloudSync
      // are excluded, and PII (email / raw user IDs) is converted into stable opaque presentation IDs.
      partialize: (state) => {
        const sanitized = sanitizeDraftForLocalStorage({
          presentationSalt: state.presentationSalt,
          createdBy: state.createdBy,
          memories: state.memories,
          messages: state.messages,
        })
        return {
          draftId: state.draftId,
          creationId: state.creationId,
          anonymousPublishCapability: state.draftId ? '' : state.anonymousPublishCapability,
          cloudRevision: state.cloudRevision,
          currentStep: state.currentStep,
          recipientName: state.recipientName,
          age: state.age,
          creativeAgeDescription: state.creativeAgeDescription,
          introMessage: state.introMessage,
          presentationSalt: sanitized.presentationSalt,
          localChangesPendingSync: state.localChangesPendingSync,
          createdBy: sanitized.createdBy,
          memories: sanitized.memories,
          messages: sanitized.messages,
          celebrationWishPhrases: state.celebrationWishPhrases,
          validationState: state.validationState,
        }
      },
    }
  )
)

export default useWishBloomStore