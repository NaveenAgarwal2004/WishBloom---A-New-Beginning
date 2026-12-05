import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { nanoid } from 'nanoid'
import type { IContributor, IMemory, IMessage } from '@/models/WishBloom'
import {
  LEGACY_STORAGE_KEY,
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

interface WishBloomStore {
  // Form state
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
  bumpDraftGeneration: () => void
  setPresentationSalt: (salt: string) => void
  markCloudSynced: () => void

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

const useWishBloomStore = create<WishBloomStore>()(
  persist(
    (set, get) => ({
      // Initial state
      currentStep: 1,
      recipientName: '',
      age: null,
      creativeAgeDescription: '',
      introMessage: '',
      createdBy: { id: '', name: '', email: '', contributionCount: 1 },
      memories: [],
      messages: [],
      celebrationWishPhrases: [...defaultPhrases],
      presentationSalt: createDraftPresentationSalt(),
      localChangesPendingSync: false,
      isDirtyForCloudSync: false,
      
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
        set({ recipientName: name, localChangesPendingSync: true, isDirtyForCloudSync: true }),
      setAge: (age) =>
        set({ age, localChangesPendingSync: true, isDirtyForCloudSync: true }),
      setCreativeAgeDescription: (desc) =>
        set({
          creativeAgeDescription: desc,
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        }),
      setIntroMessage: (msg) =>
        set({ introMessage: msg, localChangesPendingSync: true, isDirtyForCloudSync: true }),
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
        })),

      // Memory actions
      addMemory: (memory) => {
        set((state) => ({
          memories: [...state.memories, { ...memory, id: memory.id || nanoid(8) }],
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        }))
        setTimeout(() => get().validateStep2(), 0)
      },

      updateMemory: (id, updates) =>
        set((state) => ({
          memories: state.memories.map((mem) => (mem.id === id ? { ...mem, ...updates } : mem)),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        })),

      deleteMemory: (id) => {
        set((state) => ({
          memories: state.memories.filter((mem) => mem.id !== id),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        }))
        setTimeout(() => get().validateStep2(), 0)
      },

      // Message actions
      addMessage: (message) => {
        set((state) => ({
          messages: [...state.messages, { ...message, id: message.id || nanoid(8) }],
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        }))
        setTimeout(() => get().validateStep3(), 0)
      },

      updateMessage: (id, updates) =>
        set((state) => ({
          messages: state.messages.map((msg) => (msg.id === id ? { ...msg, ...updates } : msg)),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        })),

      deleteMessage: (id) => {
        set((state) => ({
          messages: state.messages.filter((msg) => msg.id !== id),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        }))
        setTimeout(() => get().validateStep3(), 0)
      },

      // Celebration phrases actions
      setCelebrationWishPhrases: (phrases) =>
        set({
          celebrationWishPhrases: phrases,
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        }),
      addWishPhrase: (phrase) =>
        set((state) => ({
          celebrationWishPhrases: [...state.celebrationWishPhrases, phrase],
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        })),
      removeWishPhrase: (index) =>
        set((state) => ({
          celebrationWishPhrases: state.celebrationWishPhrases.filter((_, i) => i !== index),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        })),
      updateWishPhrase: (index, phrase) =>
        set((state) => ({
          celebrationWishPhrases: state.celebrationWishPhrases.map((p, i) =>
            i === index ? phrase : p
          ),
          localChangesPendingSync: true,
          isDirtyForCloudSync: true,
        })),

      setSessionPublishInitiated: (value) => set({ sessionPublishInitiated: value }),
      bumpDraftGeneration: () =>
        set((state) => ({ draftGeneration: state.draftGeneration + 1 })),
      setPresentationSalt: (salt) =>
        set({ presentationSalt: salt || createDraftPresentationSalt() }),
      markCloudSynced: () =>
        set({ localChangesPendingSync: false, isDirtyForCloudSync: false }),

      // Reset — clears everything including the session flag
      resetStore: () =>
        set((state) => ({
          currentStep: 1,
          recipientName: '',
          age: null,
          creativeAgeDescription: '',
          introMessage: '',
          createdBy: { id: '', name: '', email: '', contributionCount: 1 },
          memories: [],
          messages: [],
          celebrationWishPhrases: [...defaultPhrases],
          presentationSalt: createDraftPresentationSalt(),
          localChangesPendingSync: false,
          isDirtyForCloudSync: false,
          validationState: {
            step1Valid: false,
            step2Valid: false,
            step3Valid: false,
            step4Valid: true,
          },
          sessionPublishInitiated: false,
          draftGeneration: state.draftGeneration + 1,
        })),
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