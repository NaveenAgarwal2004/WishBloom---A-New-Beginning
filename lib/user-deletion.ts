import mongoose from 'mongoose'
import { z } from 'zod'

export const DeleteAccountSchema = z.object({
  confirmation: z.literal('DELETE', {
    errorMap: () => ({ message: 'Please type DELETE to confirm account deletion' }),
  }),
  deleteWishBlooms: z.boolean().default(true),
})

export type DeleteAccountInput = z.infer<typeof DeleteAccountSchema>

export interface ResolvedUserIdentifiers {
  email: string
  stringIds: string[]
  objectIds: mongoose.Types.ObjectId[]
}

/**
 * Collect normalized email, string IDs, and valid Mongo ObjectIds for a user
 * across NextAuth JWT, MongoDBAdapter accounts, Drafts, and WishBlooms.
 */
export function buildUserIdentifiers(params: {
  email: string
  sessionUserId?: string | null
  dbUserId?: unknown
}): ResolvedUserIdentifiers {
  const email = params.email.trim().toLowerCase()
  const stringIdSet = new Set<string>([email])
  const objectIdMap = new Map<string, mongoose.Types.ObjectId>()

  const addCandidateId = (candidate: unknown) => {
    if (!candidate) return
    const asStr = String(candidate).trim()
    if (!asStr) return
    stringIdSet.add(asStr)
    if (mongoose.Types.ObjectId.isValid(asStr)) {
      const oid = new mongoose.Types.ObjectId(asStr)
      objectIdMap.set(oid.toHexString(), oid)
    }
  }

  addCandidateId(params.sessionUserId)
  addCandidateId(params.dbUserId)

  return {
    email,
    stringIds: Array.from(stringIdSet),
    objectIds: Array.from(objectIdMap.values()),
  }
}
