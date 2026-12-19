import mongoose, { Schema, Document, Model } from 'mongoose'

export interface IContributor {
  id: string
  name: string
  email?: string // ✅ Changed from `string | undefined`
  contributionCount: number
}

export interface IMemory {
  id: string
  title: string
  description: string
  date: string
  contributor: IContributor
  imageUrl?: string // ✅ Changed from `string | undefined`
  type: 'standard' | 'featured' | 'quote'
  tags: string[]
  rotation: number
  createdAt: Date
}

export interface IMessage {
  id: string
  type: 'letter' | 'poem'
  greeting?: string // ✅ Changed from `string | undefined`
  content: string
  closing?: string // ✅ Changed from `string | undefined`
  signature: string
  title?: string // ✅ Changed from `string | undefined`
  postscript?: string // ✅ Changed from `string | undefined`
  audioUrl?: string // Phase 5: Voice message support
  contributor: IContributor
  date: string
  createdAt: Date
}

// Phase 4.2: Guestbook Entry Interface
export interface IGuestbookEntry {
  id: string
  name: string
  message: string
  color: 'rosePetal' | 'sunsetAmber' | 'driedSage' | 'lavenderPress'
  createdAt: Date
}

export interface IOwnership {
  type: 'authenticated' | 'anonymous'
  ownerKey?: string
  provider?: 'google' | 'credentials'
  accountId?: string
  createdVia: 'direct' | 'draft'
  verifiedAt?: Date
}

export interface IPublicationIdempotency {
  ownerScope: string
  creationId: string
  payloadFingerprint: string
  sourceDraftId?: string
  emailCapabilityJti: string
  finalizedAt: Date
}

export interface IWishBloom extends Document {
  recipientName: string
  age?: number // ✅ Optional (not `number | null`)
  creativeAgeDescription?: string // ✅ Optional
  introMessage: string
  uniqueUrl: string
  ownership?: IOwnership
  idempotency?: IPublicationIdempotency
  createdBy: IContributor
  contributors: IContributor[]
  memories: IMemory[]
  messages: IMessage[]
  celebrationWishPhrases: string[]
  guestbook: IGuestbookEntry[] // Phase 4.2: Guestbook entries
  createdDate: Date
  viewCount: number
  isArchived: boolean
  createdAt: Date
  updatedAt: Date
}

// Schemas
const ContributorSchema = new Schema<IContributor>({
  id: { type: String, required: true },
  name: { type: String, required: true },
  email: { type: String },
  contributionCount: { type: Number, default: 1 },
})

const MemorySchema = new Schema<IMemory>({
  id: { type: String, required: true },
  title: { type: String, required: true },
  description: { type: String, required: true },
  date: { type: String, required: true },
  contributor: { type: ContributorSchema, required: true },
  imageUrl: { type: String }, // ✅ No default, just optional
  type: { type: String, enum: ['standard', 'featured', 'quote'], default: 'standard' },
  tags: [{ type: String }],
  rotation: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
})

const MessageSchema = new Schema<IMessage>({
  id: { type: String, required: true },
  type: { type: String, enum: ['letter', 'poem'], required: true },
  greeting: { type: String },
  content: { type: String, required: true },
  closing: { type: String },
  signature: { type: String, required: true },
  title: { type: String },
  postscript: { type: String },
  audioUrl: { type: String }, // Phase 5: Voice message URL
  contributor: { type: ContributorSchema, required: true },
  date: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
})

// Phase 4.2: Guestbook Entry Schema
const GuestbookEntrySchema = new Schema<IGuestbookEntry>({
  id: { type: String, required: true },
  name: { type: String, required: true },
  message: { type: String, required: true },
  color: { type: String, enum: ['rosePetal', 'sunsetAmber', 'driedSage', 'lavenderPress'], required: true },
  createdAt: { type: Date, default: Date.now },
})

const OwnershipSchema = new Schema<IOwnership>(
  {
    type: { type: String, enum: ['authenticated', 'anonymous'], required: true },
    ownerKey: { type: String },
    provider: { type: String, enum: ['google', 'credentials'] },
    accountId: { type: String },
    createdVia: { type: String, enum: ['direct', 'draft'], required: true },
    verifiedAt: { type: Date },
  },
  { _id: false }
)

const PublicationIdempotencySchema = new Schema<IPublicationIdempotency>(
  {
    ownerScope: { type: String, required: true },
    creationId: { type: String, required: true },
    payloadFingerprint: { type: String, required: true },
    sourceDraftId: { type: String },
    emailCapabilityJti: { type: String, required: true },
    finalizedAt: { type: Date, required: true },
  },
  { _id: false }
)

const WishBloomSchema = new Schema<IWishBloom>(
  {
    recipientName: { type: String, required: true },
    age: { type: Number }, // ✅ Optional, no default
    creativeAgeDescription: { type: String },
    introMessage: { type: String, required: true },
    uniqueUrl: { type: String, required: true },
    ownership: { type: OwnershipSchema },
    idempotency: { type: PublicationIdempotencySchema },
    createdBy: { type: ContributorSchema, required: true },
    contributors: [ContributorSchema],
    memories: [MemorySchema],
    messages: [MessageSchema],
    celebrationWishPhrases: [{ type: String }],
    guestbook: [GuestbookEntrySchema], // Phase 4.2: Guestbook array
    createdDate: { type: Date, default: Date.now },
    viewCount: { type: Number, default: 0 },
    isArchived: { type: Boolean, default: false },
  },
  { timestamps: true, autoIndex: false }
)

// Indexes
WishBloomSchema.index({ uniqueUrl: 1 }, { unique: true })
WishBloomSchema.index({ 'ownership.ownerKey': 1 })
WishBloomSchema.index({ 'createdBy.id': 1 })
WishBloomSchema.index({ viewCount: -1 })
WishBloomSchema.index({ isArchived: 1 })
WishBloomSchema.index({ createdDate: -1 })
WishBloomSchema.index({ isArchived: 1, createdDate: -1 })
WishBloomSchema.index(
  { 'idempotency.ownerScope': 1, 'idempotency.creationId': 1 },
  {
    unique: true,
    partialFilterExpression: {
      'idempotency.ownerScope': { $type: 'string' },
      'idempotency.creationId': { $type: 'string' },
    },
    name: 'wishbloom_idempotency_owner_creation_unique',
  }
)
WishBloomSchema.index(
  { 'ownership.ownerKey': 1, 'idempotency.sourceDraftId': 1 },
  {
    partialFilterExpression: {
      'ownership.ownerKey': { $type: 'string' },
      'idempotency.sourceDraftId': { $type: 'string' },
    },
    name: 'wishbloom_owner_source_draft',
  }
)

export default (mongoose.models.WishBloom as Model<IWishBloom>) || 
  mongoose.model<IWishBloom>('WishBloom', WishBloomSchema)