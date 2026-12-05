import fs from 'node:fs'
import path from 'node:path'

const EXPLICIT_ISOLATED_SENTINELS = new Set(['isolated-disabled', 'ci-disabled', 'test-disabled'])
const SYNTHETIC_PREFIX_PATTERN = /^(ci-|test-|local-|dummy-|mock-|isolated-)/i
const ISOLATED_DB_NAME_PATTERN = /^(wishbloom_(ci_[a-z0-9_]+|test[a-z0-9_]*|e2e[a-z0-9_]*)|test)$/i
const ISOLATED_MONGO_PATTERN =
  /^mongodb:\/\/(127\.0\.0\.1|localhost|mongodb)(:\d+)?\/(wishbloom_(ci_[a-z0-9_]+|test[a-z0-9_]*|e2e[a-z0-9_]*)|test)(\?.*)?$/i
const LOCAL_ORIGIN_PATTERN =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/[^\s]*)?$/i
const REMOTE_HOST_PATTERN =
  /(mongodb\+srv:\/\/|\.mongodb\.net|wishblooms\.in|\.vercel\.app|\.netlify\.app|\.upstash\.io)/i

const EXTERNAL_SERVICE_KEYS = [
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

const GUARDED_DOTENV_KEYS = [
  'MONGODB_URI',
  'DB_NAME',
  'UPSTASH_REDIS_REST_URL',
  ...EXTERNAL_SERVICE_KEYS,
  ...LOCAL_URL_KEYS,
  'ALLOWED_ORIGINS',
] as const

export interface IsolatedEnvValidationOptions {
  env?: Record<string, string | undefined>
  cwd?: string
  serverMode?: 'development' | 'production'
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

/**
 * Reconstruct effective Next.js environment variables matching real Next.js `@next/env`
 * load order (lowest -> highest):
 * .env -> .env.<mode> -> .env.local (when NODE_ENV !== 'test') -> .env.<mode>.local -> process.env.
 */
function collectEffectiveEnv(options: IsolatedEnvValidationOptions): {
  effective: Map<string, EnvEntry>
  dotEnvSources: Map<string, string>
} {
  const effective = new Map<string, EnvEntry>()
  const dotEnvSources = new Map<string, string>()
  const runtimeEnv = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()

  const mode =
    options.serverMode ?? (runtimeEnv.NODE_ENV === 'production' ? 'production' : 'development')
  const nodeEnv = runtimeEnv.NODE_ENV
  const defaultFiles = [
    '.env',
    `.env.${mode}`,
    ...(nodeEnv !== 'test' ? ['.env.local'] : []),
    `.env.${mode}.local`,
  ]
  const files = options.envFiles ?? defaultFiles

  for (const fileName of files) {
    const fullPath = path.join(cwd, fileName)
    if (!fs.existsSync(fullPath)) continue
    const parsed = parseDotEnvContent(fs.readFileSync(fullPath, 'utf8'))
    for (const [k, v] of Object.entries(parsed)) {
      effective.set(k, { value: v, source: fileName })
      if (v.trim() !== '') {
        dotEnvSources.set(k, fileName)
      }
    }
  }

  for (const [k, v] of Object.entries(runtimeEnv)) {
    if (v !== undefined) {
      effective.set(k, { value: String(v).trim(), source: 'process.env' })
    }
  }

  return { effective, dotEnvSources }
}

function isExplicitlyIsolatedServiceValue(val: string): boolean {
  return EXPLICIT_ISOLATED_SENTINELS.has(val) || SYNTHETIC_PREFIX_PATTERN.test(val)
}

/**
 * Enforce strict isolation before running Playwright E2E/accessibility suites.
 * - Requires explicit isolated configuration (`WISHBLOOM_E2E_ISOLATED=true` or `CI=true`)
 *   and does not allow any opt-out bypass flag (`ALLOW_NON_ISOLATED_E2E`).
 * - Blocks un-overridden `.env*` secrets from bleeding into Next.js child processes.
 * - Requires ephemeral local MongoDB DB names and localhost origins.
 * - Error messages never include raw secret values.
 */
export function validateIsolatedTestEnvironment(
  options: IsolatedEnvValidationOptions = {}
): void {
  const runtimeEnv = options.env ?? process.env
  const isExplicitIsolated =
    runtimeEnv.WISHBLOOM_E2E_ISOLATED === 'true' ||
    runtimeEnv.WISHBLOOM_E2E_ISOLATED === '1' ||
    runtimeEnv.CI === 'true'

  if (!isExplicitIsolated) {
    throw new Error(
      'Playwright blocked: explicit isolation flag WISHBLOOM_E2E_ISOLATED=true (or CI=true) is required so E2E/accessibility tests never run accidentally against developer .env.local credentials.'
    )
  }

  const { effective, dotEnvSources } = collectEffectiveEnv(options)

  // Block Next.js .env* inheritance on external/DB keys unless explicitly overridden in process.env.
  for (const key of GUARDED_DOTENV_KEYS) {
    const dotEnvFile = dotEnvSources.get(key)
    if (!dotEnvFile) continue
    const entry = effective.get(key)
    if (!entry || entry.source !== 'process.env') {
      throw new Error(
        `Playwright blocked (${dotEnvFile}): ${key} is populated by ${dotEnvFile} and would be inherited by Next.js. Override ${key} explicitly in process.env with a safe isolated value.`
      )
    }
  }

  const mongo = effective.get('MONGODB_URI')
  if (!mongo || mongo.value === '') {
    throw new Error(
      'Playwright blocked: MONGODB_URI must be explicitly configured to an isolated local/CI test database.'
    )
  }
  if (REMOTE_HOST_PATTERN.test(mongo.value) || !ISOLATED_MONGO_PATTERN.test(mongo.value)) {
    throw new Error(
      `Playwright blocked (${mongo.source}): MONGODB_URI must target a dedicated local ephemeral test database (wishbloom_test, wishbloom_e2e*, or wishbloom_ci_*).`
    )
  }

  // Mongoose separately selects env.DB_NAME (defaulting to 'wishbloom' if omitted).
  // Require DB_NAME to be explicitly non-production and consistent with MONGODB_URI.
  const dbName = effective.get('DB_NAME')
  if (!dbName || dbName.value === '' || !ISOLATED_DB_NAME_PATTERN.test(dbName.value)) {
    throw new Error(
      `Playwright blocked (${dbName?.source ?? 'default'}): DB_NAME must be explicitly set to a dedicated isolated test database (wishbloom_test, wishbloom_e2e*, or wishbloom_ci_*), never 'wishbloom'.`
    )
  }

  let uriDbName = ''
  try {
    uriDbName = new URL(mongo.value).pathname.replace(/^\/+/, '').trim()
  } catch {
    uriDbName = ''
  }
  if (uriDbName && uriDbName !== dbName.value) {
    throw new Error(
      `Playwright blocked: DB_NAME (${dbName.value}) does not match the database in MONGODB_URI (${uriDbName}).`
    )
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

  for (const key of EXTERNAL_SERVICE_KEYS) {
    const entry = effective.get(key)
    if (!entry || entry.value === '') continue
    if (!isExplicitlyIsolatedServiceValue(entry.value)) {
      throw new Error(
        `Playwright blocked (${entry.source}): ${key} appears to contain a live credential. Clear it or override with an explicit isolated sentinel (e.g., isolated-disabled or ci-*).`
      )
    }
  }
}
