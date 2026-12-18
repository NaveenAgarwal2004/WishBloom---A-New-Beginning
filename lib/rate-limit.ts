import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'
import { env, isDev } from './env'

// In-memory rate limiter for development
class MemoryRateLimiter {
  private cache = new Map<string, { count: number; reset: number }>()
  private maxRequests: number

  constructor(maxRequests: number = 100) {
    this.maxRequests = maxRequests
  }

  async limit(identifier: string, tokens: number = 1) {
    const now = Date.now()
    const key = identifier
    const data = this.cache.get(key)

    if (!data || now > data.reset) {
      this.cache.set(key, { count: tokens, reset: now + 60000 }) // 1 minute window
      return { success: true, limit: this.maxRequests, remaining: this.maxRequests - tokens, reset: now + 60000 }
    }

    if (data.count >= this.maxRequests) {
      return { success: false, limit: this.maxRequests, remaining: 0, reset: data.reset }
    }

    data.count += tokens
    return { success: true, limit: this.maxRequests, remaining: this.maxRequests - data.count, reset: data.reset }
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

function buildRateLimiter(windowSize: `${number} ${'s' | 'm' | 'h' | 'd'}`, requests: number) {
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
  return new MemoryRateLimiter()
}

let ratelimit: Ratelimit | MemoryRateLimiter

if (isRedisEnabled) {
  // Production: Use Upstash Redis
  ratelimit = buildRateLimiter('1 m', 10)
} else {
  // Development / Isolated Tests: Use in-memory limiter
  console.log('⚠️  Using in-memory rate limiter (development mode)')
  ratelimit = new MemoryRateLimiter()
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

  // Gift sharing emails - prevent open relay abuse while allowing creator retries
  email: buildRateLimiter('15 m', 10),
}

// Helper to get identifier from request
export function getIdentifier(request: Request): string {
  // Try to get IP from headers
  const forwarded = request.headers.get('x-forwarded-for')
  const ip = forwarded ? forwarded.split(',')[0] : 'anonymous'
  
  // Could also use user ID if authenticated
  return ip
}

// Helper to check rate limit with safe error fallback
export async function checkRateLimit(
  request: Request,
  limiter: Ratelimit | MemoryRateLimiter = rateLimiters.public
): Promise<{ success: boolean; limit: number; remaining: number; reset: number }> {
  try {
    const identifier = getIdentifier(request)
    const result = await limiter.limit(identifier)
    return result
  } catch (error) {
    console.warn('⚠️ Rate limiter check failed, allowing request gracefully:', error)
    return {
      success: true,
      limit: 100,
      remaining: 99,
      reset: Date.now() + 60000,
    }
  }
}

// Middleware-style helper
export async function withRateLimit(
  request: Request,
  handler: () => Promise<Response>,
  limiter?: Ratelimit | MemoryRateLimiter
): Promise<Response> {
  try {
    const result = await checkRateLimit(request, limiter)

    // Add rate limit headers
    const headers = new Headers()
    headers.set('X-RateLimit-Limit', result.limit.toString())
    headers.set('X-RateLimit-Remaining', result.remaining.toString())
    headers.set('X-RateLimit-Reset', new Date(result.reset).toISOString())

    if (!result.success) {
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
            'Content-Type': 'application/json',
          },
        }
      )
    }

    const response = await handler()
    
    // Add rate limit headers to successful response
    headers.forEach((value, key) => {
      response.headers.set(key, value)
    })

    return response
  } catch (error) {
    console.error('⚠️ withRateLimit error, proceeding with handler execution:', error)
    return handler()
  }
}