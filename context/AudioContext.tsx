'use client'

import { createContext, useContext, useState, useRef, useEffect, ReactNode } from 'react'

interface AudioContextType {
  isMusicPlaying: boolean
  volume: number
  toggleMusic: () => void
  playSound: (soundName: 'candle-blow' | 'confetti-pop' | 'success-chime' | 'paper-rustle') => void
  setVolume: (volume: number) => void
  audioReady: boolean
}

const AudioContext = createContext<AudioContextType | null>(null)

interface AudioProviderProps {
  children: ReactNode
}

/**
 * Audio Context Provider
 * Lazy-loads audio after page interactive
 */
export function AudioProvider({ children }: AudioProviderProps) {
  const [isMusicPlaying, setIsMusicPlaying] = useState(false)
  const [volume, setVolumeState] = useState(0.08)
  const [audioReady, setAudioReady] = useState(false)
  
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const soundsRef = useRef<Record<string, HTMLAudioElement>>({})

  // Lazy-load audio after page is interactive
  useEffect(() => {
    if (typeof window === 'undefined') return

    const loadAudio = () => {
      // Create audio element for background music
      const audio = new Audio('/audio/background-music.mp3')
      audio.loop = true
      audio.volume = volume
      audio.preload = 'none'
      
      audioRef.current = audio

      // Handle loading errors gracefully
      const handleError = () => {
        // Silently continue without audio (expected in dev/test environments)
      }
      audio.addEventListener('error', handleError)

      // Configure sound effects to load lazily on first playback rather than initial render
      const soundConfig: Record<string, string> = {
        'candle-blow': 'wav',
        'confetti-pop': 'wav',
        'success-chime': 'mp3',
        'paper-rustle': 'mp3', // New sound
      }

      const loadedSounds: Record<string, HTMLAudioElement> = {}
      Object.entries(soundConfig).forEach(([name, ext]) => {
        const soundAudio = new Audio(`/audio/${name}.${ext}`)
        soundAudio.preload = 'none'
        soundAudio.volume = name === 'paper-rustle' ? 0.3 : 0.7 // Paper rustle is subtle
        soundAudio.addEventListener('error', () => {
          // Silently continue without this sound (expected in dev/test environments)
        })
        loadedSounds[name] = soundAudio
      })
      soundsRef.current = loadedSounds

      setAudioReady(true)

      return () => {
        audio.removeEventListener('error', handleError)
      }
    }

    // Load audio AFTER page is fully interactive
    if (document.readyState === 'complete') {
      loadAudio()
    } else {
      window.addEventListener('load', loadAudio)
      return () => window.removeEventListener('load', loadAudio)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps -- mount-only: volume is only used for initial Audio creation; subsequent changes are handled below

  // Sync volume to existing audio elements when it changes (no re-creation)
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = volume
    }
    // Also sync sound effects volume
    if (soundsRef.current) {
      Object.values(soundsRef.current).forEach((audio) => {
        if (audio) audio.volume = audio === soundsRef.current['paper-rustle'] ? Math.min(volume * 3.75, 0.3) : Math.min(volume * 8.75, 0.7)
      })
    }
  }, [volume])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause()
        audioRef.current.currentTime = 0
        audioRef.current.src = ''
        audioRef.current.load()
      }

      Object.values(soundsRef.current).forEach(soundAudio => {
        soundAudio.pause()
        soundAudio.currentTime = 0
        soundAudio.src = ''
        soundAudio.load()
      })

      audioRef.current = null
      soundsRef.current = {}
    }
  }, [])

  const toggleMusic = () => {
    if (!audioRef.current || !audioReady) return

    if (isMusicPlaying) {
      audioRef.current.pause()
      setIsMusicPlaying(false)
    } else {
      if (audioRef.current.preload === 'none') {
        audioRef.current.preload = 'auto'
        audioRef.current.load()
      }
      
      audioRef.current.play()
        .then(() => setIsMusicPlaying(true))
        .catch(() => {
          // Silently fail - autoplay is often blocked by browsers
        })
    }
  }

  const playSound = (soundName: 'candle-blow' | 'confetti-pop' | 'success-chime' | 'paper-rustle') => {
    if (!audioReady) return

    const soundEffect = soundsRef.current[soundName]
    if (soundEffect) {
      if (soundEffect.preload === 'none') {
        soundEffect.preload = 'auto'
      }
      soundEffect.currentTime = 0
      soundEffect.play().catch(() => {
        // Silently fail - sound may be blocked or unavailable
      })
    }
  }

  const updateVolume = (newVolume: number) => {
    const clampedVolume = Math.max(0, Math.min(1, newVolume))
    setVolumeState(clampedVolume)
  }

  return (
    <AudioContext.Provider value={{ 
      isMusicPlaying, 
      volume, 
      toggleMusic, 
      playSound, 
      setVolume: updateVolume,
      audioReady 
    }}>
      {children}
    </AudioContext.Provider>
  )
}

export function useAudio(): AudioContextType {
  const context = useContext(AudioContext)
  if (!context) {
    throw new Error('useAudio must be used within AudioProvider')
  }
  return context
}