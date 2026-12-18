import mongoose, { Schema, Model } from 'mongoose'

export type EmailQuotaKind =
  | 'capability'
  | 'creator'
  | 'publication'
  | 'global_hourly'
  | 'global_daily'

export interface IEmailQuota {
  _id: string
  kind: EmailQuotaKind
  count: number
  windowStart: Date
  expiresAt: Date
  createdAt?: Date
  updatedAt?: Date
}

const EmailQuotaSchema = new Schema<IEmailQuota>(
  {
    _id: { type: String, required: true },
    kind: {
      type: String,
      enum: ['capability', 'creator', 'publication', 'global_hourly', 'global_daily'],
      required: true,
    },
    count: { type: Number, required: true, default: 0, min: 0 },
    windowStart: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  {
    _id: false,
    timestamps: true,
    // Primary-key _id index exists on every MongoDB collection without runtime index DDL
    autoIndex: false,
  }
)

const EmailQuota: Model<IEmailQuota> =
  mongoose.models.EmailQuota || mongoose.model<IEmailQuota>('EmailQuota', EmailQuotaSchema)

export default EmailQuota
