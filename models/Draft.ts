import mongoose, { Schema, Document, Model } from 'mongoose'
import type { IMemory, IMessage } from './WishBloom'

export interface IDraftOwnership {
  type: 'authenticated'
  ownerKey: string
  provider: 'google' | 'credentials'
  accountId: string
  verifiedAt: Date
}

export interface IDraft extends Document {
  userId: string
  ownership?: IDraftOwnership
  creationId?: string
  revision: number
  publishState?: 'idle' | 'publishing' | 'published'
  publishAttemptId?: string
  publishAttemptAt?: Date
  publishedWishBloomId?: string
  publishedRevision?: number
  step: number
  progress: number
  payload: {
    recipientName?: string
    age?: number | null
    creativeAgeDescription?: string
    introMessage?: string
    createdBy?: {
      id?: string
      name: string
      email?: string
      contributionCount?: number
    }
    memories?: IMemory[]
    messages?: IMessage[]
    celebrationWishPhrases?: string[]
  }
  lastUpdated: Date
  expiresAt: Date
  createdAt: Date
  updatedAt: Date
}

const DraftOwnershipSchema = new Schema<IDraftOwnership>(
  {
    type: { type: String, enum: ['authenticated'], required: true },
    ownerKey: { type: String, required: true },
    provider: { type: String, enum: ['google', 'credentials'], required: true },
    accountId: { type: String, required: true },
    verifiedAt: { type: Date, required: true },
  },
  { _id: false }
)

const DraftSchema = new Schema<IDraft>(
  {
    userId: {
      type: String,
      required: true,
      index: true,
    },
    ownership: {
      type: DraftOwnershipSchema,
    },
    creationId: {
      type: String,
      trim: true,
      maxlength: 64,
    },
    revision: {
      type: Number,
      default: 1,
      min: 1,
    },
    publishState: {
      type: String,
      enum: ['idle', 'publishing', 'published'],
      default: 'idle',
    },
    publishAttemptId: {
      type: String,
    },
    publishAttemptAt: {
      type: Date,
    },
    publishedWishBloomId: {
      type: String,
    },
    publishedRevision: {
      type: Number,
    },
    step: {
      type: Number,
      default: 1,
      min: 1,
      max: 6,
    },
    progress: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    payload: {
      type: Schema.Types.Mixed,
      required: true,
      default: {},
    },
    lastUpdated: {
      type: Date,
      default: Date.now,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
  },
  {
    timestamps: true,
  }
)

DraftSchema.index({ userId: 1, updatedAt: -1 })
DraftSchema.index({ 'ownership.ownerKey': 1, updatedAt: -1 })
DraftSchema.index(
  { 'ownership.ownerKey': 1, creationId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      'ownership.ownerKey': { $type: 'string' },
      creationId: { $type: 'string' },
    },
    name: 'draft_owner_creation_id_unique',
  }
)

DraftSchema.pre('save', function (next) {
  this.lastUpdated = new Date()

  if (!this.expiresAt) {
    const thirtyDaysFromNow = new Date()
    thirtyDaysFromNow.setDate(thirtyDaysFromNow.getDate() + 30)
    this.expiresAt = thirtyDaysFromNow
  }

  next()
})

export default (mongoose.models.Draft as Model<IDraft>) ||
  mongoose.model<IDraft>('Draft', DraftSchema)
