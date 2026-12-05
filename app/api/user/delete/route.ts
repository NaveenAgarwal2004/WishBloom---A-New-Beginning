import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth/next'
import mongoose from 'mongoose'
import { authOptions } from '@/lib/auth'
import dbConnect from '@/lib/mongodb'
import User from '@/models/User'
import Draft from '@/models/Draft'
import WishBloom from '@/models/WishBloom'
import { withRateLimit, rateLimiters } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { DeleteAccountSchema, buildUserIdentifiers } from '@/lib/user-deletion'

interface SessionUserWithId {
  id?: string
  name?: string | null
  email?: string | null
}

/**
 * Scrub the deleted user's personal email from contributor credits across
 * any remaining WishBlooms so no PII remains in public keepsake documents.
 */
async function scrubContributorEmailAcrossWishBlooms(email: string): Promise<void> {
  await Promise.all([
    WishBloom.updateMany(
      { 'contributors.email': email },
      { $unset: { 'contributors.$[elem].email': '' } },
      { arrayFilters: [{ 'elem.email': email }] }
    ),
    WishBloom.updateMany(
      { 'memories.contributor.email': email },
      { $unset: { 'memories.$[elem].contributor.email': '' } },
      { arrayFilters: [{ 'elem.contributor.email': email }] }
    ),
    WishBloom.updateMany(
      { 'messages.contributor.email': email },
      { $unset: { 'messages.$[elem].contributor.email': '' } },
      { arrayFilters: [{ 'elem.contributor.email': email }] }
    ),
  ])
}

/**
 * DELETE /api/user/delete
 * Self-serve GDPR account and personal data erasure endpoint.
 */
export async function DELETE(request: Request) {
  return withRateLimit(
    request,
    async () => {
      try {
        const session = await getServerSession(authOptions)
        const sessionUser = session?.user as SessionUserWithId | undefined

        if (!sessionUser?.email) {
          return NextResponse.json(
            { success: false, error: 'Authentication required' },
            { status: 401 }
          )
        }

        let rawBody: unknown
        try {
          rawBody = await request.json()
        } catch {
          return NextResponse.json(
            { success: false, error: 'Invalid JSON request body' },
            { status: 400 }
          )
        }

        const validation = DeleteAccountSchema.safeParse(rawBody)
        if (!validation.success) {
          return NextResponse.json(
            {
              success: false,
              error: validation.error.errors[0]?.message || 'Validation failed',
              details: validation.error.flatten().fieldErrors,
            },
            { status: 400 }
          )
        }

        const { deleteWishBlooms } = validation.data

        await dbConnect()

        const normalizedEmail = sessionUser.email.trim().toLowerCase()
        const userDoc = await User.findOne({ email: normalizedEmail })
          .select('_id email')
          .lean<{ _id: mongoose.Types.ObjectId; email: string }>()

        const { email, stringIds, objectIds } = buildUserIdentifiers({
          email: normalizedEmail,
          sessionUserId: sessionUser.id,
          dbUserId: userDoc?._id,
        })

        // 1. Delete all unpublished drafts authored by this user
        const draftResult = await Draft.deleteMany({
          userId: { $in: stringIds },
        })

        // 2. Delete or anonymize published WishBlooms owned by this user
        const ownedWishBloomFilter = {
          $or: [
            { 'createdBy.id': { $in: stringIds } },
            { 'createdBy.email': email },
          ],
        }

        let deletedWishBlooms = 0
        let anonymizedWishBlooms = 0

        if (deleteWishBlooms) {
          const bloomDeleteResult = await WishBloom.deleteMany(ownedWishBloomFilter)
          deletedWishBlooms = bloomDeleteResult.deletedCount ?? 0
        } else {
          const bloomAnonymizeResult = await WishBloom.updateMany(
            ownedWishBloomFilter,
            {
              $set: {
                'createdBy.id': 'deleted-user',
                'createdBy.name': 'A Former Member',
              },
              $unset: {
                'createdBy.email': '',
              },
            }
          )
          anonymizedWishBlooms = bloomAnonymizeResult.modifiedCount ?? 0
        }

        // 3. Scrub residual email credits from any remaining books
        await scrubContributorEmailAcrossWishBlooms(email)

        // 4. Clean up NextAuth MongoDBAdapter collections (accounts & sessions)
        const db = mongoose.connection.db
        if (db && objectIds.length > 0) {
          await Promise.all([
            db.collection('accounts').deleteMany({ userId: { $in: objectIds } }),
            db.collection('sessions').deleteMany({ userId: { $in: objectIds } }),
          ])
        }

        // 5. Delete User record last so transient failures remain recoverable by user
        const userDeleteConditions: Record<string, unknown>[] = [{ email }]
        if (objectIds.length > 0) {
          userDeleteConditions.push({ _id: { $in: objectIds } })
        }
        await User.deleteMany({ $or: userDeleteConditions })

        logger.info('Self-serve account deletion completed', {
          deletedDrafts: draftResult.deletedCount ?? 0,
          deletedWishBlooms,
          anonymizedWishBlooms,
          deleteWishBloomsRequested: deleteWishBlooms,
        })

        return NextResponse.json(
          {
            success: true,
            message: 'Your account and personal data have been permanently deleted.',
            summary: {
              deletedDrafts: draftResult.deletedCount ?? 0,
              deletedWishBlooms,
              anonymizedWishBlooms,
            },
          },
          { status: 200 }
        )
      } catch (error) {
        logger.error('Failed to delete user account', error)
        return NextResponse.json(
          {
            success: false,
            error: 'Failed to delete account. Please try again or contact support.',
          },
          { status: 500 }
        )
      }
    },
    rateLimiters.authenticated
  )
}
