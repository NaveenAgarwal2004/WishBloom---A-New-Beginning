import { z } from './zod'

const emptyStringToUndefined = (val: unknown) =>
  typeof val === 'string' && val.trim() === '' ? undefined : val

const optionalNonEmptyString = z.preprocess(
  emptyStringToUndefined,
  z.string().min(1).optional()
)

const optionalUrlString = z.preprocess(
  emptyStringToUndefined,
  z.string().url().optional()
)

const envSchema = z.object({
  // Database
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  DB_NAME: z.string().min(1).default('wishbloom'),

  // Cloudinary
  CLOUDINARY_CLOUD_NAME: z.string().min(1, 'CLOUDINARY_CLOUD_NAME is required'),
  CLOUDINARY_API_KEY: z.string().min(1, 'CLOUDINARY_API_KEY is required'),
  CLOUDINARY_API_SECRET: z.string().min(1, 'CLOUDINARY_API_SECRET is required'),

  // Email (Brevo)
  BREVO_API_KEY: z.string().min(1, 'BREVO_API_KEY is required'),
  BREVO_SENDER_EMAIL: z.string().email('BREVO_SENDER_EMAIL must be a valid email'),
  BREVO_SENDER_NAME: z.string().min(1).default('WishBloom'),

  // NextAuth
  NEXTAUTH_SECRET: z.string().min(32, 'NEXTAUTH_SECRET must be at least 32 characters'),
  NEXTAUTH_URL: z.string().url('NEXTAUTH_URL must be a valid URL'),
  
  // Google OAuth (optional; empty string treated as disabled/unset)
  GOOGLE_CLIENT_ID: optionalNonEmptyString,
  GOOGLE_CLIENT_SECRET: optionalNonEmptyString,

  // Explicit trusted admin owner keys (comma-separated, e.g. google:<verified_id>; fail-closed when unset)
  ADMIN_OWNER_KEYS: z.string().optional().default(''),

  // AI Configuration (optional; empty string or whitespace treated as disabled/unset)
  GEMINI_API_KEY: optionalNonEmptyString,

  // Rate Limiting (optional; empty string treated as disabled/unset)
  UPSTASH_REDIS_REST_URL: optionalUrlString,
  UPSTASH_REDIS_REST_TOKEN: optionalNonEmptyString,

  // CORS
  ALLOWED_ORIGINS: z.string().default('http://localhost:3000'),

  // App - ✅ CRITICAL: This is the base URL for the app
  NEXT_PUBLIC_BASE_URL: z.string().url('NEXT_PUBLIC_BASE_URL must be a valid URL'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
})

export type Env = z.infer<typeof envSchema>

export function parseEnv(sourceEnv: Record<string, string | undefined> = process.env): Env {
  try {
    const parsed = envSchema.safeParse(sourceEnv)

    if (!parsed.success) {
      console.error('❌ Invalid environment variables:')
      console.error(JSON.stringify(parsed.error.format(), null, 2))
      
      if (sourceEnv.NODE_ENV === 'development') {
        console.error('\n📋 Required environment variables:')
        console.error('- MONGODB_URI')
        console.error('- CLOUDINARY_CLOUD_NAME')
        console.error('- CLOUDINARY_API_KEY')
        console.error('- CLOUDINARY_API_SECRET')
        console.error('- BREVO_API_KEY')
        console.error('- BREVO_SENDER_EMAIL')
        console.error('- NEXTAUTH_SECRET (must be 32+ characters)')
        console.error('- NEXTAUTH_URL')
        console.error('- NEXT_PUBLIC_BASE_URL ⚠️ CRITICAL FOR PRODUCTION')
        console.error('- GEMINI_API_KEY (optional - for AI message generation)')
        console.error('\n💡 Copy .env.example to .env.local and fill in your values')
      }
      
      throw new Error('Invalid environment variables')
    }

    return parsed.data
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Environment validation failed: ${error.message}`)
    }
    throw error
  }
}

// Validate environment variables
function validateEnv(): Env {
  return parseEnv(process.env)
}

// Server-side environment
function getServerEnv(): Env {
  if (!cachedEnv) {
    cachedEnv = validateEnv()
  }
  return cachedEnv
}

// Client-side environment (only public variables)
// Proper typing instead of `as any`
function getClientEnv(): Env {
  return {
    NEXT_PUBLIC_BASE_URL: process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000',
    NODE_ENV: (process.env.NODE_ENV as 'development' | 'production' | 'test') || 'development',
  } as Env
}

let cachedEnv: Env | null = null

// Main getter
export function getEnv(): Env {
  const isNode = typeof process !== 'undefined' && 
                 process.versions != null && 
                 process.versions.node != null
  
  if (isNode) {
    return getServerEnv()
  } else {
    return getClientEnv()
  }
}

export const env = getEnv()

// Helper to get base URL safely (works in both client & server)
export function getBaseUrl(): string {
  if (typeof window !== 'undefined') {
    // Browser: use window.location.origin
    return window.location.origin
  }
  
  // Server: use NEXT_PUBLIC_BASE_URL or NEXTAUTH_URL
  return process.env.NEXT_PUBLIC_BASE_URL || 
         process.env.NEXTAUTH_URL || 
         'http://localhost:3000'
}

export const isProd = env.NODE_ENV === 'production'
export const isDev = env.NODE_ENV === 'development'
