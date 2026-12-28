import * as z from '@/lib/zod'
import {
  ANONYMOUS_PUBLISH_CAPABILITY_REGEX,
  DRAFT_CREATION_ID_REGEX,
} from '@/lib/local-draft-storage'
import {
  VALIDATION_LIMITS,
  FILE_LIMITS,
  MEMORY_TYPES,
  MESSAGE_TYPES,
  MEMORY_TAGS,
  ERROR_MESSAGES,
  PATTERNS,
  DEFAULT_VALUES,
} from '@/config/constants'

//  Contributor Schema with proper defaults for system-managed fields
// Note: contributionCount is optional to allow omission in tests/forms, defaults to 1 in database
export const ContributorSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, 'Contributor name is required'),
  email: z.string().email(ERROR_MESSAGES.INVALID_EMAIL).or(z.literal('')).optional(),
  contributionCount: z.number().int().min(1).optional(), // ✅ ROOT FIX: Optional for forms, will be set to 1 by backend if missing
})

//  Memory Schema with REQUIRED type field (no optional, no undefined)
export const MemorySchema = z.object({
  id: z.string().optional(),
  title: z
    .string()
    .min(VALIDATION_LIMITS.MEMORY_DESCRIPTION_MIN, ERROR_MESSAGES.REQUIRED_FIELD)
    .max(VALIDATION_LIMITS.MEMORY_TITLE_MAX),
  description: z
    .string()
    .min(VALIDATION_LIMITS.MEMORY_DESCRIPTION_MIN, ERROR_MESSAGES.REQUIRED_FIELD)
    .max(VALIDATION_LIMITS.MEMORY_DESCRIPTION_MAX),
  date: z.string().regex(PATTERNS.DATE_FORMAT, ERROR_MESSAGES.INVALID_DATE),
  type: z.enum(MEMORY_TYPES).default(DEFAULT_VALUES.MEMORY_TYPE), // ✅ ROOT FIX: System-managed field with sensible default
  contributor: ContributorSchema,
  imageUrl: z.string().url(ERROR_MESSAGES.INVALID_URL).or(z.literal('')).optional(),
  tags: z.array(z.enum(MEMORY_TAGS)).default([]),
  rotation: z.number().min(-10).max(10).default(DEFAULT_VALUES.MEMORY_ROTATION),
  createdAt: z.string().datetime().optional(),
})

// ✅ ROOT FIX: Message Schema with REQUIRED fields
export const MessageSchema = z.object({
  id: z.string().optional(),
  type: z.enum(MESSAGE_TYPES),
  date: z.string().regex(PATTERNS.DATE_FORMAT, ERROR_MESSAGES.INVALID_DATE),
  greeting: z.string().max(VALIDATION_LIMITS.MESSAGE_GREETING_MAX).optional(),
  content: z
    .string()
    .min(VALIDATION_LIMITS.MESSAGE_CONTENT_MIN, `Content must be at least ${VALIDATION_LIMITS.MESSAGE_CONTENT_MIN} characters`)
    .max(VALIDATION_LIMITS.MESSAGE_CONTENT_MAX),
  closing: z.string().max(VALIDATION_LIMITS.MESSAGE_CLOSING_MAX).optional(),
  // signature is optional — contributor.name already carries the sender's identity.
  // Making it required in the schema caused silent publish failures when the field
  // was left blank (common since it is not visually marked as required in the UI).
  signature: z
    .string()
    .max(VALIDATION_LIMITS.MESSAGE_SIGNATURE_MAX)
    .optional(),
  title: z.string().max(VALIDATION_LIMITS.MESSAGE_TITLE_MAX).optional(),
  postscript: z.string().max(VALIDATION_LIMITS.MESSAGE_POSTSCRIPT_MAX).optional(),
  // ✅ FIX: Allow empty string OR valid URL for audioUrl
  audioUrl: z.string().url(ERROR_MESSAGES.INVALID_URL).or(z.literal('')).optional(), 
  contributor: ContributorSchema,
  createdAt: z.string().datetime().optional(),
})

// Main WishBloom Creation Schema
export const CreateWishBloomSchema = z.object({
  recipientName: z
    .string()
    .min(VALIDATION_LIMITS.RECIPIENT_NAME_MIN, ERROR_MESSAGES.REQUIRED_FIELD)
    .max(VALIDATION_LIMITS.RECIPIENT_NAME_MAX),
  age: z
    .number()
    .int()
    .min(VALIDATION_LIMITS.AGE_MIN)
    .max(VALIDATION_LIMITS.AGE_MAX)
    .optional(),
  creativeAgeDescription: z.string().max(VALIDATION_LIMITS.CREATIVE_AGE_MAX).optional(),
  introMessage: z
    .string()
    .min(
      VALIDATION_LIMITS.INTRO_MESSAGE_MIN,
      `Intro message must be at least ${VALIDATION_LIMITS.INTRO_MESSAGE_MIN} characters`
    )
    .max(VALIDATION_LIMITS.INTRO_MESSAGE_MAX),
  createdBy: ContributorSchema,
  memories: z
    .array(MemorySchema)
    .min(VALIDATION_LIMITS.MEMORIES_MIN_REQUIRED, ERROR_MESSAGES.MIN_MEMORIES)
    .max(VALIDATION_LIMITS.MEMORIES_MAX_ALLOWED),
  messages: z
    .array(MessageSchema)
    .min(VALIDATION_LIMITS.MESSAGES_MIN_REQUIRED, ERROR_MESSAGES.MIN_MESSAGES)
    .max(VALIDATION_LIMITS.MESSAGES_MAX_ALLOWED),
  // celebrationWishPhrases: .min(1) removed — the API route already has a defaultPhrases
  // fallback that replaces an empty array, so enforcing min at the schema level is redundant
  // and caused a silent failure if a user deleted all phrases in Step 4.
  celebrationWishPhrases: z
    .array(z.string().max(VALIDATION_LIMITS.CELEBRATION_PHRASE_MAX_LENGTH))
    .max(VALIDATION_LIMITS.CELEBRATION_PHRASES_MAX)
    .optional(),
  creationId: z
    .string()
    .trim()
    .regex(DRAFT_CREATION_ID_REGEX, 'Invalid creation identifier')
    .optional(),
  creationCapability: z
    .string()
    .trim()
    .regex(ANONYMOUS_PUBLISH_CAPABILITY_REGEX, 'Invalid anonymous publication capability')
    .optional(),
})

// Update Schema (strict metadata-only allowlist for authorized PATCH requests)
// Explicitly excludes createdBy, ownership, uniqueUrl, viewCount, isArchived,
// createdDate, contributors, memories, messages, guestbook, and internal database identifiers.
// Bulk item-level memory/message editing is intentionally deferred until dedicated
// attribution-safe item endpoints are implemented.
export const PatchWishBloomSchema = z
  .object({
    recipientName: z
      .string()
      .min(VALIDATION_LIMITS.RECIPIENT_NAME_MIN, ERROR_MESSAGES.REQUIRED_FIELD)
      .max(VALIDATION_LIMITS.RECIPIENT_NAME_MAX)
      .optional(),
    age: z
      .number()
      .int()
      .min(VALIDATION_LIMITS.AGE_MIN)
      .max(VALIDATION_LIMITS.AGE_MAX)
      .optional(),
    creativeAgeDescription: z.string().max(VALIDATION_LIMITS.CREATIVE_AGE_MAX).optional(),
    introMessage: z
      .string()
      .min(
        VALIDATION_LIMITS.INTRO_MESSAGE_MIN,
        `Intro message must be at least ${VALIDATION_LIMITS.INTRO_MESSAGE_MIN} characters`
      )
      .max(VALIDATION_LIMITS.INTRO_MESSAGE_MAX)
      .optional(),
    celebrationWishPhrases: z
      .array(z.string().max(VALIDATION_LIMITS.CELEBRATION_PHRASE_MAX_LENGTH))
      .max(VALIDATION_LIMITS.CELEBRATION_PHRASES_MAX)
      .optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one editable field is required',
  })

export const UpdateWishBloomSchema = PatchWishBloomSchema

// Email Schema
export const SendEmailSchema = z.object({
  recipientEmail: z.string().trim().email(ERROR_MESSAGES.INVALID_EMAIL),
  recipientName: z
    .string()
    .trim()
    .min(1, ERROR_MESSAGES.REQUIRED_FIELD)
    .max(VALIDATION_LIMITS.CONTRIBUTOR_NAME_MAX),
  wishbloomUrl: z.string().trim().url(ERROR_MESSAGES.INVALID_URL),
  senderName: z
    .string()
    .trim()
    .min(1, ERROR_MESSAGES.REQUIRED_FIELD)
    .max(VALIDATION_LIMITS.CONTRIBUTOR_NAME_MAX),
  customMessage: z.string().trim().max(VALIDATION_LIMITS.EMAIL_CUSTOM_MESSAGE_MAX).optional(),
  shareToken: z.string().trim().min(10).max(512).optional(),
})

// Image Upload Schema
export const ImageUploadSchema = z.object({
  file: z
    .instanceof(File)
    .refine(
      (file) => file.size <= FILE_LIMITS.IMAGE_MAX_SIZE_BYTES,
      ERROR_MESSAGES.FILE_TOO_LARGE
    )
    .refine(
      (file) => (FILE_LIMITS.ALLOWED_IMAGE_TYPES as readonly string[]).includes(file.type),
      ERROR_MESSAGES.INVALID_FILE_TYPE
    ),
})

// Export type with required fields properly inferred
export type Contributor = z.infer<typeof ContributorSchema>
export type Memory = z.infer<typeof MemorySchema>
export type Message = z.infer<typeof MessageSchema>
export type CreateWishBloomInput = z.infer<typeof CreateWishBloomSchema>
export type UpdateWishBloomInput = z.infer<typeof UpdateWishBloomSchema>
export type SendEmailInput = z.infer<typeof SendEmailSchema>