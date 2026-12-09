import FloralLoader from '@/components/FloralLoader'

/**
 * Loading state while fetching a shared WishBloom keepsake
 */
export default function WishBloomLoading() {
  return (
    <div
      className="min-h-screen bg-gradient-to-b from-warmCream-100 to-rosePetal/10 flex items-center justify-center animate-pulse"
      role="status"
      aria-live="polite"
    >
      <FloralLoader size={140} message="Loading your WishBloom..." />
    </div>
  )
}
