import { describe, it, expect } from '@jest/globals'
import mongoose from 'mongoose'
import { DeleteAccountSchema, buildUserIdentifiers } from '@/lib/user-deletion'

describe('User Deletion Schema & Identity Resolution', () => {
  describe('DeleteAccountSchema', () => {
    it('accepts exact DELETE confirmation with default deleteWishBlooms', () => {
      const result = DeleteAccountSchema.safeParse({ confirmation: 'DELETE' })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.deleteWishBlooms).toBe(true)
      }
    })

    it('accepts explicit deleteWishBlooms=false to preserve recipient links anonymously', () => {
      const result = DeleteAccountSchema.safeParse({
        confirmation: 'DELETE',
        deleteWishBlooms: false,
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.deleteWishBlooms).toBe(false)
      }
    })

    it('rejects missing, lowercase, or mismatched confirmation strings', () => {
      expect(DeleteAccountSchema.safeParse({ confirmation: 'delete' }).success).toBe(false)
      expect(DeleteAccountSchema.safeParse({ confirmation: '' }).success).toBe(false)
      expect(DeleteAccountSchema.safeParse({}).success).toBe(false)
    })
  })

  describe('buildUserIdentifiers', () => {
    it('deduplicates and normalizes email, valid ObjectIds, and string IDs', () => {
      const oid = new mongoose.Types.ObjectId()
      const resolved = buildUserIdentifiers({
        email: '  Alice@Example.com ',
        sessionUserId: oid.toHexString(),
        dbUserId: oid,
      })

      expect(resolved.email).toBe('alice@example.com')
      expect(resolved.stringIds).toContain('alice@example.com')
      expect(resolved.stringIds).toContain(oid.toHexString())
      expect(resolved.objectIds).toHaveLength(1)
      expect(resolved.objectIds[0].toHexString()).toBe(oid.toHexString())
    })

    it('handles non-ObjectId session IDs gracefully without throwing', () => {
      const resolved = buildUserIdentifiers({
        email: 'oauth-user@example.com',
        sessionUserId: 'custom-non-oid-id',
        dbUserId: undefined,
      })

      expect(resolved.stringIds).toEqual(['oauth-user@example.com', 'custom-non-oid-id'])
      expect(resolved.objectIds).toHaveLength(0)
    })
  })
})
