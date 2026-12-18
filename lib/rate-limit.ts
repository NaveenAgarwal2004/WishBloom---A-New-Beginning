import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'
import { env, isDev } from './env'

export type RateLimitWindow = `${number} ${'s' | 'm' | 'h' | 'd'}`

export interface RateLimitResult {
  success: boolean
  limit: number
  remaining: number
  reset: number
  unavailable?: boolean
}

export interface RateLimitCheckOptions {
  /** Fail closed when true (recommended for sensitive side-effect routes like email) */
  failClosed?: boolean
  /** Timeout (ms) applied to limiter evaluation when failClosed is enabled */
  timeoutMs?: number
  /** Custom rate-limit key overriding IP extraction */
  identifier?: string
}

export interface WithRateLimitOptions extends RateLimitCheckOptions {
  unavailableMessage?: string
}

const WINDOW_UNIT_MS: Record<'s' | 'm' | 'h' | 'd', number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

export function parseWindowMs(windowSize: RateLimitWindow): number {
  const match = /^(\d+)\s+(s|m|h|d)$/.exec(windowSize.trim())
  if (!match) {
    return 60_000
  }
  const amount = Number(match[1])
  const unit = match[2] as 's' | 'm' | 'h' | 'd'
  if (!Number.isFinite(amount) || amount <= 0) {
    return 60_000
  }
  return amount * WINDOW_UNIT_MS[unit]
}

const MAX_MEMORY_CACHE_ENTRIES = 5000

// In-memory rate limiter for development & isolated runs (honors configured limits & windows)
export class MemoryRateLimiter {
  private cache = new Map<string, { count: number; reset: number }>()
  private maxRequests: number
  private windowMs: number

  constructor(maxRequests: number = 100, windowMs: number = 60_000) {
    this.maxRequests = Math.max(1, Math.floor(maxRequests))
    this.windowMs = Math.max(1, Math.floor(windowMs))
  }

  private pruneIfNeeded(now: number): void {
    if (this.cache.size < MAX_MEMORY_CACHE_ENTRIES) {
      return
    }
    for (const [k, v] of this.cache) {
      if (now >= v.reset) {
        this.cache.delete(k)
      }
    }
    if (this.cache.size >= MAX_MEMORY_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey)
      }
    }
  }

  reset(): void {
    this.cache.clear()
  }

  async limit(identifier: string, tokens: number = 1): Promise<RateLimitResult> {
    const requestedTokens = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 1
    const now = Date.now()
    const key = identifier || 'anonymous'
    const data = this.cache.get(key)

    if (!data || now >= data.reset) {
      const resetAt = now + this.windowMs
      if (requestedTokens > this.maxRequests) {
        return {
          success: false,
          limit: this.maxRequests,
          remaining: this.maxRequests,
          reset: resetAt,
        }
      }
      this.pruneIfNeeded(now)
      this.cache.set(key, { count: requestedTokens, reset: resetAt })
      return {
        success: true,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - requestedTokens),
        reset: resetAt,
      }
    }

    if (data.count + requestedTokens > this.maxRequests) {
      return {
        success: false,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - data.count),
        reset: data.reset,
      }
    }

    data.count += requestedTokens
    return {
      success: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - data.count),
      reset: data.reset,
    }
  }
}

// Create rate limiter instance
const DISABLED_REDIS_TOKENS = new Set(['isolated-disabled', 'ci-disabled', 'test-disabled'])
const isRedisEnabled = Boolean(
  env.UPSTASH_REDIS_REST_URL &&
    env.UPSTASH_REDIS_REST_TOKEN &&
    !DISABLED_REDIS_TOKENS.has(env.UPSTASH_REDIS_REST_TOKEN) &&
    !isDev
)

export function buildRateLimiter(windowSize: RateLimitWindow, requests: number) {
  if (isRedisEnabled && env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    return new Ratelimit({
      redis: new Redis({
        url: env.UPSTASH_REDIS_REST_URL,
        token: env.UPSTASH_REDIS_REST_TOKEN,
      }),
      limiter: Ratelimit.slidingWindow(requests, windowSize),
      analytics: true,
    })
  }
  return new MemoryRateLimiter(requests, parseWindowMs(windowSize))
}

let ratelimit: Ratelimit | MemoryRateLimiter

if (isRedisEnabled) {
  // Production: Use Upstash Redis
  ratelimit = buildRateLimiter('1 m', 10)
} else {
  // Development / Isolated Tests: Use configured in-memory limiter
  console.log('⚠️  Using in-memory rate limiter (development mode)')
  ratelimit = new MemoryRateLimiter(100, 60_000)
}

// Rate limit configurations for different endpoints
export const rateLimiters = {
  // Public API endpoints - strict
  public: ratelimit,

  // Authenticated endpoints - more lenient
  authenticated: buildRateLimiter('1 m', 30),

  // Analytics/Vitals endpoints - very lenient (internal use)
  analytics: buildRateLimiter('1 m', 100),

  // WishBloom creation - production-optimized
  // Anonymous users: 5 per hour | Authenticated users: 20 per hour
  wishbloomCreationAnonymous: buildRateLimiter('1 h', 5),

  wishbloomCreationAuthenticated: buildRateLimiter('1 h', 20),

  // Image uploads - reasonable limit
  upload: buildRateLimiter('1 m', 10),

  // Gift sharing emails - fail-closed burst controls across IP, creator, publication, and capability
  email: buildRateLimiter('15 m', 10),
  emailPerCreator: buildRateLimiter('15 m', 25),
  emailPerPublication: buildRateLimiter('15 m', 12),
  emailPerCapability: buildRateLimiter('15 m', 6),
}

// Helper to get identifier from request
export function getIdentifier(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')
  const ip = forwarded ? forwarded.split(',')[0]?.trim() : ''
  return ip || 'anonymous'
}

const DEFAULT_FAIL_CLOSED_TIMEOUT_MS = 2500

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Rate limit check timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

// Helper to check rate limit with explicit fail-open (default) or fail-closed error handling
export async function checkRateLimit(
  request: Request,
  limiter: { limit: (identifier: string) => Promise<RateLimitResult> } = rateLimiters.public,
  options: RateLimitCheckOptions = {}
): Promise<RateLimitResult> {
  const {
    failClosed = false,
    timeoutMs = DEFAULT_FAIL_CLOSED_TIMEOUT_MS,
    identifier: overrideIdentifier,
  } = options

  try {
    const key = overrideIdentifier || getIdentifier(request)
    const rawPromise = Promise.resolve(limiter.limit(key))
    const result = failClosed
      ? await runWithTimeout(rawPromise, timeoutMs)
      : await rawPromise

    if (
      !result ||
      typeof result.success !== 'boolean' ||
      !Number.isFinite(result.limit) ||
      !Number.isFinite(result.remaining) ||
      !Number.isFinite(result.reset)
    ) {
      throw new Error('Malformed rate limiter response')
    }

    return result
  } catch (error) {
    if (failClosed) {
      console.error('❌ Fail-closed rate limiter error:', error instanceof Error ? error.message : 'Unknown error')
      return {
        success: false,
        unavailable: true,
        limit: 0,
        remaining: 0,
        reset: Date.now() + 60_000,
      }
    }

    console.warn('⚠️ Rate limiter check failed, allowing request gracefully:', error)
    return {
      success: true,
      limit: 100,
      remaining: 99,
      reset: Date.now() + 60_000,
    }
  }
}

// Middleware-style helper
export async function withRateLimit(
  request: Request,
  handler: () => Promise<Response>,
  limiter?: { limit: (identifier: string) => Promise<RateLimitResult> },
  options: WithRateLimitOptions = {}
): Promise<Response> {
  const { failClosed = false, timeoutMs, identifier, unavailableMessage } = options

  try {
    const result = await checkRateLimit(request, limiter, {
      failClosed,
      timeoutMs,
      identifier,
    })

    if (result.unavailable) {
      return new Response(
        JSON.stringify({
          success: false,
          code: 'RATE_LIMITER_UNAVAILABLE',
          error:
            unavailableMessage ||
            'Security rate limit verification is temporarily unavailable. Please try again shortly.',
        }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
            'Retry-After': '60',
          },
        }
      )
    }

    const headers = new Headers()
    headers.set('X-RateLimit-Limit', result.limit.toString())
    headers.set('X-RateLimit-Remaining', result.remaining.toString())
    headers.set('X-RateLimit-Reset', new Date(result.reset).toISOString())

    if (!result.success) {
      const retryAfterSeconds = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000))
      return new Response(
        JSON.stringify({
          success: false,
          error: 'Rate limit exceeded',
          retryAfter: new Date(result.reset).toISOString(),
        }),
        {
          status: 429,
          headers: {
            ...Object.fromEntries(headers),
            'Retry-After': String(retryAfterSeconds),
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
          },
        }
      )
    }

    const response = await handler()

    headers.forEach((value, key) => {
      response.headers.set(key, value)
    })

    return response
  } catch (error) {
    if (failClosed) {
      console.error('❌ Fail-closed withRateLimit exception:', error instanceof Error ? error.message : 'Unknown error')
      return new Response(
        JSON.stringify({
          success: false,
          code: 'RATE_LIMITER_UNAVAILABLE',
          error:
            unavailableMessage ||
            'Security rate limit verification is temporarily unavailable. Please try again shortly.',
        }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
            'Retry-After': '60',
          },
        }
      )
    }

    console.error('⚠️ withRateLimit error, proceeding with handler execution:', error)
    return handler()
  }
}
