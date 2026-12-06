'use client'

import { ArrowLeft } from 'lucide-react'
import useWishBloomStore from '@/store/useWishBloomStore'
import Hero from '@/components/Hero'
import IntroMessage from '@/components/IntroMessage'
import MemoryGallery from '@/components/MemoryGallery'
import MessagesSection from '@/components/MessagesSection'
import DownloadButton from '@/components/pdf/DownloadButton'

export default function Step5Preview() {
  const store = useWishBloomStore()

  // Create a plain data object for PDF preview (DTO without Mongoose Document methods)
  const previewWishBloom = {
    recipientName: store.recipientName,
    // ✅ FIX: Coalesce null to undefined for TypeScript optional type compatibility
    age: store.age ?? undefined,
    creativeAgeDescription: store.creativeAgeDescription,
    introMessage: store.introMessage,
    memories: store.memories,
    messages: store.messages,
    createdBy: store.createdBy,
    createdDate: new Date(),
    celebrationWishPhrases: store.celebrationWishPhrases || [],
    guestbook: [],
    viewCount: 0,
    isArchived: false,
  }

  return (
    <div className="max-w-7xl mx-auto">
      <div className="text-center mb-8">
        <h2 className="text-h2 font-heading font-bold text-sepiaInk mb-4">
          Preview Your WishBloom
        </h2>
        <p className="text-body text-warmCream-700">
          Review everything before publishing
        </p>
      </div>

      {/* Preview */}
      <div className="bg-warmCream-100 rounded-2xl overflow-hidden shadow-dramatic mb-8">
        <Hero
          recipientName={store.recipientName}
          age={store.age || undefined}
          creativeAgeDescription={store.creativeAgeDescription}
        />
        <IntroMessage message={store.introMessage} />
        <MemoryGallery memories={store.memories} />
        <MessagesSection messages={store.messages} />
      </div>

      <div className="flex flex-col sm:flex-row justify-between items-center gap-4">
        <button
          onClick={() => store.previousStep()}
          type="button"
          className="px-8 py-4 bg-warmCream-300 text-warmCream-800 rounded-xl text-h6 font-heading font-semibold hover:bg-warmCream-400 transition-all flex items-center gap-2 scroll-mb-56 md:scroll-mb-40 scroll-mt-24"
        >
          <ArrowLeft size={20} /> Back
        </button>
        
        <div className="flex flex-col sm:flex-row gap-3">
          {/* PDF Download Button */}
          <DownloadButton
            wishbloom={previewWishBloom}
            variant="secondary"
            size="lg"
            label="Preview as PDF"
            className="px-6 py-4 text-h6 font-heading font-semibold scroll-mb-56 md:scroll-mb-40 scroll-mt-24"
          />
          
          {/* Publish Button */}
          <button
            onClick={() => {
              // Mark this publish as intentionally initiated from Step5.
              // Step6's useEffect checks this flag before auto-publishing.
              store.setSessionPublishInitiated(true)
              store.nextStep()
            }}
            type="button"
            className="px-12 py-6 bg-burntSienna text-warmCream-50 rounded-2xl text-h5 font-heading font-bold shadow-dramatic hover:bg-burntSienna/90 hover:shadow-colored-gold transition-all scroll-mb-56 md:scroll-mb-40 scroll-mt-24"
          >
            Publish WishBloom ✨
          </button>
        </div>
      </div>
    </div>
  )
}