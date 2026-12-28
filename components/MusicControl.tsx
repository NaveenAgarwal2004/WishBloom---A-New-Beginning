'use client'

import { Volume2, VolumeX } from 'lucide-react'
import { useAudio } from '@/context/AudioContext'

// No props interface needed - component has no props
export default function MusicControl() {
  const { isMusicPlaying, toggleMusic } = useAudio()

  return (
    <aside aria-label="Background music controls">
      <button
        type="button"
        className="fixed top-20 right-4 md:top-8 md:right-8 z-50 w-12 h-12 md:w-14 md:h-14 rounded-full bg-warmCream-200/90 backdrop-blur-sm border-2 border-fadedGold/40 shadow-medium flex items-center justify-center transition-transform duration-200 hover:scale-110 hover:rotate-6 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burntSienna focus-visible:ring-offset-2"
        onClick={toggleMusic}
        title={isMusicPlaying ? 'Music On' : 'Music Off'}
        aria-label={isMusicPlaying ? 'Pause background music' : 'Play background music'}
      >
        {isMusicPlaying ? (
          <Volume2 size={24} className="text-sepiaInk" aria-hidden="true" />
        ) : (
          <VolumeX size={24} className="text-warmCream-700" aria-hidden="true" />
        )}
      </button>
    </aside>
  )
}
