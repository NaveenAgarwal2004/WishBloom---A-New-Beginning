import { getServerSession } from 'next-auth/next'
import { redirect } from 'next/navigation'
import { authOptions } from '@/lib/auth'
import { isTrustedAdminSession } from '@/lib/admin-identity'
import dbConnect from '@/lib/mongodb'
import {
  buildDashboardOwnerFilter,
  resolveSessionOwnershipState,
} from '@/lib/ownership'
import { serializeDashboardWishBloom } from '@/lib/wishbloom-serializer'
import WishBloom from '@/models/WishBloom'
import DashboardClient from './DashboardClient'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * ✅ Part 4: Creator Dashboard
 * React Server Component - Fetches user's WishBlooms server-side
 */
export default async function DashboardPage() {
  // Get user session
  const session = await getServerSession(authOptions)
  const authState = resolveSessionOwnershipState(session)

  if (authState.status === 'unavailable') {
    return (
      <main id="main-content" className="min-h-screen bg-warmCream-100 pt-24 px-4">
        <div className="max-w-lg mx-auto rounded-2xl border border-warmCream-300 bg-white p-8 text-center shadow-sm">
          <h1 className="font-heading text-h4 font-bold text-sepiaInk mb-3">
            Session Verification Temporarily Unavailable
          </h1>
          <p className="font-body text-body text-warmCream-700 mb-6">
            We could not verify your active session with the authentication store. No dashboard data was loaded. Please refresh in a moment or sign in again.
          </p>
        </div>
      </main>
    )
  }

  if (authState.status === 'revoked') {
    redirect('/auth/signin?error=SessionRevoked&callbackUrl=/dashboard')
  }

  if (authState.status === 'ambiguous') {
    redirect('/auth/signin?error=SessionRenewalRequired&callbackUrl=/dashboard')
  }

  if (authState.status !== 'authenticated' || !session?.user) {
    redirect('/api/auth/signin?callbackUrl=/dashboard')
  }

  const owner = authState.owner
  const isBlogAdmin = isTrustedAdminSession(session)

  // Connect to database
  await dbConnect()

  // Fetch WishBlooms matching verified server-side ownership or legacy dashboard attribution
  const ownerFilter = buildDashboardOwnerFilter(owner)
  const blooms = await WishBloom.find(ownerFilter)
    .sort({ createdDate: -1 })
    .lean()
    .exec()

  // Serialize using strict DTO so internal secrets/emails/ownership tokens stay server-side
  const serializedBlooms = blooms.map((bloom) =>
    serializeDashboardWishBloom(bloom, owner.ownerKey)
  )

  return (
    <div className="min-h-screen bg-gradient-to-b from-warmCream-100 to-rosePetal/10 pt-16">
      <DashboardClient
        blooms={serializedBlooms}
        userName={session.user.name || 'User'}
        userEmail={session.user.email || ''}
        isBlogAdmin={isBlogAdmin}
      />
    </div>
  )
}
