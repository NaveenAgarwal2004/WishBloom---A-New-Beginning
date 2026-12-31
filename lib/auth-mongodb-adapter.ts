/**
 * Repo-owned NextAuth v4 MongoDB adapter compatible with MongoDB Node driver 7.x.
 *
 * Preserves the exact collection layout (`users`, `accounts`, `sessions`,
 * `verification_tokens`), ObjectId serialization (`id` / `userId` as 24-hex
 * strings), and method contract established by `@auth/mongodb-adapter@2.6.0`
 * without pulling in vulnerable `@auth/core` / `cookie@0.6.0` dependencies.
 *
 * Security hardening:
 * - Requires an explicit pre-verified `databaseName` matching Mongoose `dbName`.
 * - Verifies live against MongoDB (no stale success cache) that the unique
 *   compound index `accounts_provider_providerAccountId_unique` on
 *   `{ provider: 1, providerAccountId: 1 }` exists with safe properties before
 *   reading or writing account bindings.
 * - Makes concurrent `linkAccount` calls atomic: idempotent same-owner retries
 *   succeed without altering the existing binding; conflicting ownership,
 *   ambiguous duplicate legacy bindings, and malformed or nonexistent foreign
 *   `userId` references fail closed without mutating records or fabricating
 *   replacement ObjectIds.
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

/**
 * Isolated collection storing Google OAuth adapter user records inside DB_NAME,
 * keeping OAuth identities strictly separated from credentials users in `users`.
 * Preserves original ObjectIds so legacy WishBloom attribution and ADMIN_OWNER_KEYS remain valid.
 */
export const OAUTH_USERS_COLLECTION = 'oauth_users' as const

export const WISHBLOOM_AUTH_COLLECTIONS = {
  ...DEFAULT_AUTH_COLLECTIONS,
  Users: OAUTH_USERS_COLLECTION,
} as const

export const ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME =
  'accounts_provider_providerAccountId_unique'

export const OAUTH_USERS_EMAIL_UNIQUE_INDEX_NAME =
  'oauth_users_email_unique'

export const BINARY_COLLATION = { locale: 'simple' } as const

export interface AccountsIndexSpec {
  name?: string
  unique?: boolean
  sparse?: boolean
  hidden?: boolean
  expireAfterSeconds?: number
  key?: Record<string, unknown>
  partialFilterExpression?: Record<string, unknown>
  collation?: Record<string, unknown>
}

export class AccountIndexUnavailableError extends Error {
  readonly code = 'ACCOUNT_IDENTITY_INDEX_UNAVAILABLE'
  constructor(message = 'Authentication account uniqueness index is missing or incompatible.') {
    super(message)
    this.name = 'AccountIndexUnavailableError'
  }
}

export class AccountBindingConflictError extends Error {
  readonly code = 'ACCOUNT_BINDING_CONFLICT'
  constructor(message = 'Provider account binding conflicts with existing account records.') {
    super(message)
    this.name = 'AccountBindingConflictError'
  }
}

export class InvalidAccountReferenceError extends Error {
  readonly code = 'INVALID_ACCOUNT_REFERENCE'
  constructor(message = 'Invalid or nonexistent user reference for authentication record.') {
    super(message)
    this.name = 'InvalidAccountReferenceError'
  }
}

export interface WishBloomMongoDBAdapterOptions {
  databaseName: string
  collections?: Partial<Record<keyof typeof DEFAULT_AUTH_COLLECTIONS, string>>
}

const HEX_OBJECT_ID_REGEX = /^[a-f0-9]{24}$/i

export function toExistingObjectId(hex?: unknown): ObjectId | null {
  if (typeof hex !== 'string' || !HEX_OBJECT_ID_REGEX.test(hex)) {
    return null
  }
  return new ObjectId(hex)
}

function toNewOrExistingEntityId(hex?: unknown): ObjectId {
  if (hex === undefined || hex === null) {
    return new ObjectId()
  }
  const existing = toExistingObjectId(hex)
  if (!existing) {
    throw new InvalidAccountReferenceError('Malformed document id for authentication entity.')
  }
  return existing
}

function hasCompatibleBinaryCollation(collation?: Record<string, unknown>): boolean {
  if (collation === undefined) return true
  if (!collation || typeof collation !== 'object') return false
  const keys = Object.keys(collation)
  if (keys.length === 0) return true
  return keys.length === 1 && collation.locale === 'simple'
}

/**
 * Strictly validate the unique compound index on `accounts`:
 * - exact name `accounts_provider_providerAccountId_unique`
 * - `unique: true`, non-sparse, non-hidden, non-TTL, no partialFilterExpression
 * - default / simple binary collation (so provider IDs match case-sensitively)
 * - exact ordered key `{ provider: 1, providerAccountId: 1 }`.
 */
export function isValidAccountsProviderUniqueIndex(idx: AccountsIndexSpec): boolean {
  if (!idx || typeof idx !== 'object') return false
  if (idx.name !== ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME) return false
  if (idx.unique !== true) return false
  if (idx.sparse === true || idx.hidden === true) return false
  if (idx.expireAfterSeconds !== undefined) return false
  if (!hasCompatibleBinaryCollation(idx.collation)) return false
  if (idx.partialFilterExpression && Object.keys(idx.partialFilterExpression).length > 0) {
    return false
  }
  const key = idx.key
  if (!key || typeof key !== 'object') return false
  const keyNames = Object.keys(key)
  return (
    keyNames.length === 2 &&
    keyNames[0] === 'provider' &&
    keyNames[1] === 'providerAccountId' &&
    key.provider === 1 &&
    key.providerAccountId === 1
  )
}

/**
 * Strictly validate a unique single-key `{ email: 1 }` index with default/binary collation.
 */
export function isValidEmailUniqueIndex(
  idx: AccountsIndexSpec,
  expectedName?: string
): boolean {
  if (!idx || typeof idx !== 'object') return false
  if (expectedName && idx.name !== expectedName) return false
  if (idx.unique !== true) return false
  if (idx.sparse === true || idx.hidden === true) return false
  if (idx.expireAfterSeconds !== undefined) return false
  if (!hasCompatibleBinaryCollation(idx.collation)) return false
  if (idx.partialFilterExpression && Object.keys(idx.partialFilterExpression).length > 0) {
    return false
  }
  const key = idx.key
  if (!key || typeof key !== 'object') return false
  const keyNames = Object.keys(key)
  return keyNames.length === 1 && keyNames[0] === 'email' && key.email === 1
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; cause?: { code?: unknown } }
  return err.code === 11000 || err.cause?.code === 11000
}

function serializeValue(key: string, value: unknown): unknown {
  if ((key === '_id' || key === 'userId') && value instanceof ObjectId) {
    return value.toHexString()
  }
  if (
    (key === '_id' || key === 'userId') &&
    value &&
    typeof (value as { toHexString?: unknown }).toHexString === 'function'
  ) {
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
      _id: toNewOrExistingEntityId(object.id),
    }
    for (const key in object) {
      if (!Object.prototype.hasOwnProperty.call(object, key)) continue
      const value = object[key]
      if (key === 'id') {
        continue
      }
      if (key === 'userId') {
        const oid =
          value instanceof ObjectId ? value : toExistingObjectId(value)
        if (!oid) {
          throw new InvalidAccountReferenceError(
            'Foreign userId must be a valid 24-character hexadecimal ObjectId.'
          )
        }
        doc.userId = oid
      } else {
        doc[key] = value
      }
    }
    return doc
  },
}

function extractStoredObjectId(value: unknown): ObjectId | null {
  if (value instanceof ObjectId) {
    return value
  }
  if (value && typeof (value as { toHexString?: unknown }).toHexString === 'function') {
    const hex = (value as { toHexString: () => string }).toHexString()
    return toExistingObjectId(hex)
  }
  return null
}

function assertNonEmptyProviderKey(provider: unknown, providerAccountId: unknown): {
  provider: string
  providerAccountId: string
} {
  if (
    typeof provider !== 'string' ||
    provider.trim().length === 0 ||
    typeof providerAccountId !== 'string' ||
    providerAccountId.trim().length === 0
  ) {
    throw new InvalidAccountReferenceError(
      'Provider and providerAccountId must be non-empty strings.'
    )
  }
  return { provider, providerAccountId }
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

  const assertAccountsProviderUniqueIndex = async (
    accountsCollection: Awaited<ReturnType<typeof getCollections>>['A']
  ): Promise<void> => {
    let indexes: AccountsIndexSpec[]
    try {
      indexes = (await accountsCollection.indexes()) as AccountsIndexSpec[]
    } catch {
      throw new AccountIndexUnavailableError(
        'Unable to verify accounts uniqueness index metadata.'
      )
    }
    const valid =
      Array.isArray(indexes) &&
      indexes.some((idx) => isValidAccountsProviderUniqueIndex(idx))
    if (!valid) {
      throw new AccountIndexUnavailableError(
        `Required unique index "${ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME}" on { provider: 1, providerAccountId: 1 } is missing or incompatible.`
      )
    }
  }

  const requireExistingUser = async (
    usersCollection: Awaited<ReturnType<typeof getCollections>>['U'],
    userId: ObjectId
  ): Promise<Document> => {
    const user = await usersCollection.findOne({ _id: userId })
    if (!user) {
      throw new InvalidAccountReferenceError(
        'Referenced user document does not exist for authentication record.'
      )
    }
    return user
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
      const key = assertNonEmptyProviderKey(
        provider_providerAccountId?.provider,
        provider_providerAccountId?.providerAccountId
      )
      const { A, U } = await getCollections()
      await assertAccountsProviderUniqueIndex(A)

      const matches = await A.find(key, { collation: BINARY_COLLATION }).limit(2).toArray()
      if (matches.length === 0) return null
      if (matches.length > 1) {
        throw new AccountBindingConflictError(
          'Ambiguous legacy account bindings detected for provider identity.'
        )
      }

      const account = matches[0]
      const userId = extractStoredObjectId(account.userId)
      if (!userId) {
        throw new InvalidAccountReferenceError(
          'Stored account binding contains a malformed foreign userId.'
        )
      }

      const user = await U.findOne({ _id: userId })
      if (!user) {
        throw new InvalidAccountReferenceError(
          'Stored account binding references a nonexistent user.'
        )
      }
      return from<AdapterUser>(user)
    },

    async updateUser(
      data: Partial<AdapterUser> & Pick<AdapterUser, 'id'>
    ): Promise<AdapterUser> {
      const oid = toExistingObjectId(data.id)
      if (!oid) {
        throw new InvalidAccountReferenceError('Cannot update user with invalid ObjectId.')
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
      const key = assertNonEmptyProviderKey(data?.provider, data?.providerAccountId)
      const targetUserId = toExistingObjectId(data?.userId)
      if (!targetUserId) {
        throw new InvalidAccountReferenceError(
          'linkAccount requires a valid 24-character hexadecimal userId.'
        )
      }

      const account = to({
        ...(data as unknown as Record<string, unknown>),
        provider: key.provider,
        providerAccountId: key.providerAccountId,
        userId: targetUserId,
      })

      const { A, U } = await getCollections()
      await assertAccountsProviderUniqueIndex(A)
      await requireExistingUser(U, targetUserId)

      try {
        await A.insertOne(account)
        return from<AdapterAccount>(account)
      } catch (error) {
        if (!isDuplicateKeyError(error)) {
          throw error
        }

        const existingMatches = await A.find(key, { collation: BINARY_COLLATION }).limit(2).toArray()
        if (existingMatches.length > 1) {
          throw new AccountBindingConflictError(
            'Ambiguous duplicate account bindings detected for provider identity.'
          )
        }
        if (existingMatches.length === 0) {
          throw error
        }

        const existing = existingMatches[0]
        const existingUserId = extractStoredObjectId(existing.userId)
        if (!existingUserId) {
          throw new InvalidAccountReferenceError(
            'Existing account binding contains a malformed foreign userId.'
          )
        }

        if (!existingUserId.equals(targetUserId)) {
          throw new AccountBindingConflictError(
            'Provider account is already bound to a different user.'
          )
        }

        await requireExistingUser(U, existingUserId)
        return from<AdapterAccount>(existing)
      }
    },

    async unlinkAccount(
      provider_providerAccountId: Pick<AdapterAccount, 'provider' | 'providerAccountId'>
    ): Promise<AdapterAccount | undefined> {
      const key = assertNonEmptyProviderKey(
        provider_providerAccountId?.provider,
        provider_providerAccountId?.providerAccountId
      )
      const { A } = await getCollections()
      const account = await A.findOneAndDelete(key, { collation: BINARY_COLLATION })
      return account ? from<AdapterAccount>(account) : undefined
    },

    async getSessionAndUser(
      sessionToken: string
    ): Promise<{ session: AdapterSession; user: AdapterUser } | null> {
      const { S, U } = await getCollections()
      const session = await S.findOne({ sessionToken })
      if (!session) return null

      const userId = extractStoredObjectId(session.userId)
      if (!userId) return null

      const user = await U.findOne({ _id: userId })
      if (!user) return null
      return {
        user: from<AdapterUser>(user),
        session: from<AdapterSession>(session),
      }
    },

    async createSession(data: AdapterSession): Promise<AdapterSession> {
      const userId = toExistingObjectId(data?.userId)
      if (!userId) {
        throw new InvalidAccountReferenceError(
          'createSession requires a valid 24-character hexadecimal userId.'
        )
      }
      const { S, U } = await getCollections()
      await requireExistingUser(U, userId)
      const session = to({
        ...(data as unknown as Record<string, unknown>),
        userId,
      })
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
