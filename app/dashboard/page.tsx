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

  if (!session || !session.user) {
    redirect('/api/auth/signin?callbackUrl=/dashboard')
  }

  const authState = resolveSessionOwnershipState(session)
  if (authState.status !== 'authenticated') {
    redirect('/auth/signin?error=SessionRenewalRequired&callbackUrl=/dashboard')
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
