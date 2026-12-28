/**
 * Repo-owned NextAuth v4 MongoDB adapter compatible with MongoDB Node driver 7.x.
 *
 * Preserves the exact collection layout (`users`, `accounts`, `sessions`,
 * `verification_tokens`), ObjectId serialization (`id` / `userId` as 24-hex
 * strings), and method contract established by `@auth/mongodb-adapter@2.6.0`
 * without pulling in vulnerable `@auth/core` / `cookie@0.6.0` dependencies.
 *
 * Derived from `@auth/mongodb-adapter` under the ISC License:
 *
 *   ISC License
 *
 *   Copyright (c) 2022-2024, Balázs Orbán
 *
 *   Permission to use, copy, modify, and/or distribute this software for any
 *   purpose with or without fee is hereby granted, provided that the above
 *   copyright notice and this permission notice appear in all copies.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
 *   WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
 *   MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
 *   ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
 *   WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
 *   ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
 *   OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
 */

import { ObjectId, type Document, type MongoClient } from 'mongodb'
import type {
  Adapter,
  AdapterAccount,
  AdapterSession,
  AdapterUser,
  VerificationToken,
} from 'next-auth/adapters'

export const DEFAULT_AUTH_COLLECTIONS = {
  Users: 'users',
  Accounts: 'accounts',
  Sessions: 'sessions',
  VerificationTokens: 'verification_tokens',
} as const

export interface WishBloomMongoDBAdapterOptions {
  databaseName: string
  collections?: Partial<Record<keyof typeof DEFAULT_AUTH_COLLECTIONS, string>>
}

const HEX_OBJECT_ID_REGEX = /^[a-f0-9]{24}$/i

export function toObjectIdOrNew(hex?: string | null): ObjectId {
  if (typeof hex === 'string' && HEX_OBJECT_ID_REGEX.test(hex)) {
    return new ObjectId(hex)
  }
  return new ObjectId()
}

export function toExistingObjectId(hex?: string | null): ObjectId | null {
  if (typeof hex !== 'string' || !HEX_OBJECT_ID_REGEX.test(hex)) {
    return null
  }
  return new ObjectId(hex)
}

function serializeValue(key: string, value: unknown): unknown {
  if ((key === '_id' || key === 'userId') && value instanceof ObjectId) {
    return value.toHexString()
  }
  if ((key === '_id' || key === 'userId') && value && typeof (value as { toHexString?: unknown }).toHexString === 'function') {
    return (value as { toHexString: () => string }).toHexString()
  }
  return value
}

export const formatAuthDocument = {
  from<T = Record<string, unknown>>(object: Document): T {
    const out: Record<string, unknown> = {}
    for (const key in object) {
      if (!Object.prototype.hasOwnProperty.call(object, key)) continue
      const value = object[key]
      if (key === '_id') {
        out.id = serializeValue(key, value)
      } else if (key === 'userId') {
        out.userId = serializeValue(key, value)
      } else {
        out[key] = value
      }
    }
    return out as T
  },

  to(object: Record<string, unknown>): Document {
    const doc: Document = {
      _id: toObjectIdOrNew(typeof object.id === 'string' ? object.id : undefined),
    }
    for (const key in object) {
      if (!Object.prototype.hasOwnProperty.call(object, key)) continue
      const value = object[key]
      if (key === 'id') {
        continue
      }
      if (key === 'userId') {
        doc.userId = toObjectIdOrNew(typeof value === 'string' ? value : undefined)
      } else {
        doc[key] = value
      }
    }
    return doc
  },
}

/**
 * MongoDB adapter for NextAuth v4 requiring an explicit, pre-verified `databaseName`
 * matching Mongoose's `dbName`. Never silently defaults to the driver's `test` database.
 *
 * Note: `deleteUser` is provided solely to maintain adapter contract parity;
 * HTTP account deletion remains gated pending WB-002.
 */
export function WishBloomMongoDBAdapter(
  clientPromise: Promise<MongoClient>,
  options: WishBloomMongoDBAdapterOptions
): Adapter {
  const databaseName = (options?.databaseName ?? '').trim()
  if (!databaseName) {
    throw new Error(
      'WishBloomMongoDBAdapter requires an explicit databaseName matching DB_NAME.'
    )
  }

  const c = { ...DEFAULT_AUTH_COLLECTIONS, ...options.collections }
  const { from, to } = formatAuthDocument

  const getCollections = async () => {
    const db = (await clientPromise).db(databaseName)
    return {
      U: db.collection(c.Users),
      A: db.collection(c.Accounts),
      S: db.collection(c.Sessions),
      V: db.collection(c.VerificationTokens),
    }
  }

  return {
    async createUser(data: Omit<AdapterUser, 'id'>): Promise<AdapterUser> {
      const user = to(data as unknown as Record<string, unknown>)
      const { U } = await getCollections()
      await U.insertOne(user)
      return from<AdapterUser>(user)
    },

    async getUser(id: string): Promise<AdapterUser | null> {
      const oid = toExistingObjectId(id)
      if (!oid) return null
      const { U } = await getCollections()
      const user = await U.findOne({ _id: oid })
      return user ? from<AdapterUser>(user) : null
    },

    async getUserByEmail(email: string): Promise<AdapterUser | null> {
      const { U } = await getCollections()
      const user = await U.findOne({ email })
      return user ? from<AdapterUser>(user) : null
    },

    async getUserByAccount(
      provider_providerAccountId: Pick<AdapterAccount, 'provider' | 'providerAccountId'>
    ): Promise<AdapterUser | null> {
      const { A, U } = await getCollections()
      const account = await A.findOne({
        provider: provider_providerAccountId.provider,
        providerAccountId: provider_providerAccountId.providerAccountId,
      })
      if (!account) return null

      const userId =
        account.userId instanceof ObjectId
          ? account.userId
          : toExistingObjectId(typeof account.userId === 'string' ? account.userId : undefined)
      if (!userId) return null

      const user = await U.findOne({ _id: userId })
      return user ? from<AdapterUser>(user) : null
    },

    async updateUser(
      data: Partial<AdapterUser> & Pick<AdapterUser, 'id'>
    ): Promise<AdapterUser> {
      const oid = toExistingObjectId(data.id)
      if (!oid) {
        throw new Error('Cannot update user with invalid ObjectId')
      }
      const { _id, ...updates } = to(data as unknown as Record<string, unknown>)
      void _id
      const { U } = await getCollections()
      const result = await U.findOneAndUpdate(
        { _id: oid },
        { $set: updates },
        { returnDocument: 'after' }
      )
      if (!result) {
        throw new Error('User not found during adapter updateUser')
      }
      return from<AdapterUser>(result)
    },

    async deleteUser(id: string): Promise<void> {
      const userId = toExistingObjectId(id)
      if (!userId) return
      const { A, S, U } = await getCollections()
      await Promise.all([
        A.deleteMany({ userId }),
        S.deleteMany({ userId }),
        U.deleteOne({ _id: userId }),
      ])
    },

    async linkAccount(data: AdapterAccount): Promise<AdapterAccount> {
      const account = to(data as unknown as Record<string, unknown>)
      const { A } = await getCollections()
      await A.insertOne(account)
      return from<AdapterAccount>(account)
    },

    async unlinkAccount(
      provider_providerAccountId: Pick<AdapterAccount, 'provider' | 'providerAccountId'>
    ): Promise<AdapterAccount | undefined> {
      const { A } = await getCollections()
      const account = await A.findOneAndDelete({
        provider: provider_providerAccountId.provider,
        providerAccountId: provider_providerAccountId.providerAccountId,
      })
      return account ? from<AdapterAccount>(account) : undefined
    },

    async getSessionAndUser(
      sessionToken: string
    ): Promise<{ session: AdapterSession; user: AdapterUser } | null> {
      const { S, U } = await getCollections()
      const session = await S.findOne({ sessionToken })
      if (!session) return null

      const userId =
        session.userId instanceof ObjectId
          ? session.userId
          : toExistingObjectId(typeof session.userId === 'string' ? session.userId : undefined)
      if (!userId) return null

      const user = await U.findOne({ _id: userId })
      if (!user) return null
      return {
        user: from<AdapterUser>(user),
        session: from<AdapterSession>(session),
      }
    },

    async createSession(data: AdapterSession): Promise<AdapterSession> {
      const session = to(data as unknown as Record<string, unknown>)
      const { S } = await getCollections()
      await S.insertOne(session)
      return from<AdapterSession>(session)
    },

    async updateSession(
      data: Partial<AdapterSession> & Pick<AdapterSession, 'sessionToken'>
    ): Promise<AdapterSession | null> {
      const { _id, ...session } = to(data as unknown as Record<string, unknown>)
      void _id
      const { S } = await getCollections()
      const updated = await S.findOneAndUpdate(
        { sessionToken: session.sessionToken },
        { $set: session },
        { returnDocument: 'after' }
      )
      return updated ? from<AdapterSession>(updated) : null
    },

    async deleteSession(sessionToken: string): Promise<AdapterSession | null> {
      const { S } = await getCollections()
      const session = await S.findOneAndDelete({ sessionToken })
      return session ? from<AdapterSession>(session) : null
    },

    async createVerificationToken(data: VerificationToken): Promise<VerificationToken> {
      const { V } = await getCollections()
      await V.insertOne(to(data as unknown as Record<string, unknown>))
      return data
    },

    async useVerificationToken(
      identifier_token: Pick<VerificationToken, 'identifier' | 'token'>
    ): Promise<VerificationToken | null> {
      const { V } = await getCollections()
      const verificationToken = await V.findOneAndDelete({
        identifier: identifier_token.identifier,
        token: identifier_token.token,
      })
      if (!verificationToken) return null
      const { _id, ...rest } = verificationToken
      void _id
      return rest as unknown as VerificationToken
    },
  }
}
