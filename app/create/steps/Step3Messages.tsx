'use client'

import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { ArrowRight, ArrowLeft, Plus, Trash2, Sparkles, Mic } from 'lucide-react'
import { nanoid } from 'nanoid'
import useWishBloomStore from '@/store/useWishBloomStore'
import { MessageSchema } from '@/schemas/wishbloom.schema'
import { VALIDATION_LIMITS, MESSAGE_TYPES } from '@/config/constants'
import { useSoundEffects } from '@/hooks/useSoundEffects'
import AIPoetModal from '@/components/ai/AIPoetModal'
import AudioRecorder from '@/components/audio/AudioRecorder'
import type { IMessage } from '@/models/WishBloom'
import type { z } from 'zod'

type MessageFormData = z.infer<typeof MessageSchema>

export default function Step3Messages() {
  const store = useWishBloomStore()
  const { play } = useSoundEffects()
  
  // Phase 5: AI and Audio states
  const [isAIModalOpen, setIsAIModalOpen] = useState(false)
  const [showAudioRecorder, setShowAudioRecorder] = useState(false)
  const [currentAudioUrl, setCurrentAudioUrl] = useState<string>('')

  const {
    register,
    handleSubmit,
    formState: { errors },
    reset,
    watch,
    setValue,
    getValues,
  } = useForm<MessageFormData>({
    resolver: zodResolver(MessageSchema),
    mode: 'onBlur',
    defaultValues: {
      type: 'letter',
      greeting: '',
      content: '',
      closing: '',
      signature: '', // ✅ Set default
      title: '',
      postscript: '',
      audioUrl: '', // Phase 5: Audio URL
      contributor: { 
        id: undefined,
        name: '', 
        email: '',
        contributionCount: 1
      },
      date: new Date().toISOString().split('T')[0], // ✅ Set default date
    },
  })

  const messageType = watch('type')
  const canProceed = store.messages.length >= VALIDATION_LIMITS.MESSAGES_MIN_REQUIRED

  // Shown when user clicks Next while the content field has unsaved text
  const [showUnsavedWarning, setShowUnsavedWarning] = useState(false)

  const handleNext = () => {
    // Check whether the user has typed content in the form but hasn't clicked
    // "Add Message". If yes, show a warning so they can decide what to do.
    // Uses getValues() — the correct react-hook-form API for imperative reads.
    const currentContent = getValues('content')
    if (currentContent && currentContent.trim().length > 0) {
      setShowUnsavedWarning(true)
      return
    }
    play('step-complete')
    store.nextStep()
  }

  // "Add it first" — runs the same submit path as clicking "Add Message",
  // including full Zod validation. If validation fails, form errors appear inline.
  const handleAddThenNext = () => {
    handleSubmit(onSubmit)()
    setShowUnsavedWarning(false)
  }

  // "Skip and continue" — user explicitly chooses to discard the in-progress form
  const handleDiscardAndNext = () => {
    setShowUnsavedWarning(false)
    play('step-complete')
    store.nextStep()
  }

  const onSubmit = (data: MessageFormData) => {
    // ✅ Ensure all required fields are set
    const message: IMessage = {
      ...data,
      id: nanoid(8),
      signature: data.signature || 'Anonymous', // Fallback
      date: data.date || new Date().toISOString().split('T')[0], // Fallback
      audioUrl: currentAudioUrl || undefined, // Phase 5: Add audio URL
      contributor: {
        id: data.contributor.id || nanoid(8),
        name: data.contributor.name || 'Anonymous',
        email: data.contributor.email || undefined,
        contributionCount: data.contributor.contributionCount || 1,
      },
      createdAt: new Date(),
    }

    store.addMessage(message)
    reset()
    // Reset Phase 5 states
    setCurrentAudioUrl('')
    setShowAudioRecorder(false)
  }

  // Phase 5: Handle AI text insertion
  const handleAIInsert = (text: string) => {
    setValue('content', text)
  }

  // Phase 5: Handle audio upload
  const handleAudioUploaded = (url: string) => {
    setCurrentAudioUrl(url)
  }

  // Phase 5: Handle audio removal
  const handleAudioRemoved = () => {
    setCurrentAudioUrl('')
  }

  return (
    <div className="max-w-5xl mx-auto">
      <h2 className="text-h2 font-heading font-bold text-sepiaInk mb-4">Add Messages</h2>
      <p className="text-body text-warmCream-700 mb-8">Write at least 1 heartfelt message</p>

      {/* Message Form */}
      <form onSubmit={handleSubmit(onSubmit)} className="bg-warmCream-50 rounded-xl p-8 border-2 border-warmCream-300 mb-8">
        <div className="space-y-6">
          <fieldset>
            <legend className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
              Message Type
            </legend>
            <div className="flex gap-4">
              {MESSAGE_TYPES.map((type) => (
                <label key={type} className="flex items-center gap-2 cursor-pointer">
                  <input
                    {...register('type')}
                    type="radio"
                    value={type}
                    className="w-5 h-5"
                  />
                  <span className="text-body font-body capitalize">{type}</span>
                </label>
              ))}
            </div>
          </fieldset>

          {messageType === 'letter' && (
            <div>
              <label htmlFor="message-greeting" className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
                Greeting
              </label>
              <input
                {...register('greeting')}
                id="message-greeting"
                type="text"
                className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none scroll-mb-56 scroll-mt-24"
                placeholder="Dear Emma,"
              />
            </div>
          )}

          {messageType === 'poem' && (
            <div>
              <label htmlFor="poem-title" className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
                Poem Title (optional)
              </label>
              <input
                {...register('title')}
                id="poem-title"
                type="text"
                className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none scroll-mb-56 scroll-mt-24"
                placeholder="For Emma on Her 25th"
              />
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-2">
              <label htmlFor="message-content" className="text-body-sm font-body font-semibold text-sepiaInk">
                {messageType === 'letter' ? 'Message *' : 'Poem *'}
              </label>
              {/* Phase 5: AI Writer Button */}
              <button
                type="button"
                onClick={() => setIsAIModalOpen(true)}
                className="px-3 py-1.5 bg-deepPlum text-warmCream-50 rounded-lg text-caption font-body font-semibold hover:bg-deepPlum/90 transition-all flex items-center gap-1.5"
              >
                <Sparkles className="w-4 h-4" />
                AI Writer
              </button>
            </div>
            <textarea
              {...register('content')}
              id="message-content"
              maxLength={VALIDATION_LIMITS.MESSAGE_CONTENT_MAX}
              rows={10}
              className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none resize-none scroll-mb-56 scroll-mt-24"
              placeholder={messageType === 'letter' ? 'Write your heartfelt message...' : 'Write your poem (use line breaks)...'}
            />
            {errors.content && (
              <p className="text-caption text-red-700 mt-1">{errors.content.message}</p>
            )}
          </div>

          {messageType === 'letter' && (
            <>
              <div className="grid md:grid-cols-2 gap-6">
                <div>
                  <label htmlFor="message-closing" className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
                    Closing
                  </label>
                  <input
                    {...register('closing')}
                    id="message-closing"
                    type="text"
                    className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none scroll-mb-56 scroll-mt-24"
                    placeholder="With love,"
                  />
                </div>
                <div>
                  <label htmlFor="message-signature" className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
                    Signature *
                  </label>
                  <input
                    {...register('signature')}
                    id="message-signature"
                    type="text"
                    className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none scroll-mb-56 scroll-mt-24"
                    placeholder="Sarah"
                  />
                  {errors.signature && (
                    <p className="text-caption text-red-700 mt-1">{errors.signature.message}</p>
                  )}
                </div>
              </div>

              <div>
                <label htmlFor="message-postscript" className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
                  Postscript (optional)
                </label>
                <input
                  {...register('postscript')}
                  id="message-postscript"
                  type="text"
                  className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none scroll-mb-56 scroll-mt-24"
                  placeholder="P.S. - Can't wait to celebrate with you!"
                />
              </div>
            </>
          )}

          {messageType === 'poem' && (
            <div>
              <label htmlFor="message-signature-poem" className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
                Signature *
              </label>
              <input
                {...register('signature')}
                id="message-signature-poem"
                type="text"
                className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none scroll-mb-56 scroll-mt-24"
                placeholder="Sarah"
              />
              {errors.signature && (
                <p className="text-caption text-red-700 mt-1">{errors.signature.message}</p>
              )}
            </div>
          )}

          <div className="grid md:grid-cols-2 gap-6">
            <div>
              <label htmlFor="message-contributor-name" className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
                Contributor Name *
              </label>
              <input
                {...register('contributor.name')}
                id="message-contributor-name"
                type="text"
                className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none scroll-mb-56 scroll-mt-24"
                placeholder="Your name"
              />
              {errors.contributor?.name && (
                <p className="text-caption text-red-700 mt-1">{errors.contributor.name.message}</p>
              )}
            </div>
            <div>
              <label htmlFor="message-contributor-email" className="text-body-sm font-body font-semibold text-sepiaInk mb-2 block">
                Contributor Email (optional)
              </label>
              <input
                {...register('contributor.email')}
                id="message-contributor-email"
                type="email"
                className="w-full bg-white border-2 border-warmCream-300 focus:border-fadedGold rounded-lg px-4 py-3 text-body font-body outline-none scroll-mb-56 scroll-mt-24"
                placeholder="email@example.com"
              />
            </div>
          </div>

          {/* Phase 5: Voice Message Section */}
          <div className="border-t-2 border-warmCream-300 pt-6">
            <button
              type="button"
              onClick={() => setShowAudioRecorder(!showAudioRecorder)}
              className="px-4 py-2 bg-lavenderPress/20 text-deepPlum rounded-lg font-body text-body-sm font-semibold hover:bg-lavenderPress/30 transition-all flex items-center gap-2 mb-4"
            >
              <Mic className="w-4 h-4" />
              {showAudioRecorder ? 'Hide' : 'Add'} Voice Message (Optional)
            </button>

            {showAudioRecorder && (
              <AudioRecorder
                onAudioUploaded={handleAudioUploaded}
                existingAudioUrl={currentAudioUrl}
                onAudioRemoved={handleAudioRemoved}
              />
            )}
          </div>

          <button
            type="submit"
            className="px-6 py-3 bg-mossGreen text-warmCream-50 rounded-lg font-body font-semibold hover:shadow-colored-green transition-all flex items-center gap-2 scroll-mb-56 md:scroll-mb-40 scroll-mt-24"
          >
            <Plus size={20} /> Add Message
          </button>
        </div>
      </form>

      {/* Messages List */}
      {store.messages.length > 0 && (
        <div className="mb-8">
          <h3 className="text-h5 font-heading font-semibold text-sepiaInk mb-4">
            Added Messages ({store.messages.length})
          </h3>
          <div className="space-y-4">
            {store.messages.map((message) => (
              <div key={message.id} className="bg-warmCream-50 rounded-lg p-6 border-2 border-warmCream-300">
                <div className="flex justify-between items-start mb-3">
                  <h4 className="text-h6 font-heading font-semibold text-sepiaInk">
                    {message.type === 'letter' ? 'Letter' : message.title || 'Poem'}
                  </h4>
                  <button
                    onClick={() => store.deleteMessage(message.id)}
                    type="button"
                    className="px-3 py-1 bg-red-50 text-red-800 rounded font-body text-caption font-semibold hover:bg-red-100 transition-colors flex items-center gap-1"
                  >
                    <Trash2 size={14} /> Delete
                  </button>
                </div>
                <p className="text-body-sm text-warmCream-700 line-clamp-3 mb-2">{message.content}</p>
                <p className="text-caption text-burntSienna font-accent italic">— {message.signature}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {!canProceed && (
        <p className="text-body text-red-700 mb-4">Please add at least 1 message to continue</p>
      )}


      {/* Unsaved message warning — shown when user clicks Next with content in the form */}
      {showUnsavedWarning && (
        <div className="mb-4 p-4 bg-fadedGold/10 border-2 border-fadedGold rounded-xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <p className="text-body-sm font-body font-semibold text-sepiaInk">
            ⚠️ You have an unsaved message. Would you like to add it before continuing?
          </p>
          <div className="flex gap-3 shrink-0">
            <button
              type="button"
              onClick={handleAddThenNext}
              className="px-4 py-2 bg-mossGreen text-warmCream-50 rounded-lg text-body-sm font-body font-semibold hover:shadow-colored-green transition-all"
            >
              Add it first
            </button>
            <button
              type="button"
              onClick={handleDiscardAndNext}
              className="px-4 py-2 bg-warmCream-300 text-warmCream-800 rounded-lg text-body-sm font-body font-semibold hover:bg-warmCream-400 transition-all"
            >
              Skip and continue
            </button>
          </div>
        </div>
      )}

      <div className="flex justify-between">
        <button
          onClick={() => store.previousStep()}
          type="button"
          className="px-8 py-4 bg-warmCream-300 text-warmCream-800 rounded-xl text-h6 font-heading font-semibold hover:bg-warmCream-400 transition-all flex items-center gap-2 scroll-mb-56 md:scroll-mb-40 scroll-mt-24"
        >
          <ArrowLeft size={20} /> Back
        </button>
        <button
          onClick={handleNext}
          disabled={!canProceed}
          type="button"
          className="px-8 py-4 bg-burntSienna text-warmCream-50 rounded-xl text-h6 font-heading font-semibold disabled:opacity-50 disabled:cursor-not-allowed hover:shadow-colored-gold transition-all flex items-center gap-2 scroll-mb-56 md:scroll-mb-40 scroll-mt-24"
        >
          Next <ArrowRight size={20} />
        </button>
      </div>


      {/* Phase 5: AI Poet Modal */}
      <AIPoetModal
        isOpen={isAIModalOpen}
        onClose={() => setIsAIModalOpen(false)}
        onInsert={handleAIInsert}
        recipientName={store.recipientName}
      />
    </div>
  )
}