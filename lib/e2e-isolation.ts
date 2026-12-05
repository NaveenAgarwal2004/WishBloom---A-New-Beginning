import fs from 'node:fs'
import path from 'node:path'

const SYNTHETIC_PREFIX_PATTERN = /^(ci-|test-|local-|dummy-|mock-)/i
const LOCAL_MONGO_PATTERN = /^mongodb:\/\/(127\.0\.0\.1|localhost|mongodb)(:\d+)?(\/|\?|$)/i
const LOCAL_ORIGIN_PATTERN =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/[^\s]*)?$/i
const REMOTE_HOST_PATTERN =
  /(mongodb\+srv:\/\/|\.mongodb\.net|wishblooms\.in|\.vercel\.app|\.upstash\.io)/i

const SECRET_SERVICE_KEYS = [
  'UPSTASH_REDIS_REST_TOKEN',
  'BREVO_API_KEY',
  'GEMINI_API_KEY',
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'ADMIN_OWNER_KEYS',
] as const

const LOCAL_URL_KEYS = ['NEXTAUTH_URL', 'NEXT_PUBLIC_BASE_URL'] as const

export interface IsolatedEnvValidationOptions {
  env?: Record<string, string | undefined>
  cwd?: string
  envFiles?: readonly string[]
}

interface EnvEntry {
  value: string
  source: string
}

export function parseDotEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {}
  const lines = content.split(/\r?\n/)

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0) continue

    const key = trimmed.slice(0, eqIdx).trim()
    let val = trimmed.slice(eqIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    result[key] = val
  }

  return result
}

function collectEffectiveEnv(options: IsolatedEnvValidationOptions): Map<string, EnvEntry> {
  const effective = new Map<string, EnvEntry>()
  const cwd = options.cwd ?? process.cwd()
  const files = options.envFiles ?? ['.env', '.env.development', '.env.local']

  for (const fileName of files) {
    const fullPath = path.join(cwd, fileName)
    if (!fs.existsSync(fullPath)) continue
    const parsed = parseDotEnvContent(fs.readFileSync(fullPath, 'utf8'))
    for (const [k, v] of Object.entries(parsed)) {
      effective.set(k, { value: v, source: fileName })
    }
  }

  const runtimeEnv = options.env ?? process.env
  for (const [k, v] of Object.entries(runtimeEnv)) {
    if (v !== undefined) {
      effective.set(k, { value: String(v).trim(), source: 'process.env' })
    }
  }

  return effective
}

/**
 * Enforce strict isolation before running Playwright E2E/accessibility suites.
 * There is intentionally NO env bypass flag: tests must never point at remote
 * MongoDB clusters, production domains, or live Upstash/Brevo/Gemini/Cloudinary credentials.
 * Error messages never include raw secret values.
 */
export function validateIsolatedTestEnvironment(
  options: IsolatedEnvValidationOptions = {}
): void {
  const effective = collectEffectiveEnv(options)

  const mongo = effective.get('MONGODB_URI')
  if (mongo && mongo.value !== '') {
    if (REMOTE_HOST_PATTERN.test(mongo.value) || !LOCAL_MONGO_PATTERN.test(mongo.value)) {
      throw new Error(
        `Playwright blocked (${mongo.source}): MONGODB_URI must target an isolated local/container MongoDB instance (localhost, 127.0.0.1, or mongodb).`
      )
    }
  }

  for (const key of LOCAL_URL_KEYS) {
    const entry = effective.get(key)
    if (!entry || entry.value === '') continue
    if (REMOTE_HOST_PATTERN.test(entry.value) || !LOCAL_ORIGIN_PATTERN.test(entry.value)) {
      throw new Error(
        `Playwright blocked (${entry.source}): ${key} must target a localhost/127.0.0.1 test server URL.`
      )
    }
  }

  const allowedOrigins = effective.get('ALLOWED_ORIGINS')
  if (allowedOrigins && allowedOrigins.value !== '') {
    const origins = allowedOrigins.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const origin of origins) {
      if (REMOTE_HOST_PATTERN.test(origin) || !LOCAL_ORIGIN_PATTERN.test(origin)) {
        throw new Error(
          `Playwright blocked (${allowedOrigins.source}): ALLOWED_ORIGINS must only list local test origins.`
        )
      }
    }
  }

  const redisUrl = effective.get('UPSTASH_REDIS_REST_URL')
  if (redisUrl && redisUrl.value !== '') {
    if (REMOTE_HOST_PATTERN.test(redisUrl.value) || !LOCAL_ORIGIN_PATTERN.test(redisUrl.value)) {
      throw new Error(
        `Playwright blocked (${redisUrl.source}): UPSTASH_REDIS_REST_URL must be empty or local in test runs.`
      )
    }
  }

  for (const key of SECRET_SERVICE_KEYS) {
    const entry = effective.get(key)
    if (!entry || entry.value === '') continue
    if (!SYNTHETIC_PREFIX_PATTERN.test(entry.value)) {
      throw new Error(
        `Playwright blocked (${entry.source}): ${key} appears to contain a live service credential. Clear it or override with a synthetic ci-/test-/local- value.`
      )
    }
  }
}
