import mongoose, { Schema, Model } from 'mongoose'

export type AuthSessionStatus = 'active' | 'revoked'
export type AuthSessionProvider = 'google' | 'credentials'

export interface IAuthSession {
  _id: string
  ownerKey: string
  provider: AuthSessionProvider
  accountId: string
  status: AuthSessionStatus
  issuedAt: Date
  expiresAt: Date
  revokedAt?: Date
  createdAt?: Date
  updatedAt?: Date
}

/**
 * Minimal durable server-side session registry (zero raw tokens, cookies, or PII).
 * `autoIndex: false` guarantees no runtime index DDL runs unexpectedly in production.
 * Provision TTL index `{ expiresAt: 1 }, { expireAfterSeconds: 0 }` and lookup index
 * `{ ownerKey: 1, status: 1 }` explicitly via the non-production-tested runbook / `db:indexes`.
 */
const AuthSessionSchema = new Schema<IAuthSession>(
  {
    _id: { type: String, required: true },
    ownerKey: { type: String, required: true },
    provider: {
      type: String,
      enum: ['google', 'credentials'],
      required: true,
    },
    accountId: { type: String, required: true },
    status: {
      type: String,
      enum: ['active', 'revoked'],
      required: true,
      default: 'active',
    },
    issuedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, required: false },
  },
  {
    _id: false,
    timestamps: true,
    autoIndex: false,
  }
)

const AuthSession: Model<IAuthSession> =
  mongoose.models.AuthSession || mongoose.model<IAuthSession>('AuthSession', AuthSessionSchema)

export default AuthSession
