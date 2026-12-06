'use client'

import Hero from '@/components/Hero'
import IntroMessage from '@/components/IntroMessage'
import MemoryGallery from '@/components/MemoryGallery'
import MessagesSection from '@/components/MessagesSection'
import CelebrationSection from '@/components/CelebrationSection'
import GuestbookSection from '@/components/GuestbookSection'
import Footer from '@/components/Footer'
import MusicControl from '@/components/MusicControl'
import DownloadButton from '@/components/pdf/DownloadButton'
import type { PublicContributorDTO, PublicWishBloomDTO } from '@/lib/wishbloom-serializer'

interface WishBloomViewProps {
  wishbloom: PublicWishBloomDTO
}

/**
 * Client component for viewing a WishBloom using strictly sanitized public DTOs
 */
export default function WishBloomView({ wishbloom }: WishBloomViewProps) {
  if (!wishbloom) {
    return (
      <main id="main-content" tabIndex={-1} className="min-h-screen bg-warmCream-100 flex items-center justify-center focus:outline-none">
        <div className="text-center">
          <h1 className="text-h2 font-heading font-bold text-sepiaInk mb-4">
            WishBloom Not Found
          </h1>
          <p className="text-body text-warmCream-700">
            This WishBloom may have been removed or doesn&apos;t exist.
          </p>
        </div>
      </main>
    )
  }

  // Deduplicate display contributors from public presentation attributes
  const contributorMap = new Map<string, PublicContributorDTO>()

  if (wishbloom.createdBy) {
    contributorMap.set(wishbloom.createdBy.id, wishbloom.createdBy)
  }

  wishbloom.memories?.forEach((mem) => {
    if (mem.contributor && mem.contributor.id) {
      contributorMap.set(mem.contributor.id, mem.contributor)
    }
  })

  wishbloom.messages?.forEach((msg) => {
    if (msg.contributor && msg.contributor.id) {
      contributorMap.set(msg.contributor.id, msg.contributor)
    }
  })

  const contributors = Array.from(contributorMap.values())

  return (
    <>
      <MusicControl />

      <main id="main-content" tabIndex={-1} className="min-h-screen bg-warmCream-100 focus:outline-none">
        <Hero
          recipientName={wishbloom.recipientName || 'Friend'}
          age={wishbloom.age}
          creativeAgeDescription={wishbloom.creativeAgeDescription}
        />

        {wishbloom.introMessage && <IntroMessage message={wishbloom.introMessage} />}

        {wishbloom.memories && wishbloom.memories.length > 0 && (
          <MemoryGallery memories={wishbloom.memories} />
        )}

        {wishbloom.messages && wishbloom.messages.length > 0 && (
          <MessagesSection messages={wishbloom.messages} />
        )}

        <CelebrationSection
          age={wishbloom.age || 25}
          celebrationWishPhrases={wishbloom.celebrationWishPhrases || []}
          contributors={contributors}
        />

        {/* Phase 4.2: Guestbook Section */}
        <GuestbookSection wishbloomId={wishbloom.uniqueUrl} />

        {/* Phase 4.3: Download as PDF Section */}
        <section className="py-16 px-4 bg-warmCream-50 border-t-2 border-warmCream-200">
          <div className="max-w-3xl mx-auto text-center">
            <h3 className="text-h4 font-heading font-bold text-sepiaInk mb-4">
              Keep This Memory Forever 🌸
            </h3>
            <p className="text-body text-warmCream-700 mb-6">
              Download this WishBloom as a beautiful PDF to print, share, or keep as a digital heirloom.
            </p>
            <DownloadButton
              wishbloom={wishbloom}
              variant="default"
              size="lg"
              label="Download Heirloom PDF"
              className="px-8 py-6 bg-burntSienna text-warmCream-50 text-h6 font-heading font-bold shadow-dramatic hover:bg-burntSienna/90 hover:shadow-colored-gold transition-all"
            />
          </div>
        </section>
      </main>

      <Footer
        contributors={contributors}
        createdDate={wishbloom.createdDate || new Date().toISOString()}
      />
    </>
  )
}
