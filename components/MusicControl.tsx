'use client'

import { motion } from 'framer-motion'
import { Volume2, VolumeX } from 'lucide-react'
import { useAudio } from '@/context/AudioContext'

// No props interface needed - component has no props
export default function MusicControl() {
  const { isMusicPlaying, toggleMusic } = useAudio()

  return (
    <aside aria-label="Background music controls">
      <motion.button
        className="fixed top-20 right-4 md:top-8 md:right-8 z-50 w-12 h-12 md:w-14 md:h-14 rounded-full bg-warmCream-200/90 backdrop-blur-sm border-2 border-fadedGold/40 shadow-medium flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burntSienna focus-visible:ring-offset-2"
        whileHover={{ scale: 1.1, rotate: 5 }}
        whileTap={{ scale: 0.95 }}
        onClick={toggleMusic}
        title={isMusicPlaying ? 'Music On' : 'Music Off'}
        aria-label={isMusicPlaying ? 'Pause background music' : 'Play background music'}
      >
        <motion.div
          key={isMusicPlaying ? 'on' : 'off'}
          initial={{ scale: 0, rotate: 180 }}
          animate={{ scale: 1, rotate: 0 }}
          exit={{ scale: 0, rotate: -180 }}
          transition={{ duration: 0.3 }}
        >
          {isMusicPlaying ? (
            <Volume2 size={24} className="text-sepiaInk" aria-hidden="true" />
          ) : (
            <VolumeX size={24} className="text-warmCream-700" aria-hidden="true" />
          )}
        </motion.div>
      </motion.button>
    </aside>
  )
}
