import { getCsrfToken as nextAuthGetCsrfToken } from 'next-auth/react'

export interface VerifiedSignOutOptions {
  callbackUrl?: string
  expectedSessionTag?: string
  timeoutMs?: number
  getCsrfToken?: () => Promise<string | undefined>
  fetchImpl?: typeof fetch
  baseOrigin?: string
  onBeforeRequest?: () => void
}

export type VerifiedSignOutErrorCode =
  | 'CSRF_MISSING'
  | 'CSRF_FAILED'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'SESSION_CHANGED'
  | 'REVOCATION_FAILED'
  | 'HTTP_ERROR'
  | 'AMBIGUOUS_RESPONSE'

export type VerifiedSignOutResult =
  | {
      ok: true
      redirectUrl: string
    }
  | {
      ok: false
      code: VerifiedSignOutErrorCode
      status?: number
      error: string
    }

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_FAILURE_MESSAGE =
  'Secure sign-out could not be completed, so your session may still be active. Your local drafts have been kept until sign-out succeeds. Please try again.'

function resolveBaseOrigin(override?: string): string {
  if (override && override.trim()) {
    return override.trim()
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin
  }
  return 'http://localhost:3000'
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  return (error as { name?: unknown }).name === 'AbortError'
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const err = new Error('Sign-out request timed out')
          err.name = 'AbortError'
          reject(err)
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

export function isSafeSameOriginNavigationPath(
  rawUrl: unknown,
  baseOrigin: string
): string | null {
  if (typeof rawUrl !== 'string') {
    return null
  }
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return null
  }
  // Reject protocol-relative or backslash-obfuscated targets before URL parsing
  if (trimmed.startsWith('//') || trimmed.includes('\\')) {
    return null
  }
  try {
    const parsed = new URL(trimmed, baseOrigin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    if (parsed.origin !== baseOrigin) {
      return null
    }
    if (parsed.searchParams.has('csrf') || parsed.searchParams.has('error')) {
      return null
    }
    if (/^\/api\/auth\/(?:signin|signout|error)(?:\/|$)/i.test(parsed.pathname)) {
      return null
    }
    const safePath = `${parsed.pathname}${parsed.search}${parsed.hash}`
    if (!safePath.startsWith('/') || safePath.startsWith('//')) {
      return null
    }
    return safePath
  } catch {
    return null
  }
}

function validateSignOutRedirectUrl(rawUrl: unknown, baseOrigin: string): string | null {
  return isSafeSameOriginNavigationPath(rawUrl, baseOrigin)
}

/**
 * Perform a CSRF-protected NextAuth sign-out and explicitly verify that
 * server-side session revocation succeeded before callers wipe local state,
 * broadcast cross-tab sign-out, or navigate away.
 */
export async function executeVerifiedSignOut(
  options: VerifiedSignOutOptions = {}
): Promise<VerifiedSignOutResult> {
  const callbackUrl = options.callbackUrl ?? '/'
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const fetchFn = options.fetchImpl ?? fetch
  const getCsrf = options.getCsrfToken ?? nextAuthGetCsrfToken
  const baseOrigin = resolveBaseOrigin(options.baseOrigin)

  options.onBeforeRequest?.()

  let csrfToken: string | undefined
  try {
    csrfToken = await withTimeout(Promise.resolve(getCsrf()), timeoutMs)
  } catch (error) {
    if (isAbortError(error)) {
      return {
        ok: false,
        code: 'TIMEOUT',
        error: 'Timed out while preparing secure sign-out. Please try again.',
      }
    }
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      error: DEFAULT_FAILURE_MESSAGE,
    }
  }

  if (typeof csrfToken !== 'string' || !csrfToken.trim()) {
    return {
      ok: false,
      code: 'CSRF_MISSING',
      error: 'Unable to verify sign-out security token. Please retry signing out.',
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    let response: Response
    try {
      response = await fetchFn('/api/auth/signout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        credentials: 'include',
        cache: 'no-store',
        signal: controller.signal,
        body: new URLSearchParams({
          csrfToken: csrfToken.trim(),
          callbackUrl,
          json: 'true',
          ...(options.expectedSessionTag && /^[a-f0-9]{16}$/i.test(options.expectedSessionTag.trim())
            ? { expectedSessionTag: options.expectedSessionTag.trim() }
            : {}),
        }).toString(),
      })
    } catch (error) {
      if (isAbortError(error)) {
        return {
          ok: false,
          code: 'TIMEOUT',
          error: 'Sign-out timed out before the server confirmed session revocation. Please try again.',
        }
      }
      return {
        ok: false,
        code: 'NETWORK_ERROR',
        error: DEFAULT_FAILURE_MESSAGE,
      }
    }

    if (!response.ok) {
      let serverError: string | undefined
      let isRevocationUnavailable = response.status === 503
      let isSessionChanged = false
      try {
        const text = await withTimeout(response.text(), timeoutMs)
        if (text) {
          const parsed = JSON.parse(text) as { code?: unknown; error?: unknown } | null
          if (parsed && typeof parsed === 'object') {
            if (parsed.code === 'SIGNOUT_REVOCATION_UNAVAILABLE') {
              isRevocationUnavailable = true
            }
            if (parsed.code === 'SESSION_CHANGED' && response.status === 409) {
              isSessionChanged = true
            }
            if (typeof parsed.error === 'string' && parsed.error.trim()) {
              serverError = parsed.error.trim()
            }
          }
        }
      } catch (error) {
        if (isAbortError(error)) {
          return {
            ok: false,
            code: 'TIMEOUT',
            error: 'Sign-out timed out before the server response completed. Please try again.',
          }
        }
        // Non-JSON error body; fall through with explicit failure status
      }

      return {
        ok: false,
        code: isSessionChanged
          ? 'SESSION_CHANGED'
          : isRevocationUnavailable
            ? 'REVOCATION_FAILED'
            : 'HTTP_ERROR',
        status: response.status,
        error: serverError || DEFAULT_FAILURE_MESSAGE,
      }
    }

    if (response.redirected) {
      const safeRedirect = validateSignOutRedirectUrl(response.url, baseOrigin)
      if (!safeRedirect) {
        return {
          ok: false,
          code: 'CSRF_FAILED',
          status: response.status,
          error: 'Sign-out verification failed due to an invalid or expired security token. Please retry.',
        }
      }
    }

    let rawText: string
    try {
      rawText = await withTimeout(response.text(), timeoutMs)
    } catch (error) {
      if (isAbortError(error)) {
        return {
          ok: false,
          code: 'TIMEOUT',
          error: 'Sign-out timed out while waiting for server confirmation. Please try again.',
        }
      }
      return {
        ok: false,
        code: 'AMBIGUOUS_RESPONSE',
        status: response.status,
        error: 'Received an incomplete sign-out response from the server. Please retry signing out.',
      }
    }

    let payload: unknown
    try {
      payload = JSON.parse(rawText)
    } catch {
      return {
        ok: false,
        code: 'AMBIGUOUS_RESPONSE',
        status: response.status,
        error: 'Received an unexpected sign-out response from the server. Please retry signing out.',
      }
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        ok: false,
        code: 'AMBIGUOUS_RESPONSE',
        status: response.status,
        error: 'Received an unexpected sign-out response from the server. Please retry signing out.',
      }
    }

    const data = payload as {
      success?: unknown
      revoked?: unknown
      code?: unknown
      url?: unknown
      error?: unknown
    }
    if (data.success === false || data.code === 'SIGNOUT_REVOCATION_UNAVAILABLE') {
      return {
        ok: false,
        code: 'REVOCATION_FAILED',
        status: response.status,
        error:
          typeof data.error === 'string' && data.error.trim()
            ? data.error.trim()
            : DEFAULT_FAILURE_MESSAGE,
      }
    }

    const safeUrl = validateSignOutRedirectUrl(data.url, baseOrigin)
    if (!safeUrl) {
      const isCsrfRedirect =
        typeof data.url === 'string' && /csrf=|error=/i.test(data.url)
      return {
        ok: false,
        code: isCsrfRedirect ? 'CSRF_FAILED' : 'AMBIGUOUS_RESPONSE',
        status: response.status,
        error: isCsrfRedirect
          ? 'Sign-out security token expired or did not match. Please retry signing out.'
          : 'Server did not confirm sign-out completion. Please retry signing out.',
      }
    }

    if (data.success !== true || data.revoked !== true) {
      return {
        ok: false,
        code: 'REVOCATION_FAILED',
        status: response.status,
        error: DEFAULT_FAILURE_MESSAGE,
      }
    }

    return {
      ok: true,
      redirectUrl: safeUrl,
    }
  } finally {
    // Keep timeout active through full response body completion, then release cleanly
    clearTimeout(timer)
  }
}
