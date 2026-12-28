
import type { Metadata } from 'next'
import dynamic from 'next/dynamic'
import Footer from '@/components/Footer'
import MusicControl from '@/components/MusicControl'
import HomepageHero from '@/components/HomepageHero'
import { sampleWishBloom } from '@/lib/sampleData'
import { AudioProvider } from '@/context/AudioContext'

const Hero = dynamic(() => import('@/components/Hero'))
const IntroMessage = dynamic(() => import('@/components/IntroMessage'))
const MemoryGallery = dynamic(() => import('@/components/MemoryGallery'))
const MessagesSection = dynamic(() => import('@/components/MessagesSection'))
const CelebrationSection = dynamic(() => import('@/components/CelebrationSection'))
const HomepageFAQ = dynamic(() => import('@/components/HomepageFAQ'))

export const metadata: Metadata = {
  title: 'Free Birthday Memory Book Creator Online | WishBloom',
  description: 'The thoughtful virtual birthday gift for long-distance friends and loved ones. Create a collaborative birthday memory book with photos, heartfelt letters, and interactive microphone candle blowing. 100% free.',
  alternates: {
    canonical: 'https://wishblooms.in',
  },
}

/**
 * Main WishBloom View Page
 * Displays the complete birthday memory experience
 */
export default function App() {
  const organizationJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    'name': 'WishBloom',
    'url': 'https://wishblooms.in',
    'logo': 'https://wishblooms.in/wishbloom-logo-transparent.png',
    'description': 'Create a free collaborative birthday memory book online. Collect photos and heartfelt messages from friends and family in a pressed flower digital scrapbook.',
    'foundingDate': '2025-08-01',
    'founder': {
      '@type': 'Person',
      'name': 'Naveen Agarwal',
      'url': 'https://github.com/NaveenAgarwal2004',
    },
    'sameAs': [
      'https://www.instagram.com/wishblooms.in',
      'https://www.facebook.com/profile.php?id=61592338235105',
      'https://github.com/NaveenAgarwal2004/WishBloom---A-New-Beginning',
    ],
  }

  const webAppJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    'name': 'WishBloom',
    'url': 'https://wishblooms.in',
    'applicationCategory': 'LifestyleApplication',
    'operatingSystem': 'Web',
    'datePublished': '2025-08-01',
    'dateModified': '2026-11-22',
    'offers': {
      '@type': 'Offer',
      'price': '0',
      'priceCurrency': 'INR',
    },
    'description': 'The thoughtful virtual birthday gift for long-distance friends and loved ones. Create a collaborative birthday memory book with photos, letters, and interactive microphone candle blowing. Free, private, and no app required.',
    'featureList': [
      'collaborative memory books',
      'photo uploads',
      'microphone candle blowing',
      'pressed flower aesthetic',
      'shareable link',
      'no signup to view',
    ],
    'creator': {
      '@type': 'Person',
      'name': 'Naveen Agarwal',
      'url': 'https://github.com/NaveenAgarwal2004',
    },
    'sameAs': [
      'https://www.instagram.com/wishblooms.in',
      'https://www.facebook.com/profile.php?id=61592338235105',
    ],
  }

  const faqJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    'mainEntity': [
      {
        '@type': 'Question',
        'name': 'What is WishBloom?',
        'acceptedAnswer': {
          '@type': 'Answer',
          'text': 'WishBloom is a free online birthday memory book creator. It allows you to gather memories, photos, letters, and wishes from friends and family to create a beautiful, interactive digital scrapbook with a pressed flower aesthetic.',
        },
      },
      {
        '@type': 'Question',
        'name': 'Is WishBloom free?',
        'acceptedAnswer': {
          '@type': 'Answer',
          'text': 'Yes, WishBloom is 100% free to use. There are no paid plans, hidden charges, or premium features locked behind paywalls. You can create, edit, and share memory books without spending a cent.',
        },
      },
      {
        '@type': 'Question',
        'name': 'How do friends add their memories?',
        'acceptedAnswer': {
          '@type': 'Answer',
          'text': 'When you create a WishBloom, you can share a contributor link with friends. They can write letters, upload photos, share memories, and add birthday wishes directly to the scrapbook, all without needing to register or download an app.',
        },
      },
      {
        '@type': 'Question',
        'name': 'Do viewers need an account to see a WishBloom?',
        'acceptedAnswer': {
          '@type': 'Answer',
          'text': 'No, viewers and birthday recipients do not need an account or sign up to view a WishBloom. Simply open the shared link on any phone or desktop browser to enjoy the interactive scrapbook.',
        },
      },
      {
        '@type': 'Question',
        'name': 'What is the candle-blowing feature?',
        'acceptedAnswer': {
          '@type': 'Answer',
          'text': 'WishBloom includes a unique, microphone-based interactive candle blowing feature. The birthday recipient can blow into their device microphone to extinguish the digital candles on their birthday cake, or press a manual blow button.',
        },
      },
      {
        '@type': 'Question',
        'name': 'How is WishBloom different from Kudoboard?',
        'acceptedAnswer': {
          '@type': 'Answer',
          'text': 'Unlike Kudoboard, which has a very limited free tier and requires payment for larger boards, WishBloom is completely free with no limits on contributors or posts. WishBloom also features a premium \'Pressed & Preserved\' botanical flower aesthetic and interactive candle blowing, making the birthday surprise truly memorable.',
        },
      },
    ],
  }

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(webAppJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }}
      />

      {/*
        AudioProvider is scoped here so audio only loads on the homepage demo,
        not on blog, about, create, or any other page.
      */}
      <AudioProvider>
        <MusicControl />

        <main id="main-content" tabIndex={-1} className="min-h-screen bg-warmCream-100 pt-16 pb-bottom-nav md:pb-0 focus:outline-none">
          <HomepageHero />
          
          <div
            id="demo-section"
            className="border-t border-warmCream-200"
            style={{ contentVisibility: 'auto', containIntrinsicSize: '0 4000px' }}
          >
            <div className="bg-warmCream-200/50 py-6 text-center border-b border-warmCream-300">
              <p className="text-body-lg font-heading italic text-sepiaInk">
                Below is a live interactive preview of a WishBloom birthday scrapbook
              </p>
            </div>
            
            <Hero
              recipientName={sampleWishBloom.recipientName}
              age={sampleWishBloom.age}
              creativeAgeDescription={sampleWishBloom.creativeAgeDescription}
            />

            <IntroMessage message={sampleWishBloom.introMessage} />

            <MemoryGallery memories={sampleWishBloom.memories} />

            <MessagesSection messages={sampleWishBloom.messages} />

            <CelebrationSection
              age={sampleWishBloom.age}
              celebrationWishPhrases={sampleWishBloom.celebrationWishPhrases}
              contributors={sampleWishBloom.contributors}
            />
          </div>

          <HomepageFAQ />
        </main>

        <Footer
          contributors={sampleWishBloom.contributors}
          createdDate={sampleWishBloom.createdDate}
        />
      </AudioProvider>
    </>
  )
}