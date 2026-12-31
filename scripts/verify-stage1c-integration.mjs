#!/usr/bin/env node
/**
 * Reproducible, strictly isolated real-MongoDB integration & outage verification
 * runner for WishBloom Stage 1C / 1C-R1.
 *
 * Usage (CI or local isolated MongoDB):
 *   WISHBLOOM_E2E_ISOLATED=true \
 *   MONGODB_URI=mongodb://127.0.0.1:27017/wishbloom_ci_integration \
 *   DB_NAME=wishbloom_ci_integration \
 *   ... (synthetic external service values only) ...
 *   node scripts/verify-stage1c-integration.mjs
 */

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(__dirname, '..')
const require = createRequire(path.join(REPO, 'package.json'))
const { MongoClient, ObjectId } = require('mongodb')

const ISOLATED_DB_PATTERN = /^wishbloom_(ci|test|e2e)_[a-z0-9_]+$/i
const ISOLATED_MONGO_PATTERN =
  /^mongodb:\/\/(127\.0\.0\.1|localhost|mongodb)(:\d+)?\/(wishbloom_(ci|test|e2e)_[a-z0-9_]+)(\?.*)?$/i
const REMOTE_HOST_PATTERN =
  /(mongodb\+srv:\/\/|\.mongodb\.net|wishblooms\.in|\.vercel\.app|\.netlify\.app|\.upstash\.io)/i
const SYNTHETIC_PREFIX = /^(ci-|test-|local-|dummy-|mock-|isolated-)/i
const SYNTHETIC_EMAIL_PATTERN = /^[^@\s]+@(example\.com|[a-z0-9-]+\.invalid)$/i
const LOOPBACK_URL_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/.*)?$/i
const SENTINELS = new Set(['isolated-disabled', 'ci-disabled', 'test-disabled'])
const KNOWN_DISPOSABLE_COLLECTIONS = new Set([
  'wishblooms',
  'drafts',
  'users',
  'oauth_users',
  'authsessions',
  'emailquotas',
  'accounts',
  'sessions',
  'verificationtokens',
  'blogposts',
  'auditlogs',
])
const ALLOWED_INHERITED_OS_VARS = [
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'SYSTEMDRIVE',
  'SystemDrive',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'LC_ALL',
  'TZ',
  'NODE_PATH',
]
const SESSION_COOKIE_PAIR_REGEX = /^(?:__Secure-)?(?:wb-session\.[a-f0-9]{16}|next-auth\.session-token)=/i
const FLOOR_COOKIE_PAIR_REGEX = /^(?:__Secure-)?wb-floor\.[a-f0-9]{16}=/i

function buildSanitizedBaseEnv(sourceEnv) {
  const out = {}
  for (const key of ALLOWED_INHERITED_OS_VARS) {
    if (typeof sourceEnv[key] === 'string' && sourceEnv[key].length > 0) {
      out[key] = sourceEnv[key]
    }
  }
  return out
}

function assertDisposableDatabaseBeforeReset(db, dbName, env) {
  return (async () => {
    const collections = await db.listCollections({}, { nameOnly: true }).toArray()
    if (collections.length === 0) {
      return
    }

    const unexpected = collections
      .map((c) => c.name)
      .filter((name) => !KNOWN_DISPOSABLE_COLLECTIONS.has(name))
    if (unexpected.length > 0) {
      throw new Error(
        `Refusing to reset database "${dbName}": contains unexpected non-test collection(s): ${unexpected.join(', ')}.`
      )
    }

    if (env.STAGE1C_ALLOW_DISPOSABLE_RESET !== 'true') {
      throw new Error(
        `Refusing to drop non-empty database "${dbName}" (${collections.length} collection(s)). Provide a fresh empty wishbloom_ci_*/wishbloom_test_*/wishbloom_e2e_* database or explicitly set STAGE1C_ALLOW_DISPOSABLE_RESET=true.`
      )
    }

    if (collections.some((c) => c.name === 'users')) {
      const users = await db.collection('users').find({}, { projection: { email: 1 } }).toArray()
      const nonSynthetic = users.filter(
        (u) => typeof u.email !== 'string' || !SYNTHETIC_EMAIL_PATTERN.test(u.email)
      )
      if (nonSynthetic.length > 0) {
        throw new Error(
          `Refusing to reset database "${dbName}": found ${nonSynthetic.length} user record(s) with non-synthetic email addresses.`
        )
      }
    }
  })()
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`)
}

function validateStrictIsolation(env) {
  const isolated =
    env.WISHBLOOM_E2E_ISOLATED === 'true' ||
    env.WISHBLOOM_E2E_ISOLATED === '1' ||
    env.CI === 'true'
  if (!isolated) {
    throw new Error(
      'Blocked: WISHBLOOM_E2E_ISOLATED=true (or CI=true) is required to run real-MongoDB integration tests.'
    )
  }

  const uri = (env.MONGODB_URI || '').trim()
  const dbName = (env.DB_NAME || '').trim()
  if (!uri || REMOTE_HOST_PATTERN.test(uri) || !ISOLATED_MONGO_PATTERN.test(uri)) {
    throw new Error(
      'Blocked: MONGODB_URI must point to an isolated local/CI MongoDB database (wishbloom_ci_*, wishbloom_test_*, or wishbloom_e2e_*).'
    )
  }
  if (!dbName || !ISOLATED_DB_PATTERN.test(dbName)) {
    throw new Error(
      'Blocked: DB_NAME must explicitly name an isolated test database, never production wishbloom.'
    )
  }
  const uriDb = new URL(uri).pathname.replace(/^\/+/, '').trim()
  if (uriDb !== dbName) {
    throw new Error(`Blocked: DB_NAME (${dbName}) does not match MONGODB_URI path (${uriDb}).`)
  }

  const guarded = [
    'CLOUDINARY_CLOUD_NAME',
    'CLOUDINARY_API_KEY',
    'CLOUDINARY_API_SECRET',
    'BREVO_API_KEY',
    'GEMINI_API_KEY',
    'UPSTASH_REDIS_REST_TOKEN',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'ADMIN_OWNER_KEYS',
    'NEXTAUTH_SECRET',
  ]
  for (const key of guarded) {
    const val = (env[key] || '').trim()
    if (!val) continue
    if (!SENTINELS.has(val) && !SYNTHETIC_PREFIX.test(val)) {
      throw new Error(
        `Blocked: ${key} must be empty or a synthetic isolated value (never a live credential).`
      )
    }
  }

  const senderEmail = (env.BREVO_SENDER_EMAIL || '').trim()
  if (senderEmail && !SYNTHETIC_EMAIL_PATTERN.test(senderEmail)) {
    throw new Error(
      'Blocked: BREVO_SENDER_EMAIL must be empty or a synthetic @example.com / *.invalid address.'
    )
  }

  for (const urlKey of ['NEXTAUTH_URL', 'NEXT_PUBLIC_BASE_URL', 'UPSTASH_REDIS_REST_URL']) {
    const val = (env[urlKey] || '').trim()
    if (!val) continue
    if (urlKey === 'UPSTASH_REDIS_REST_URL') {
      throw new Error('Blocked: UPSTASH_REDIS_REST_URL must be empty during isolated integration tests.')
    }
    if (!LOOPBACK_URL_PATTERN.test(val)) {
      throw new Error(`Blocked: ${urlKey} must be empty or a loopback http://127.0.0.1|localhost URL.`)
    }
  }

  const allowedOrigins = (env.ALLOWED_ORIGINS || '').trim()
  if (allowedOrigins) {
    for (const origin of allowedOrigins.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!LOOPBACK_URL_PATTERN.test(origin)) {
        throw new Error('Blocked: ALLOWED_ORIGINS may contain only loopback HTTP origins.')
      }
    }
  }

  return { uri, dbName }
}

/**
 * Lightweight loopback TCP proxy placed between `next start` and isolated MongoDB
 * so genuine connection outages and recoveries can be tested identically on Linux CI
 * and Windows without killing shared service containers.
 */
function createMongoTcpProxy(targetHost, targetPort) {
  let enabled = true
  const sockets = new Set()

  const server = net.createServer((client) => {
    if (!enabled) {
      client.destroy()
      return
    }
    const upstream = net.createConnection({ host: targetHost, port: targetPort })
    sockets.add(client)
    sockets.add(upstream)
    const cleanup = () => {
      sockets.delete(client)
      sockets.delete(upstream)
    }
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.on('close', cleanup)
    upstream.on('close', cleanup)
    client.pipe(upstream)
    upstream.pipe(client)
  })

  return {
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      return server.address().port
    },
    dropAll() {
      enabled = false
      for (const s of sockets) {
        try {
          s.destroy()
        } catch {}
      }
      sockets.clear()
    },
    restore() {
      enabled = true
    },
    async close() {
      this.dropAll()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

function makePayload(recipientName, overrides = {}) {
  return {
    recipientName,
    age: 28,
    creativeAgeDescription: 'Twenty-eight bright chapters',
    introMessage: 'Celebrating all the memories and warmth you bring into our lives.',
    createdBy: { id: 'contrib_0123456789abcdef', name: 'Maya', contributionCount: 1 },
    memories: [
      {
        id: 'mem-1',
        title: 'First Roadtrip',
        description: 'Windows down, singing loudly through the hills.',
        date: '2024-04-10',
        type: 'standard',
        tags: [],
        rotation: 0,
        contributor: { id: 'contrib_0123456789abcdef', name: 'Maya', contributionCount: 1 },
      },
      {
        id: 'mem-2',
        title: 'Bookshop Rain',
        description: 'Shared tea while the storm cleared outside.',
        date: '2024-07-15',
        type: 'featured',
        tags: [],
        rotation: 1,
        contributor: { id: 'contrib_0123456789abcdef', name: 'Maya', contributionCount: 1 },
      },
      {
        id: 'mem-3',
        title: 'Rooftop Sparklers',
        description: 'Laughing under city lights on New Year Eve.',
        date: '2025-01-01',
        type: 'quote',
        tags: [],
        rotation: -1,
        contributor: { id: 'contrib_fedcba9876543210', name: 'Riya', contributionCount: 1 },
      },
    ],
    messages: [
      {
        id: 'msg-1',
        type: 'letter',
        date: '2026-01-01',
        content: 'Wishing you a year filled with calm mornings and unforgettable adventures.',
        signature: 'Maya',
        contributor: { id: 'contrib_0123456789abcdef', name: 'Maya', contributionCount: 1 },
      },
    ],
    celebrationWishPhrases: ['Endless joy!', 'Best year yet!'],
    ...overrides,
  }
}

function decodeToken(token) {
  const part = token.split('.')[1]
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

function randCreationId() {
  return `cr_${crypto.randomBytes(24).toString('hex')}`
}

function randAnonCap() {
  return `ap_${crypto.randomBytes(32).toString('hex')}`
}

function sha256Fingerprint(data) {
  const canonicalize = (v) => {
    if (v instanceof Date) return v.toISOString()
    if (Array.isArray(v)) return v.map(canonicalize)
    if (v && typeof v === 'object') {
      const out = {}
      for (const k of Object.keys(v).sort()) {
        if (v[k] !== undefined) out[k] = canonicalize(v[k])
      }
      return out
    }
    return v
  }
  const canonical = canonicalize({
    recipientName: data.recipientName.trim(),
    age: data.age ?? null,
    creativeAgeDescription: (data.creativeAgeDescription ?? '').trim(),
    introMessage: data.introMessage.trim(),
    createdBy: { id: (data.createdBy.id ?? '').trim(), name: data.createdBy.name.trim() },
    memories: data.memories.map((m) => ({
      id: (m.id ?? '').trim(),
      title: m.title,
      description: m.description,
      date: m.date,
      type: m.type || 'standard',
      imageUrl: m.imageUrl || '',
      tags: Array.isArray(m.tags) ? [...m.tags] : [],
      rotation: m.rotation ?? 0,
      contributor: { id: (m.contributor.id ?? '').trim(), name: m.contributor.name.trim() },
    })),
    messages: data.messages.map((m) => ({
      id: (m.id ?? '').trim(),
      type: m.type,
      date: m.date,
      greeting: m.greeting || '',
      content: m.content,
      closing: m.closing || '',
      signature: m.signature || '',
      title: m.title || '',
      postscript: m.postscript || '',
      audioUrl: m.audioUrl || '',
      contributor: { id: (m.contributor.id ?? '').trim(), name: m.contributor.name.trim() },
    })),
    celebrationWishPhrases: data.celebrationWishPhrases,
  })
  return crypto
    .createHash('sha256')
    .update(`wishbloom:pub-fingerprint:v1\0${JSON.stringify(canonical)}`, 'utf8')
    .digest('hex')
}

async function waitForHttp(url, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url)
      if (r.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

async function stopProcess(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return
  await new Promise((resolve) => {
    proc.once('exit', resolve)
    proc.kill('SIGTERM')
    setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {}
      resolve()
    }, 5000)
  })
}

async function runDbIndexes(env) {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', 'db:indexes'], {
      cwd: REPO,
      env: { ...env, NODE_ENV: 'test' },
      shell: process.platform === 'win32',
      stdio: 'pipe',
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d.toString()))
    child.stderr.on('data', (d) => (out += d.toString()))
    child.on('exit', (code) => {
      if (code === 0) resolve(out)
      else reject(new Error(`db:indexes exited ${code}:\n${out}`))
    })
  })
}

function startNextServer(port, env) {
  const nextBin = path.join(REPO, 'node_modules', 'next', 'dist', 'bin', 'next')
  return spawn(process.execPath, [nextBin, 'start', '-p', String(port), '-H', '127.0.0.1'], {
    cwd: REPO,
    env,
    stdio: 'ignore',
  })
}

async function signUpAndSignIn(baseUrl, email, password, name) {
  const signup = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ name, email, password }),
  })
  assert(signup.status === 201, `signup failed (${signup.status})`)

  const csrfRes = await fetch(`${baseUrl}/api/auth/csrf`)
  const csrfCookies = csrfRes.headers.getSetCookie?.() ?? []
  const { csrfToken } = await csrfRes.json()
  const csrfHeader = csrfCookies.map((c) => c.split(';')[0]).join('; ')

  const loginRes = await fetch(`${baseUrl}/api/auth/callback/credentials`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: baseUrl,
      Cookie: csrfHeader,
    },
    redirect: 'manual',
    body: new URLSearchParams({
      csrfToken,
      email,
      password,
      json: 'true',
      callbackUrl: `${baseUrl}/dashboard`,
    }).toString(),
  })
  const loginCookies = loginRes.headers.getSetCookie?.() ?? []
  const sessionCookie = loginCookies
    .map((c) => c.split(';')[0])
    .find((c) => SESSION_COOKIE_PAIR_REGEX.test(c) && !c.endsWith('='))
  const floorCookie = loginCookies
    .map((c) => c.split(';')[0])
    .find((c) => FLOOR_COOKIE_PAIR_REGEX.test(c) && !c.endsWith('='))
  assert(sessionCookie, `no session cookie returned for ${email} (${loginRes.status})`)
  assert(floorCookie, `no floor cookie returned for ${email} (${loginRes.status})`)
  return sessionCookie
}

async function signInWithCookies(baseUrl, email, password) {
  const csrfRes = await fetch(`${baseUrl}/api/auth/csrf`)
  const csrfCookies = csrfRes.headers.getSetCookie?.() ?? []
  const { csrfToken } = await csrfRes.json()
  const csrfHeader = csrfCookies.map((c) => c.split(';')[0]).join('; ')

  const loginRes = await fetch(`${baseUrl}/api/auth/callback/credentials`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: baseUrl,
      Cookie: csrfHeader,
    },
    redirect: 'manual',
    body: new URLSearchParams({
      csrfToken,
      email,
      password,
      json: 'true',
      callbackUrl: `${baseUrl}/dashboard`,
    }).toString(),
  })
  const loginCookies = (loginRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0])
  const sessionCookie = loginCookies.find((c) => SESSION_COOKIE_PAIR_REGEX.test(c) && !c.endsWith('='))
  const floorCookie = loginCookies.find((c) => FLOOR_COOKIE_PAIR_REGEX.test(c) && !c.endsWith('='))
  assert(sessionCookie && floorCookie, `missing session/floor cookie for ${email}`)
  return { sessionCookie, floorCookie }
}

async function getSessionTag(baseUrl, sessionCookie) {
  const res = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: sessionCookie },
  })
  assert(res.status === 200, `session check failed (${res.status})`)
  const data = await res.json()
  return String(data?.sessionTag || '')
}

async function signOutCookie(baseUrl, sessionCookie, expectedSessionTag) {
  const csrfRes = await fetch(`${baseUrl}/api/auth/csrf`, {
    headers: { Cookie: sessionCookie },
  })
  const csrfCookies = csrfRes.headers.getSetCookie?.() ?? []
  const { csrfToken } = await csrfRes.json()
  const resolvedTag =
    expectedSessionTag !== undefined
      ? expectedSessionTag
      : await getSessionTag(baseUrl, sessionCookie)
  const combinedCookie = [sessionCookie, ...csrfCookies.map((c) => c.split(';')[0])].join('; ')
  const form = new URLSearchParams({
    csrfToken,
    callbackUrl: '/',
    json: 'true',
  })
  if (resolvedTag) {
    form.set('expectedSessionTag', resolvedTag)
  }
  return fetch(`${baseUrl}/api/auth/signout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: baseUrl,
      Cookie: combinedCookie,
    },
    body: form.toString(),
  })
}

async function main() {
  const { uri: directMongoUri, dbName } = validateStrictIsolation(process.env)
  const parsedUri = new URL(directMongoUri)
  const mongoHost = parsedUri.hostname
  const mongoPort = Number(parsedUri.port || 27017)

  const appPort = Number(process.env.STAGE1C_APP_PORT || 3289)
  const baseUrl = `http://127.0.0.1:${appPort}`

  // Require prebuilt Next.js bundle (.next/BUILD_ID)
  if (!fs.existsSync(path.join(REPO, '.next', 'BUILD_ID'))) {
    throw new Error('Missing production build (.next/BUILD_ID). Run npm run build first.')
  }

  const proxy = createMongoTcpProxy(mongoHost, mongoPort)
  const proxyPort = await proxy.start()
  const proxiedMongoUri = `mongodb://127.0.0.1:${proxyPort}/${dbName}`

  const serverEnv = {
    ...buildSanitizedBaseEnv(process.env),
    NODE_ENV: 'production',
    WISHBLOOM_E2E_ISOLATED: 'true',
    MONGODB_URI: proxiedMongoUri,
    DB_NAME: dbName,
    CLOUDINARY_CLOUD_NAME: 'ci-stage1c-cloud',
    CLOUDINARY_API_KEY: 'ci-stage1c-key',
    CLOUDINARY_API_SECRET: 'ci-stage1c-secret',
    BREVO_API_KEY: 'ci-stage1c-brevo-key',
    BREVO_SENDER_EMAIL: 'noreply@ci-stage1c.invalid',
    BREVO_SENDER_NAME: 'WishBloom CI',
    GEMINI_API_KEY: '',
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    ADMIN_OWNER_KEYS: '',
    NEXTAUTH_SECRET: 'ci-only-stage1c-integration-secret-32chars',
    NEXTAUTH_URL: baseUrl,
    NEXT_PUBLIC_BASE_URL: baseUrl,
    ALLOWED_ORIGINS: baseUrl,
  }

  const directEnv = { ...serverEnv, MONGODB_URI: directMongoUri }

  let mongoClient = null
  let nextServer = null

  try {
    mongoClient = await MongoClient.connect(directMongoUri)
    const db = mongoClient.db(dbName)
    await assertDisposableDatabaseBeforeReset(db, dbName, process.env)
    await db.dropDatabase()
    await db.createCollection('wishblooms')

    nextServer = startNextServer(appPort, serverEnv)
    await waitForHttp(`${baseUrl}/api/health`)

    // ---- 1) Cold missing-index, malformed index & missing uniqueUrl_1 tests ----
    const coldCookie = await signUpAndSignIn(baseUrl, `idx-${Date.now()}@example.com`, 'Stage1CPass!123', 'Index Check')

    const missCold = await fetch(`${baseUrl}/api/wishblooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: coldCookie },
      body: JSON.stringify({ ...makePayload('Cold Missing Idx'), creationId: randCreationId() }),
    })
    assert(missCold.status === 503, `cold missing index expected 503, got ${missCold.status}`)
    assert((await db.collection('wishblooms').countDocuments({})) === 0, 'cold missing index wrote doc')

    // Malformed restrictive partialFilterExpression
    await db.collection('wishblooms').createIndex({ uniqueUrl: 1 }, { unique: true, name: 'uniqueUrl_1' })
    await db.collection('wishblooms').createIndex(
      { 'idempotency.ownerScope': 1, 'idempotency.creationId': 1 },
      {
        unique: true,
        name: 'wishbloom_idempotency_owner_creation_unique',
        partialFilterExpression: {
          'idempotency.ownerScope': { $type: 'string' },
          'idempotency.creationId': { $type: 'string' },
          isArchived: false,
        },
      }
    )
    const malformedPartial = await fetch(`${baseUrl}/api/wishblooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: coldCookie },
      body: JSON.stringify({ ...makePayload('Malformed Partial'), creationId: randCreationId() }),
    })
    assert(malformedPartial.status === 503, `restrictive partial index expected 503, got ${malformedPartial.status}`)
    assert((await db.collection('wishblooms').countDocuments({})) === 0, 'malformed index wrote doc')

    // Provision valid indexes via real npm run db:indexes (drop malformed first)
    await db.collection('wishblooms').dropIndex('wishbloom_idempotency_owner_creation_unique')
    await runDbIndexes(directEnv)
    console.log('✅ Cold missing-index & malformed-index fail-closed + db:indexes recovery PASSED')

    // Incompatible collation test on uniqueUrl_1
    await db.collection('wishblooms').dropIndex('uniqueUrl_1')
    await db.collection('wishblooms').createIndex(
      { uniqueUrl: 1 },
      { unique: true, name: 'uniqueUrl_1', collation: { locale: 'en', strength: 2 } }
    )
    const badCollation = await fetch(`${baseUrl}/api/wishblooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: coldCookie },
      body: JSON.stringify({ ...makePayload('Bad Collation'), creationId: randCreationId() }),
    })
    assert(badCollation.status === 503, `bad collation uniqueUrl_1 expected 503, got ${badCollation.status}`)
    await db.collection('wishblooms').dropIndex('uniqueUrl_1')
    await runDbIndexes(directEnv)
    console.log('✅ Malformed uniqueUrl_1 collation fail-closed PASSED')

    // Missing creationId rejected (no legacy fallback)
    const noCid = await fetch(`${baseUrl}/api/wishblooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: coldCookie },
      body: JSON.stringify(makePayload('Missing CID')),
    })
    assert(noCid.status === 400 && (await noCid.json()).code === 'INVALID_CREATION_ID', 'missing creationId must 400')
    assert((await db.collection('wishblooms').countDocuments({})) === 0, 'missing creationId wrote doc')

    // Warm missing-index check (succeed first, then drop index on live server with ZERO restart)
    const warmCid = randCreationId()
    const warmOk = await fetch(`${baseUrl}/api/wishblooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: coldCookie },
      body: JSON.stringify({ ...makePayload('Warm Valid'), creationId: warmCid }),
    })
    assert(warmOk.status === 201, `warm valid publish failed: ${warmOk.status}`)
    const countBeforeWarmDrop = await db.collection('wishblooms').countDocuments({})
    await db.collection('wishblooms').dropIndex('wishbloom_idempotency_owner_creation_unique')
    const warmDropped = await fetch(`${baseUrl}/api/wishblooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: coldCookie },
      body: JSON.stringify({ ...makePayload('Warm Dropped'), creationId: randCreationId() }),
    })
    assert(warmDropped.status === 503, `warm dropped index expected 503, got ${warmDropped.status}`)
    assert((await db.collection('wishblooms').countDocuments({})) === countBeforeWarmDrop, 'warm dropped index wrote doc')
    await runDbIndexes(directEnv)
    console.log('✅ Warm missing-index immediate fail-closed + live recovery PASSED')

    // ---- 2) Repeat ALL 13 scenarios 3x cleanly (fresh server per iteration so IP limits stay intact) ----
    for (let iter = 1; iter <= 3; iter += 1) {
      await stopProcess(nextServer)
      nextServer = startNextServer(appPort, serverEnv)
      await waitForHttp(`${baseUrl}/api/health`)

      const suffix = `${Date.now()}-${iter}-${crypto.randomBytes(3).toString('hex')}`
      const emailA = `int-a-${suffix}@example.com`
      const emailB = `int-b-${suffix}@example.com`
      const cookieA = await signUpAndSignIn(baseUrl, emailA, 'Stage1CPass!123', 'Author A')
      const cookieB = await signUpAndSignIn(baseUrl, emailB, 'Stage1CPass!123', 'Author B')
      const meA = await db.collection('users').findOne({ email: emailA })
      const ownerKeyA = `credentials:${meA._id.toString()}`

      // Scenario 1: Sequential retries (auth) + Scenario 13: email capability jti/iat/exp preserved
      const seqCid = randCreationId()
      const seqPayload = makePayload(`Sequential ${iter}`)
      const s1 = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
        body: JSON.stringify({ ...seqPayload, creationId: seqCid }),
      })
      const s1Json = await s1.json()
      assert(s1.status === 201 && s1Json.replayed === false, `s1 failed: ${s1.status}`)
      const t1 = decodeToken(s1Json.wishbloom.emailCapabilityToken)

      const s2 = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
        body: JSON.stringify({ ...seqPayload, creationId: seqCid }),
      })
      const s2Json = await s2.json()
      assert(s2.status === 200 && s2Json.replayed === true, `s2 failed: ${s2.status}`)
      assert(s2Json.wishbloom.id === s1Json.wishbloom.id, 'seq id mismatch')
      assert(s2Json.wishbloom.uniqueUrl === s1Json.wishbloom.uniqueUrl, 'seq url mismatch')
      assert(s2Json.wishbloom.createdDate === s1Json.wishbloom.createdDate, 'seq date mismatch')
      const t2 = decodeToken(s2Json.wishbloom.emailCapabilityToken)
      assert(t2.jti === t1.jti && t2.iat === t1.iat && t2.exp === t1.exp, 'email jti/iat/exp changed on replay')
      assert((await db.collection('wishblooms').countDocuments({ 'idempotency.creationId': seqCid })) === 1, 'seq dup')

      // Scenario 1 (anon) + missing capability rejected
      const anonCid = randCreationId()
      const anonCap = randAnonCap()
      const anonNoCap = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ ...seqPayload, creationId: anonCid }),
      })
      assert(anonNoCap.status === 400, `anon no cap expected 400, got ${anonNoCap.status}`)
      const a1 = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ ...seqPayload, creationId: anonCid, creationCapability: anonCap }),
      })
      const a1Json = await a1.json()
      const a2 = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ ...seqPayload, creationId: anonCid, creationCapability: anonCap }),
      })
      const a2Json = await a2.json()
      assert(a1.status === 201 && a2.status === 200 && a2Json.replayed === true && a1Json.wishbloom.id === a2Json.wishbloom.id, 'anon replay failed')
      assert((await db.collection('wishblooms').countDocuments({ 'idempotency.creationId': anonCid })) === 1, 'anon dup')

      // Scenario 2: Concurrent direct burst (8 parallel requests)
      const concCid = randCreationId()
      const concPayload = makePayload(`Concurrent ${iter}`)
      const conc = await Promise.all(
        Array.from({ length: 8 }, () =>
          fetch(`${baseUrl}/api/wishblooms`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
            body: JSON.stringify({ ...concPayload, creationId: concCid }),
          }).then(async (r) => ({ status: r.status, body: await r.json() }))
        )
      )
      assert(conc.filter((r) => r.status === 201).length === 1, 'conc burst expected exactly one 201')
      assert(conc.filter((r) => r.status === 200 && r.body.replayed === true).length === 7, 'conc burst expected 7 replays')
      assert(new Set(conc.map((r) => r.body.wishbloom.id)).size === 1, 'conc burst created distinct IDs')
      assert((await db.collection('wishblooms').countDocuments({ 'idempotency.creationId': concCid })) === 1, 'conc dup')

      // Scenario 3A: Direct first -> Draft publish -> retry after draft deletion (durable sourceDraftId!)
      const d2dCid = randCreationId()
      const d2dPayload = makePayload(`Direct First ${iter}`)
      const d2dDraftSave = await fetch(`${baseUrl}/api/drafts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
        body: JSON.stringify({ draftId: null, creationId: d2dCid, payload: d2dPayload }),
      })
      const d2dDraftId = (await d2dDraftSave.json()).draft.id
      const directFirst = await (
        await fetch(`${baseUrl}/api/wishblooms`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
          body: JSON.stringify({ ...d2dPayload, creationId: d2dCid }),
        })
      ).json()
      const draftSecond = await fetch(`${baseUrl}/api/drafts/${d2dDraftId}/publish`, {
        method: 'POST',
        headers: { Origin: baseUrl, Cookie: cookieA },
      })
      const draftSecondJson = await draftSecond.json()
      assert(draftSecond.status === 200 && draftSecondJson.replayed === true && draftSecondJson.wishbloom.id === directFirst.wishbloom.id, 'direct->draft mismatch')
      const postDelRetry = await fetch(`${baseUrl}/api/drafts/${d2dDraftId}/publish`, {
        method: 'POST',
        headers: { Origin: baseUrl, Cookie: cookieA },
      })
      const postDelJson = await postDelRetry.json()
      assert(postDelRetry.status === 200 && postDelJson.replayed === true && postDelJson.wishbloom.id === directFirst.wishbloom.id, 'direct->draft post-delete retry failed!')

      // Scenario 3B: Cross-endpoint race (direct + draft simultaneous)
      const crossCid = randCreationId()
      const crossPayload = makePayload(`Cross Race ${iter}`)
      const crossDraftId = (
        await (
          await fetch(`${baseUrl}/api/drafts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
            body: JSON.stringify({ draftId: null, creationId: crossCid, payload: crossPayload }),
          })
        ).json()
      ).draft.id
      const [rDirect, rDraft] = await Promise.all([
        fetch(`${baseUrl}/api/wishblooms`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
          body: JSON.stringify({ ...crossPayload, creationId: crossCid }),
        }).then(async (r) => ({ status: r.status, body: await r.json() })),
        fetch(`${baseUrl}/api/drafts/${crossDraftId}/publish`, {
          method: 'POST',
          headers: { Origin: baseUrl, Cookie: cookieA },
        }).then(async (r) => ({ status: r.status, body: await r.json() })),
      ])
      assert([200, 201].includes(rDirect.status) && [200, 201].includes(rDraft.status), 'cross race status failed')
      assert(rDirect.body.wishbloom.id === rDraft.body.wishbloom.id, 'cross race id mismatch')
      assert((await db.collection('wishblooms').countDocuments({ 'idempotency.creationId': crossCid })) === 1, 'cross race dup')

      // Scenario 4: Same identity with conflicting payload -> 409 zero leak
      const conflictRes = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
        body: JSON.stringify({ ...makePayload(`Conflict ${iter}`), creationId: crossCid }),
      })
      const conflictText = await conflictRes.text()
      assert(conflictRes.status === 409 && !conflictText.includes(rDirect.body.wishbloom.uniqueUrl), 'conflict leaked or wrong status')

      // Scenario 5: Lost HTTP response after successful DB write (abort client read / discard response -> poll DB -> retry)
      const lostCid = randCreationId()
      const lostPayload = makePayload(`Lost Response ${iter}`)
      const abortCtrl = new AbortController()
      await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        signal: abortCtrl.signal,
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
        body: JSON.stringify({ ...lostPayload, creationId: lostCid }),
      })
        .then(async (res) => {
          abortCtrl.abort() // Simulate dropped connection / lost response before caller processes payload
          await res.body?.cancel?.().catch(() => {})
        })
        .catch(() => {})
      assert((await db.collection('wishblooms').countDocuments({ 'idempotency.creationId': lostCid })) === 1, 'lost response did not commit')
      const lostRetry = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
        body: JSON.stringify({ ...lostPayload, creationId: lostCid }),
      })
      const lostRetryJson = await lostRetry.json()
      assert(lostRetry.status === 200 && lostRetryJson.replayed === true, 'lost response retry must return 200 replayed')
      assert((await db.collection('wishblooms').countDocuments({ 'idempotency.creationId': lostCid })) === 1, 'lost response retry duplicated')

      // Scenario 6: Crash between WishBloom.create and Draft.findOneAndDelete + stale lease reclaim
      const crashCid = randCreationId()
      const crashPayload = makePayload(`Crash Recover ${iter}`)
      const crashDraftId = new ObjectId()
      await db.collection('drafts').insertOne({
        _id: crashDraftId,
        userId: emailA,
        ownership: { type: 'authenticated', ownerKey: ownerKeyA, provider: 'credentials', accountId: meA._id.toString(), verifiedAt: new Date() },
        creationId: crashCid,
        revision: 1,
        publishState: 'publishing',
        publishAttemptId: 'crashed-proc',
        publishAttemptAt: new Date(Date.now() - 120_000),
        payload: crashPayload,
        lastUpdated: new Date(),
        expiresAt: new Date(Date.now() + 86400_000),
      })
      await db.collection('wishblooms').insertOne({
        recipientName: crashPayload.recipientName,
        introMessage: crashPayload.introMessage,
        uniqueUrl: `crsh${iter}${crypto.randomBytes(2).toString('hex')}`,
        ownership: { type: 'authenticated', ownerKey: ownerKeyA, provider: 'credentials', accountId: meA._id.toString(), createdVia: 'draft', verifiedAt: new Date() },
        createdBy: { id: 'p1', name: 'Maya', contributionCount: 1 },
        contributors: [{ id: 'p1', name: 'Maya', contributionCount: 1 }],
        memories: crashPayload.memories,
        messages: crashPayload.messages,
        celebrationWishPhrases: crashPayload.celebrationWishPhrases,
        guestbook: [],
        createdDate: new Date(),
        viewCount: 0,
        isArchived: false,
        idempotency: {
          ownerScope: `auth:${ownerKeyA}`,
          creationId: crashCid,
          payloadFingerprint: sha256Fingerprint(crashPayload),
          sourceDraftId: crashDraftId.toString(),
          emailCapabilityJti: `crashjti_${iter}`,
          finalizedAt: new Date(),
        },
      })
      const recover = await fetch(`${baseUrl}/api/drafts/${crashDraftId.toString()}/publish`, {
        method: 'POST',
        headers: { Origin: baseUrl, Cookie: cookieA },
      })
      assert(recover.status === 200 && (await recover.json()).replayed === true, 'crash recovery failed')
      assert((await db.collection('drafts').findOne({ _id: crashDraftId })) === null, 'leftover draft not finalized')

      // Scenario 6b: Stale lease without WishBloom yet -> reclaims cleanly and publishes once!
      const staleCid = randCreationId()
      const staleDraftId = new ObjectId()
      await db.collection('drafts').insertOne({
        _id: staleDraftId,
        userId: emailA,
        ownership: { type: 'authenticated', ownerKey: ownerKeyA, provider: 'credentials', accountId: meA._id.toString(), verifiedAt: new Date() },
        creationId: staleCid,
        revision: 1,
        publishState: 'publishing',
        publishAttemptId: 'dead-worker-lease',
        publishAttemptAt: new Date(Date.now() - 120_000),
        payload: makePayload(`Stale Lease ${iter}`),
        lastUpdated: new Date(),
        expiresAt: new Date(Date.now() + 86400_000),
      })
      const staleReclaim = await fetch(`${baseUrl}/api/drafts/${staleDraftId.toString()}/publish`, {
        method: 'POST',
        headers: { Origin: baseUrl, Cookie: cookieA },
      })
      assert(staleReclaim.status === 201, `stale lease reclaim expected 201, got ${staleReclaim.status}`)

      // Reset ephemeral in-memory IP rate-limit bucket mid-iteration via fresh server process
      // (preserves production 20/hr publication rate limit without weakening it).
      await stopProcess(nextServer)
      nextServer = startNextServer(appPort, serverEnv)
      await waitForHttp(`${baseUrl}/api/health`)

      // Scenario 6c: postRaceByDraft rejects changed draft content (409, zero slug leak)
      const raceConflictCid = randCreationId()
      const raceConflictDraftId = new ObjectId()
      const raceConflictSlug = `rcfl${iter}${crypto.randomBytes(2).toString('hex')}`
      await db.collection('drafts').insertOne({
        _id: raceConflictDraftId,
        userId: emailA,
        ownership: { type: 'authenticated', ownerKey: ownerKeyA, provider: 'credentials', accountId: meA._id.toString(), verifiedAt: new Date() },
        creationId: randCreationId(),
        revision: 2,
        publishState: 'publishing',
        publishAttemptId: 'active-peer-lease',
        publishAttemptAt: new Date(),
        payload: makePayload(`Edited After Rev1 ${iter}`),
        lastUpdated: new Date(),
        expiresAt: new Date(Date.now() + 86400_000),
      })
      await db.collection('wishblooms').insertOne({
        recipientName: `Rev1 Published ${iter}`,
        introMessage: 'Published earlier from revision 1.',
        uniqueUrl: raceConflictSlug,
        ownership: { type: 'authenticated', ownerKey: ownerKeyA, provider: 'credentials', accountId: meA._id.toString(), createdVia: 'draft', verifiedAt: new Date() },
        createdBy: { id: 'p1', name: 'Maya', contributionCount: 1 },
        contributors: [{ id: 'p1', name: 'Maya', contributionCount: 1 }],
        memories: makePayload(`Rev1 Published ${iter}`).memories,
        messages: makePayload(`Rev1 Published ${iter}`).messages,
        celebrationWishPhrases: ['Joy!'],
        guestbook: [],
        createdDate: new Date(),
        viewCount: 0,
        isArchived: false,
        idempotency: {
          ownerScope: `auth:${ownerKeyA}`,
          creationId: raceConflictCid,
          payloadFingerprint: sha256Fingerprint(makePayload(`Rev1 Published ${iter}`)),
          sourceDraftId: raceConflictDraftId.toString(),
          emailCapabilityJti: `rcfljti_${iter}`,
          finalizedAt: new Date(),
        },
      })
      const raceConflictRes = await fetch(`${baseUrl}/api/drafts/${raceConflictDraftId.toString()}/publish`, {
        method: 'POST',
        headers: { Origin: baseUrl, Cookie: cookieA },
      })
      const raceConflictBody = await raceConflictRes.text()
      assert(
        raceConflictRes.status === 409 &&
          raceConflictBody.includes('PUBLICATION_IDEMPOTENCY_CONFLICT') &&
          !raceConflictBody.includes(raceConflictSlug),
        `postRaceByDraft conflict expected 409 zero-leak, got ${raceConflictRes.status}: ${raceConflictBody}`
      )
      assert((await db.collection('drafts').findOne({ _id: raceConflictDraftId })) !== null, 'edited draft deleted during conflict')

      // Scenario 8 & 10: Independent creator isolation + cross-owner draft 404
      const bOwnRes = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieB },
        body: JSON.stringify({ ...seqPayload, creationId: seqCid }),
      })
      const bOwn = await bOwnRes.json()
      assert(bOwnRes.status === 201 && bOwn.wishbloom?.id, `bOwn failed (${bOwnRes.status}): ${JSON.stringify(bOwn)}`)
      assert(bOwn.wishbloom.id !== s1Json.wishbloom.id, 'User B collided with User A')
      const bTryA = await fetch(`${baseUrl}/api/drafts/${crashDraftId.toString()}/publish`, {
        method: 'POST',
        headers: { Origin: baseUrl, Cookie: cookieB },
      })
      assert(bTryA.status === 404, `User B expected 404 on User A draft, got ${bTryA.status}`)

      // Scenario 9: Revoked session rejected on BOTH direct and draft publish + fail-closed signout tag checks
      const revokedEmail = `rev-${suffix}@example.com`
      const revokedCookie = await signUpAndSignIn(baseUrl, revokedEmail, 'Stage1CPass!123', 'Revoked')
      const missingTagRes = await signOutCookie(baseUrl, revokedCookie, '')
      assert(
        missingTagRes.status === 409 &&
          (missingTagRes.headers.getSetCookie?.() ?? []).length === 0,
        `missing expectedSessionTag must 409 without Set-Cookie, got ${missingTagRes.status}`
      )
      const malformedTagRes = await signOutCookie(baseUrl, revokedCookie, 'not-a-hex-tag')
      assert(
        malformedTagRes.status === 409 &&
          (malformedTagRes.headers.getSetCookie?.() ?? []).length === 0,
        `malformed expectedSessionTag must 409 without Set-Cookie, got ${malformedTagRes.status}`
      )
      const mismatchTagRes = await signOutCookie(baseUrl, revokedCookie, '0000000000000000')
      assert(
        mismatchTagRes.status === 409 &&
          (mismatchTagRes.headers.getSetCookie?.() ?? []).length === 0,
        `mismatched expectedSessionTag must 409 without Set-Cookie, got ${mismatchTagRes.status}`
      )
      const stillActive = await fetch(`${baseUrl}/api/drafts`, { headers: { Cookie: revokedCookie } })
      assert(stillActive.status === 200, 'rejected signout must not revoke session')
      // Per-session cookie coexistence: newer revokedCookie wins over older cookieB when both are sent
      const combinedAB = `${cookieB}; ${revokedCookie}`
      const abSignOut = await signOutCookie(
        baseUrl,
        combinedAB,
        await getSessionTag(baseUrl, cookieB)
      )
      assert(abSignOut.status === 409, `older tag signout with newer cookie present must 409, got ${abSignOut.status}`)
      assert((await fetch(`${baseUrl}/api/drafts`, { headers: { Cookie: revokedCookie } })).status === 200, 'newer session revoked wrongly')
      assert((await fetch(`${baseUrl}/api/drafts`, { headers: { Cookie: cookieB } })).status === 200, 'cookieB revoked wrongly')
      const revSignOut = await signOutCookie(baseUrl, revokedCookie)
      assert(revSignOut.status === 200, 'revoked setup sign-out failed')
      const revSetCookieNames = (revSignOut.headers.getSetCookie?.() ?? []).map((c) => c.split('=')[0])
      const expectedRevName = revokedCookie.split('=')[0]
      assert(
        revSetCookieNames.includes(expectedRevName) &&
          revSetCookieNames
            .filter((n) => /session/i.test(n))
            .every((n) => n === expectedRevName) &&
          revSetCookieNames.every((n) => !/wb-floor\./i.test(n)),
        `sign-out must only clear the exact revoked wb-session cookie (keeping wb-floor), got: ${revSetCookieNames.join(', ')}`
      )

      // Stage 1C-R3: simultaneous login callbacks & externally revoked newer session cannot resurrect older cookie
      const [sim1, sim2] = await Promise.all([
        signInWithCookies(baseUrl, emailA, 'Stage1CPass!123'),
        signInWithCookies(baseUrl, emailB, 'Stage1CPass!123'),
      ])
      const f1Val = sim1.floorCookie.split('=')[1]
      const f2Val = sim2.floorCookie.split('=')[1]
      assert(
        /^v1\.\d{12,15}\.[A-Za-z0-9_-]{43}$/.test(f1Val) &&
          /^v1\.\d{12,15}\.[A-Za-z0-9_-]{43}$/.test(f2Val),
        'floor cookies must carry signed v1.<ms>.<sig> format'
      )
      const f1Ms = Number.parseInt(f1Val.split('.')[1], 10)
      const f2Ms = Number.parseInt(f2Val.split('.')[1], 10)
      const simTag1 = sim1.sessionCookie.split('=')[0].split('.')[1]
      const simTag2 = sim2.sessionCookie.split('=')[0].split('.')[1]
      const sim1Wins = f1Ms > f2Ms || (f1Ms === f2Ms && simTag1 > simTag2)
      const olderSim = sim1Wins ? sim2 : sim1
      const newerSim = sim1Wins ? sim1 : sim2
      const combinedSim = `${olderSim.sessionCookie}; ${olderSim.floorCookie}; ${newerSim.sessionCookie}; ${newerSim.floorCookie}`
      const newerTag = await getSessionTag(baseUrl, newerSim.sessionCookie)
      const simSess = await (await fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: combinedSim } })).json()
      assert(simSess?.sessionTag === newerTag, 'simultaneous login did not select winning session')
      // Externally revoke the EXACT newer session in MongoDB (matching newerTag), then check combined jar -> MUST NOT fall back to older!
      const meB = await db.collection('users').findOne({ email: emailB })
      const candidateRows = await db
        .collection('authsessions')
        .find({
          ownerKey: { $in: [`credentials:${meA._id.toString()}`, `credentials:${meB._id.toString()}`] },
          status: 'active',
        })
        .toArray()
      const newerSessionRow = candidateRows.find(
        (row) =>
          crypto
            .createHash('sha256')
            .update(`wishbloom:ui-tag:v1:${row._id}`)
            .digest('hex')
            .slice(0, 16) === newerTag
      )
      assert(newerSessionRow, 'missing active newer authsession row matching newerTag')
      await db.collection('authsessions').updateOne({ _id: newerSessionRow._id }, { $set: { status: 'revoked', revokedAt: new Date() } })
      const afterExtRevoke = await (await fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: combinedSim } })).json()
      assert(!afterExtRevoke?.user, 'externally revoked newer session resurrected older session!')
      const afterExtRevokeNoNewerCookie = await (
        await fetch(`${baseUrl}/api/auth/session`, {
          headers: { Cookie: `${olderSim.sessionCookie}; ${olderSim.floorCookie}; ${newerSim.floorCookie}` },
        })
      ).json()
      assert(!afterExtRevokeNoNewerCookie?.user, 'removing newer cookie resurrected older session despite wb-floor!')
      // Independent session on another device (without newer floor) stays usable if older sid is still active
      // Even with a forged unsigned or tampered floor watermark injected, legitimate active session must NOT be blocked
      const dev2Res = await fetch(`${baseUrl}/api/auth/session`, {
        headers: {
          Cookie: `${olderSim.sessionCookie}; ${olderSim.floorCookie}; wb-floor.ffffffffffffffff=9999999999999; wb-floor.eeeeeeeeeeeeeeee=v1.${Date.now()}.${'A'.repeat(43)}`,
        },
      })
      assert(Boolean((await dev2Res.json())?.user), 'independent other-device session was wrongly broken or blocked by forged floor')
      const revCountBefore = await db.collection('wishblooms').countDocuments({})
      const revDirect = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: revokedCookie },
        body: JSON.stringify({ ...makePayload(`Revoked ${iter}`), creationId: randCreationId() }),
      })
      const revDraft = await fetch(`${baseUrl}/api/drafts/${d2dDraftId}/publish`, {
        method: 'POST',
        headers: { Origin: baseUrl, Cookie: revokedCookie },
      })
      assert(revDirect.status === 401 && (await revDirect.json()).code === 'SESSION_REVOKED', 'revoked direct must 401 SESSION_REVOKED')
      assert(revDraft.status === 401 && (await revDraft.json()).code === 'SESSION_REVOKED', 'revoked draft must 401 SESSION_REVOKED')
      assert((await db.collection('wishblooms').countDocuments({})) === revCountBefore, 'revoked session wrote doc')

      // Scenario 11: Archived replay (409, zero leak) + permanently deleted publication (404, no resurrection)
      await db.collection('wishblooms').updateOne(
        { _id: new ObjectId(s1Json.wishbloom.id) },
        { $set: { isArchived: true } }
      )
      const archRes = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
        body: JSON.stringify({ ...seqPayload, creationId: seqCid }),
      })
      const archText = await archRes.text()
      assert(archRes.status === 409 && archText.includes('PUBLICATION_ARCHIVED') && !archText.includes(s1Json.wishbloom.uniqueUrl), 'archived replay failed')

      await db.collection('wishblooms').deleteOne({ _id: new ObjectId(directFirst.wishbloom.id) })
      const deletedDraftRetry = await fetch(`${baseUrl}/api/drafts/${d2dDraftId}/publish`, {
        method: 'POST',
        headers: { Origin: baseUrl, Cookie: cookieA },
      })
      assert(deletedDraftRetry.status === 404, `hard-deleted draft retry expected 404, got ${deletedDraftRetry.status}`)

      // Scenario 12: Brand new creation succeeds with distinct ID
      const newRes = await fetch(`${baseUrl}/api/wishblooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieA },
        body: JSON.stringify({ ...makePayload(`New ${iter}`), creationId: randCreationId() }),
      })
      const newJson = await newRes.json()
      assert(newRes.status === 201 && newJson.replayed === false && newJson.wishbloom.id !== s1Json.wishbloom.id, 'new creation failed')

      // Legacy draft lacking creationId converges atomically
      const legacyDraftId = new ObjectId()
      await db.collection('drafts').insertOne({
        _id: legacyDraftId,
        userId: emailA,
        ownership: { type: 'authenticated', ownerKey: ownerKeyA, provider: 'credentials', accountId: meA._id.toString(), verifiedAt: new Date() },
        revision: 1,
        payload: makePayload(`Legacy ${iter}`),
        lastUpdated: new Date(),
        expiresAt: new Date(Date.now() + 86400_000),
      })
      const legRes = await Promise.all([
        fetch(`${baseUrl}/api/drafts/${legacyDraftId.toString()}/publish`, { method: 'POST', headers: { Origin: baseUrl, Cookie: cookieA } }),
        fetch(`${baseUrl}/api/drafts/${legacyDraftId.toString()}/publish`, { method: 'POST', headers: { Origin: baseUrl, Cookie: cookieA } }),
      ])
      assert(legRes.some((r) => r.status === 201), 'legacy draft publish missing 201')
      assert((await db.collection('wishblooms').countDocuments({ 'idempotency.sourceDraftId': legacyDraftId.toString() })) === 1, 'legacy draft dup')

      console.log(`✅ Integration Iteration ${iter}/3 PASSED (Scenarios 1–6b, 8–13, legacy draft)`)
    }

    // ---- 3) Real TCP DB outage during publish & sign-out -> recovery -> retry ----
    await stopProcess(nextServer)
    nextServer = startNextServer(appPort, serverEnv)
    await waitForHttp(`${baseUrl}/api/health`)

    const outEmail = `outage-${Date.now()}@example.com`
    const outCookie = await signUpAndSignIn(baseUrl, outEmail, 'OutagePass!123', 'Outage User')
    const outTag = await getSessionTag(baseUrl, outCookie)
    const countBeforeOutage = await db.collection('wishblooms').countDocuments({})

    proxy.dropAll()
    const outPub = await fetch(`${baseUrl}/api/wishblooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: outCookie },
      body: JSON.stringify({ ...makePayload('Outage Pub'), creationId: randCreationId() }),
    })
    assert(outPub.status === 503, `outage publish expected 503, got ${outPub.status}`)

    const outSignOut = await signOutCookie(baseUrl, outCookie, outTag)
    assert(outSignOut.status === 503, `outage sign-out expected 503, got ${outSignOut.status}`)

    proxy.restore()
    assert((await db.collection('wishblooms').countDocuments({})) === countBeforeOutage, 'outage wrote doc')

    const retrySignOut = await signOutCookie(baseUrl, outCookie, outTag)
    assert(retrySignOut.status === 200, `recovery sign-out expected 200, got ${retrySignOut.status}`)
    const afterRevoke = await fetch(`${baseUrl}/api/drafts`, { headers: { Cookie: outCookie } })
    assert(afterRevoke.status === 401 && (await afterRevoke.json()).code === 'SESSION_REVOKED', 'post-recovery replay must 401 SESSION_REVOKED')
    console.log('✅ Real TCP MongoDB outage -> 503 zero-write -> recovery -> retry PASSED')

    // ---- 4) WB-011 Account identity integrity on real MongoDB ----
    require('ts-node').register({
      project: path.join(REPO, 'tsconfig.scripts.json'),
      transpileOnly: true,
    })
    const {
      ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME,
      BINARY_COLLATION,
      AccountBindingConflictError,
      AccountIndexUnavailableError,
      InvalidAccountReferenceError,
      OAUTH_USERS_COLLECTION,
      OAUTH_USERS_EMAIL_UNIQUE_INDEX_NAME,
      WISHBLOOM_AUTH_COLLECTIONS,
      WishBloomMongoDBAdapter,
    } = require(path.join(REPO, 'lib', 'auth-mongodb-adapter.ts'))
    const {
      computeInventoryFingerprint,
      runLegacyOAuthMigration,
    } = require(path.join(REPO, 'scripts', 'migrate-legacy-oauth-identities.ts'))
    const { compareLegacyAndTargetAuthRecords } = require(
      path.join(REPO, 'scripts', 'preflight-auth-integrity.ts')
    )
    const { resolveVerifiedMongoDbName } = require(path.join(REPO, 'lib', 'mongodb-config.ts'))

    const resolvedCheck = resolveVerifiedMongoDbName({ uri: directMongoUri, configuredDbName: dbName })
    assert(resolvedCheck.dbName === dbName, 'resolveVerifiedMongoDbName mismatch')

    const accountsCol = db.collection('accounts')
    const usersCol = db.collection('users')
    const adapter = WishBloomMongoDBAdapter(Promise.resolve(mongoClient), {
      databaseName: dbName,
    })

    const user1 = await adapter.createUser({
      name: 'Integ Owner 1',
      email: `acct-int-1-${Date.now()}@example.com`,
      emailVerified: new Date(),
    })
    const user2 = await adapter.createUser({
      name: 'Integ Owner 2',
      email: `acct-int-2-${Date.now()}@example.com`,
      emailVerified: new Date(),
    })

    // Concurrent same-owner linkAccount converges to 1 doc
    const sameOwnerKey = { provider: 'google', providerAccountId: `g-same-${Date.now()}` }
    const sameOwnerResults = await Promise.all([
      adapter.linkAccount({ userId: user1.id, type: 'oauth', ...sameOwnerKey }),
      adapter.linkAccount({ userId: user1.id, type: 'oauth', ...sameOwnerKey }),
    ])
    assert(
      sameOwnerResults.every((r) => r.userId === user1.id),
      'same-owner concurrent linkAccount did not converge cleanly'
    )
    assert(
      (await accountsCol.countDocuments(sameOwnerKey)) === 1,
      'same-owner concurrent linkAccount created duplicate doc'
    )

    // Concurrent conflicting-owner linkAccount binds exactly one winner & never overwrites
    const conflictKey = { provider: 'google', providerAccountId: `g-conflict-${Date.now()}` }
    const conflictSettled = await Promise.allSettled([
      adapter.linkAccount({ userId: user1.id, type: 'oauth', ...conflictKey }),
      adapter.linkAccount({ userId: user2.id, type: 'oauth', ...conflictKey }),
    ])
    assert(
      conflictSettled.filter((r) => r.status === 'fulfilled').length === 1 &&
        conflictSettled.filter(
          (r) => r.status === 'rejected' && r.reason instanceof AccountBindingConflictError
        ).length === 1,
      'conflicting concurrent linkAccount must produce 1 fulfilled and 1 AccountBindingConflictError'
    )
    assert(
      (await accountsCol.countDocuments(conflictKey)) === 1,
      'conflicting concurrent linkAccount wrote duplicate doc'
    )
    const boundOwnerAfterRace = await adapter.getUserByAccount(conflictKey)
    const losingOwnerId = boundOwnerAfterRace.id === user1.id ? user2.id : user1.id
    let conflictThrown = false
    try {
      await adapter.linkAccount({ userId: losingOwnerId, type: 'oauth', ...conflictKey })
    } catch (e) {
      conflictThrown = e instanceof AccountBindingConflictError
    }
    assert(conflictThrown, 'subsequent conflicting linkAccount must throw AccountBindingConflictError')
    assert(
      (await adapter.getUserByAccount(conflictKey)).id === boundOwnerAfterRace.id,
      'conflicting linkAccount altered original binding'
    )

    // Reject malformed and nonexistent foreign userIds without creating replacement ObjectIds
    const countBeforeBadRefs = await accountsCol.countDocuments({})
    for (const badUserId of ['not-an-object-id', new ObjectId().toHexString()]) {
      let badRefThrown = false
      try {
        await adapter.linkAccount({
          userId: badUserId,
          type: 'oauth',
          provider: 'google',
          providerAccountId: `g-bad-${Date.now()}-${Math.random()}`,
        })
      } catch (e) {
        badRefThrown = e instanceof InvalidAccountReferenceError
      }
      assert(badRefThrown, `malformed/nonexistent userId (${badUserId}) must throw InvalidAccountReferenceError`)
    }
    assert(
      (await accountsCol.countDocuments({})) === countBeforeBadRefs,
      'invalid foreign userId mutated accounts collection'
    )

    // Missing / malformed unique index fails closed (zero writes) + ambiguous legacy binding rejected
    await accountsCol.dropIndex(ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME)
    let missingIdxThrown = false
    try {
      await adapter.getUserByAccount(sameOwnerKey)
    } catch (e) {
      missingIdxThrown = e instanceof AccountIndexUnavailableError
    }
    assert(missingIdxThrown, 'missing accounts unique index must fail closed on getUserByAccount')

    // Recreate with incompatible case-insensitive collation -> must still fail closed
    await accountsCol.createIndex(
      { provider: 1, providerAccountId: 1 },
      {
        unique: true,
        name: ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME,
        collation: { locale: 'en', strength: 2 },
      }
    )
    let badCollationThrown = false
    try {
      await adapter.linkAccount({
        userId: user1.id,
        type: 'oauth',
        provider: 'google',
        providerAccountId: `g-badcol-${Date.now()}`,
      })
    } catch (e) {
      badCollationThrown = e instanceof AccountIndexUnavailableError
    }
    assert(badCollationThrown, 'case-insensitive accounts index collation must fail closed')

    // Insert ambiguous legacy duplicate binding while index dropped, then restore non-unique & verify rejection
    await accountsCol.dropIndex(ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME)
    const ambigKey = { provider: 'google', providerAccountId: `g-ambig-${Date.now()}` }
    await accountsCol.insertMany([
      { _id: new ObjectId(), userId: new ObjectId(user1.id), type: 'oauth', ...ambigKey },
      { _id: new ObjectId(), userId: new ObjectId(user2.id), type: 'oauth', ...ambigKey },
    ])
    await accountsCol.createIndex(
      { provider: 1, providerAccountId: 1 },
      { unique: false, name: ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME }
    )
    let nonUniqueThrown = false
    try {
      await adapter.getUserByAccount(ambigKey)
    } catch (e) {
      nonUniqueThrown = e instanceof AccountIndexUnavailableError
    }
    assert(nonUniqueThrown, 'non-unique accounts index must fail closed')

    // Restore valid unique index after removing synthetic ambiguous docs
    await accountsCol.deleteMany(ambigKey)
    await accountsCol.dropIndex(ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME)
    await accountsCol.createIndex(
      { provider: 1, providerAccountId: 1 },
      {
        unique: true,
        name: ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME,
        collation: BINARY_COLLATION,
      }
    )
    assert(
      (await adapter.getUserByAccount(sameOwnerKey)).id === user1.id,
      'accounts index recovery failed'
    )

    // Non-binary collection default collation + explicit binary unique index regression:
    // proves lookups, conflict reconciliation, and unlinking use binary collation and keep case-distinct IDs separate.
    const ciColName = 'accounts_ci_collation_test'
    await db.dropCollection(ciColName).catch(() => {})
    await db.createCollection(ciColName, { collation: { locale: 'en', strength: 2 } })
    const ciCol = db.collection(ciColName)
    await ciCol.createIndex(
      { provider: 1, providerAccountId: 1 },
      {
        unique: true,
        name: ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME,
        collation: BINARY_COLLATION,
      }
    )
    const ciAdapter = WishBloomMongoDBAdapter(Promise.resolve(mongoClient), {
      databaseName: dbName,
      collections: { Accounts: ciColName },
    })
    const upperKey = { provider: 'google', providerAccountId: 'Sub-Case-ABC' }
    const lowerKey = { provider: 'google', providerAccountId: 'sub-case-abc' }
    await ciAdapter.linkAccount({ userId: user1.id, type: 'oauth', ...upperKey })
    await ciAdapter.linkAccount({ userId: user2.id, type: 'oauth', ...lowerKey })
    assert((await ciAdapter.getUserByAccount(upperKey)).id === user1.id, 'binary lookup upper mismatch')
    assert((await ciAdapter.getUserByAccount(lowerKey)).id === user2.id, 'binary lookup lower mismatch')
    // Idempotent retry on upperKey succeeds for user1; conflict for user2 fails without altering lowerKey
    assert((await ciAdapter.linkAccount({ userId: user1.id, type: 'oauth', ...upperKey })).userId === user1.id, 'binary same-owner retry failed')
    let ciConflict = false
    try {
      await ciAdapter.linkAccount({ userId: user2.id, type: 'oauth', ...upperKey })
    } catch (e) {
      ciConflict = e instanceof AccountBindingConflictError
    }
    assert(ciConflict, 'binary conflict check failed on non-binary collection')
    // Unlink lowerKey removes ONLY lowerKey, leaving upperKey intact
    await ciAdapter.unlinkAccount(lowerKey)
    assert((await ciAdapter.getUserByAccount(lowerKey)) === null, 'binary unlink did not remove lowerKey')
    assert((await ciAdapter.getUserByAccount(upperKey)).id === user1.id, 'binary unlink removed wrong-case account')
    // Stored 24-hex string foreign userId fails closed
    await ciCol.insertOne({ _id: new ObjectId(), userId: user1.id, type: 'oauth', provider: 'google', providerAccountId: 'str-hex-sub' })
    let strHexRejected = false
    try {
      await ciAdapter.getUserByAccount({ provider: 'google', providerAccountId: 'str-hex-sub' })
    } catch (e) {
      strHexRejected = e instanceof InvalidAccountReferenceError
    }
    assert(strHexRejected, 'stored 24-hex string userId must fail closed')
    await db.dropCollection(ciColName)

    // Cleanup synthetic users
    await accountsCol.deleteMany({ userId: { $in: [new ObjectId(user1.id), new ObjectId(user2.id)] } })
    await usersCol.deleteMany({ _id: { $in: [new ObjectId(user1.id), new ObjectId(user2.id)] } })
    console.log('✅ Account identity integrity (atomic same/conflict link, binary collation on non-binary collection, bad refs, index fail-closed & recovery) PASSED')

    // ---- 5) Genuine pre-WB-001 legacy ownership compatibility & split-DB migration rehearsal ----
    const legacySrcDbName = `${dbName}_legacy_src`
    assert(ISOLATED_DB_PATTERN.test(legacySrcDbName), 'legacySrcDbName must match isolated pattern')
    const legacySrcDb = mongoClient.db(legacySrcDbName)

    const credOverlapEmail = `overlap-${Date.now()}@example.com`
    const credCollideEmail = `collide-main-${Date.now()}@example.com`
    const credCollideId = new ObjectId()
    const credOverlapId = new ObjectId()
    await usersCol.insertMany([
      {
        _id: credOverlapId,
        name: 'Cred Overlap',
        email: credOverlapEmail,
        hashedPassword: 'synthetic-bcrypt-placeholder',
        role: 'user',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        _id: credCollideId,
        name: 'Cred Collide',
        email: credCollideEmail,
        hashedPassword: 'synthetic-bcrypt-placeholder',
        role: 'user',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ])

    // 5a) Genuine pre-WB-001 records (NO ownership, NO creationId, NO revision)
    const preWbSlug = `legacy-pub-${Date.now()}`
    const preWbWishBloomId = new ObjectId()
    await db.collection('wishblooms').insertOne({
      _id: preWbWishBloomId,
      recipientName: 'Legacy Gift Recipient',
      introMessage: 'Preserved pre-WB-001 keepsake message.',
      uniqueUrl: preWbSlug,
      createdBy: { id: credOverlapId.toString(), name: 'Legacy Creator', email: credOverlapEmail, contributionCount: 1 },
      contributors: [{ id: credOverlapId.toString(), name: 'Legacy Creator', contributionCount: 1 }],
      memories: [],
      messages: [],
      celebrationWishPhrases: ['Happy Birthday'],
      createdDate: new Date('2026-01-15T12:00:00.000Z'),
      viewCount: 3,
      isArchived: false,
    })

    const preWbDraftId = new ObjectId()
    const preWbAmbigDraftId = new ObjectId()
    await db.collection('drafts').insertMany([
      {
        _id: preWbDraftId,
        userId: credOverlapEmail,
        step: 2,
        progress: 33,
        payload: { recipientName: 'Unverified Legacy Draft', createdBy: { id: credOverlapId.toString(), name: 'Legacy', email: credOverlapEmail } },
        lastUpdated: new Date(),
        expiresAt: new Date(Date.now() + 86400_000),
      },
      {
        _id: preWbAmbigDraftId,
        userId: credCollideEmail,
        step: 1,
        progress: 16,
        payload: { recipientName: 'Ambiguous Draft', createdBy: { id: 'client-supplied', name: 'Other', email: credOverlapEmail } },
        lastUpdated: new Date(),
        expiresAt: new Date(Date.now() + 86400_000),
      },
    ])

    // Sign in as a real credentials user whose _id/email ALSO match a genuine pre-WB-001 draft & WishBloom
    // (NO ownership metadata) — verifies zero automatic mutation rights from historical client-supplied IDs or unverified emails!
    const legProbeEmail = `leg-probe-${Date.now()}@example.com`
    const legProbeCookie = await signUpAndSignIn(baseUrl, legProbeEmail, 'ValidPassword123!', 'Leg Probe')
    const legProbeUser = await usersCol.findOne({ email: legProbeEmail })
    assert(legProbeUser?._id, 'legProbeUser missing')

    const ownLegacyWbSlug = `legacy-self-${Date.now()}`
    const ownLegacyWbId = new ObjectId()
    await db.collection('wishblooms').insertOne({
      _id: ownLegacyWbId,
      recipientName: 'Self Legacy Gift',
      introMessage: 'Pre-WB-001 gift with matching createdBy.id only.',
      uniqueUrl: ownLegacyWbSlug,
      createdBy: { id: legProbeUser._id.toString(), name: 'Leg Probe', email: legProbeEmail, contributionCount: 1 },
      contributors: [{ id: legProbeUser._id.toString(), name: 'Leg Probe', contributionCount: 1 }],
      memories: [],
      messages: [],
      celebrationWishPhrases: ['Happy Birthday'],
      createdDate: new Date('2026-01-16T12:00:00.000Z'),
      viewCount: 1,
      isArchived: false,
    })
    const ownLegacyDraftId = new ObjectId()
    await db.collection('drafts').insertOne({
      _id: ownLegacyDraftId,
      userId: legProbeEmail,
      step: 2,
      progress: 33,
      payload: { recipientName: 'Self Legacy Email-Only Draft', createdBy: { id: legProbeUser._id.toString(), name: 'Leg Probe', email: legProbeEmail } },
      lastUpdated: new Date(),
      expiresAt: new Date(Date.now() + 86400_000),
    })

    // Pre-WB-001 published WishBloom stays publicly readable (without leaking private email/account ID)
    const pubLegacyRes = await fetch(`${baseUrl}/api/wishblooms/${preWbSlug}`)
    const pubLegacyJson = await pubLegacyRes.json()
    assert(pubLegacyRes.status === 200 && pubLegacyJson.wishbloom?.uniqueUrl === preWbSlug, 'pre-WB-001 public gift must remain readable')
    assert(!JSON.stringify(pubLegacyJson).includes(credOverlapEmail), 'pre-WB-001 public gift leaked creator email')

    // Pre-WB-001 WishBloom mutation blocked BOTH for other users AND for matching unverified createdBy.id
    for (const slugTarget of [preWbSlug, ownLegacyWbSlug]) {
      const patchLegacyRes = await fetch(`${baseUrl}/api/wishblooms/${slugTarget}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: legProbeCookie },
        body: JSON.stringify({ recipientName: 'Unauthorized Edit' }),
      })
      assert(patchLegacyRes.status === 404, `pre-WB-001 PATCH (${slugTarget}) must fail closed (got ${patchLegacyRes.status})`)
      const delLegacyRes = await fetch(`${baseUrl}/api/wishblooms/${slugTarget}`, {
        method: 'DELETE',
        headers: { Origin: baseUrl, Cookie: legProbeCookie },
      })
      assert(delLegacyRes.status === 404, `pre-WB-001 DELETE (${slugTarget}) must fail closed (got ${delLegacyRes.status})`)
    }

    // Pre-WB-001 email-only drafts (NO ownership) excluded from list/read/delete/publish even when userId === session.email
    const listDraftsRes = await fetch(`${baseUrl}/api/drafts`, { headers: { Cookie: legProbeCookie } })
    const listDraftsJson = await listDraftsRes.json()
    assert(
      listDraftsRes.status === 200 &&
        !listDraftsJson.drafts.some((d) =>
          [preWbDraftId.toString(), preWbAmbigDraftId.toString(), ownLegacyDraftId.toString()].includes(d.id)
        ),
      'pre-WB-001 draft leaked in list'
    )
    for (const badId of [preWbDraftId.toString(), preWbAmbigDraftId.toString(), ownLegacyDraftId.toString()]) {
      assert((await fetch(`${baseUrl}/api/drafts/${badId}`, { headers: { Cookie: legProbeCookie } })).status === 404, 'pre-WB-001 draft GET must 404')
      assert((await fetch(`${baseUrl}/api/drafts/${badId}`, { method: 'DELETE', headers: { Origin: baseUrl, Cookie: legProbeCookie } })).status === 404, 'pre-WB-001 draft DELETE must 404')
      assert((await fetch(`${baseUrl}/api/drafts/${badId}/publish`, { method: 'POST', headers: { Origin: baseUrl, Cookie: legProbeCookie } })).status === 404, 'pre-WB-001 draft publish must 404')
    }

    // 5b) Split-DB migration rehearsal: non-conflicting + multi-account + email overlap + ObjectId collision + stale blog + idempotency + interrupted recovery + rollback
    const gClean1Id = new ObjectId()
    const gClean2Id = new ObjectId()
    const gOverlapId = new ObjectId()
    const blogSlug = `rehearsal-post-${Date.now()}`
    const mainBlogUpdated = new Date('2026-10-01T10:00:00.000Z')
    const mainBlogCreated = new Date('2026-09-01T10:00:00.000Z')
    const mainBlogPubAt = new Date('2026-09-02T10:00:00.000Z')

    await db.collection('blogposts').insertOne({
      _id: new ObjectId(),
      slug: blogSlug,
      title: 'Authoritative Main Blog',
      description: 'Same description',
      content: '<p>Authoritative newer longer content preserved intact.</p>',
      published: true,
      publishedAt: mainBlogPubAt,
      createdAt: mainBlogCreated,
      updatedAt: mainBlogUpdated,
    })

    // Seed isolated legacy source DB: 2 clean Google users (1 with 2 providerAccountIds),
    // 1 overlapping-email Google user (shares email with credOverlapEmail in `users`),
    // plus a separate ObjectId-collision check first before removing the colliding doc.
    const oauthUsersCol = db.collection(OAUTH_USERS_COLLECTION)
    const oauthAdapter = WishBloomMongoDBAdapter(Promise.resolve(mongoClient), {
      databaseName: dbName,
      collections: WISHBLOOM_AUTH_COLLECTIONS,
    })
    const gClean1Sub = `rehearsal-sub-1-${Date.now()}`
    const gClean2SubA = `rehearsal-sub-2a-${Date.now()}`
    const gClean2SubB = `rehearsal-sub-2b-${Date.now()}`
    const gOverlapSub = `rehearsal-sub-ov-${Date.now()}`

    await legacySrcDb.collection('users').insertMany([
      { _id: gClean1Id, name: 'Google Clean 1', email: `gclean1-${Date.now()}@example.com`, image: null, emailVerified: null },
      { _id: gClean2Id, name: 'Google Clean 2 Multi', email: `gclean2-${Date.now()}@example.com`, image: null, emailVerified: null },
      { _id: gOverlapId, name: 'Google Overlap', email: credOverlapEmail, image: null, emailVerified: null },
    ])
    await legacySrcDb.collection('accounts').insertMany([
      { _id: new ObjectId(), userId: gClean1Id, type: 'oauth', provider: 'google', providerAccountId: gClean1Sub },
      { _id: new ObjectId(), userId: gClean2Id, type: 'oauth', provider: 'google', providerAccountId: gClean2SubA },
      { _id: new ObjectId(), userId: gClean2Id, type: 'oauth', provider: 'google', providerAccountId: gClean2SubB },
      { _id: new ObjectId(), userId: gOverlapId, type: 'oauth', provider: 'google', providerAccountId: gOverlapSub },
    ])
    await legacySrcDb.collection('blogposts').insertOne({
      _id: new ObjectId(),
      slug: blogSlug,
      title: 'Stale Legacy Blog',
      description: 'Same description',
      content: '<p>Stale shorter content.</p>',
      published: true,
      publishedAt: null,
      createdAt: new Date('2026-08-01T10:00:00.000Z'),
      updatedAt: new Date('2026-08-02T10:00:00.000Z'),
    })

    // Snapshot pre-cutover target state
    const snapshotUsers = await usersCol.find({}).toArray()
    const snapshotOauthUsers = await oauthUsersCol.find({}).toArray()
    const snapshotAccounts = await accountsCol.find({}).toArray()
    const fpKey = 'synthetic-test-migration-fingerprint-key-32b'

    // 0) Empty/missing source DB must fail closed
    const emptySrcDbName = `${dbName}_empty_src`
    assert(ISOLATED_DB_PATTERN.test(emptySrcDbName), 'emptySrcDbName must match isolated pattern')
    const emptyManifest = await runLegacyOAuthMigration({
      client: mongoClient,
      sourceDbName: emptySrcDbName,
      targetDbName: dbName,
      apply: false,
      fingerprintKey: fpKey,
    })
    assert(emptyManifest.validationErrors.sourceEmptyOrMissing === true, 'empty source DB not flagged')
    assert(emptyManifest.safeToApply === false, 'empty source DB must block safeToApply')
    let emptyApplyRejected = false
    try {
      await runLegacyOAuthMigration({
        client: mongoClient,
        sourceDbName: emptySrcDbName,
        targetDbName: dbName,
        apply: true,
        expectedTargetDb: dbName,
        fingerprintKey: fpKey,
        expectedSourceFingerprint: emptyManifest.sourceInventoryFingerprint,
      })
    } catch {
      emptyApplyRejected = true
    }
    assert(emptyApplyRejected, 'apply must abort on empty source DB')
    await mongoClient.db(emptySrcDbName).dropDatabase().catch(() => {})

    // 1) Dry-run default performs ZERO writes and produces a balanced, fingerprinted manifest
    const srcUsersSeeded = await legacySrcDb.collection('users').find({}).toArray()
    const srcAccountsSeeded = await legacySrcDb.collection('accounts').find({}).toArray()
    const expectedFp = computeInventoryFingerprint(fpKey, srcUsersSeeded, srcAccountsSeeded)

    const dryManifest = await runLegacyOAuthMigration({
      client: mongoClient,
      sourceDbName: legacySrcDbName,
      targetDbName: dbName,
      apply: false,
      fingerprintKey: fpKey,
    })
    assert(dryManifest.mode === 'dry-run', 'expected dry-run mode')
    assert(dryManifest.sourceInventoryFingerprint === expectedFp, 'sourceInventoryFingerprint mismatch')
    assert(dryManifest.validationErrors.sourceEmptyOrMissing === false, 'seeded source flagged empty')
    assert(dryManifest.validationErrors.sourceUnsupportedProviders === 0, 'unexpected unsupported provider')
    assert(dryManifest.validationErrors.sourceUnlinkedUsers === 0, 'unexpected unlinked user')
    assert(dryManifest.validationErrors.expectedFingerprintMismatch === false, 'unexpected fp mismatch')
    assert(dryManifest.manifestBalanced === true, 'dry-run manifest must balance')
    assert(dryManifest.safeToApply === true, 'dry-run should be safeToApply with separate oauth_users')
    assert(dryManifest.isolatedCrossCollectionEmailOverlaps === 1, 'expected 1 isolated email overlap')
    assert(dryManifest.sourceMultiAccountUsers === 1, 'expected 1 multi-account user')
    assert(dryManifest.usersPlannedOrInserted === 3, 'all 3 Google users including overlap must migrate to oauth_users')
    assert(dryManifest.accountsPlannedOrInserted === 4, 'all 4 Google accounts must migrate')
    assert(dryManifest.blogpostsSkippedAuthoritative === 1, 'stale legacy blog must be skipped')
    assert(!JSON.stringify(dryManifest).includes(credOverlapEmail), 'manifest must never leak email')
    assert((await oauthUsersCol.countDocuments({})) === snapshotOauthUsers.length, 'dry-run mutated oauth_users')

    // 1b) Unsupported provider rejected
    const badProvUserId = new ObjectId()
    const badProvAcctId = new ObjectId()
    await legacySrcDb.collection('users').insertOne({
      _id: badProvUserId,
      name: 'Unsupported Provider User',
      email: `badprov-${Date.now()}@example.com`,
      image: null,
      emailVerified: null,
    })
    await legacySrcDb.collection('accounts').insertOne({
      _id: badProvAcctId,
      userId: badProvUserId,
      type: 'oauth',
      provider: 'github',
      providerAccountId: `gh-sub-${Date.now()}`,
    })
    const badProvManifest = await runLegacyOAuthMigration({
      client: mongoClient,
      sourceDbName: legacySrcDbName,
      targetDbName: dbName,
      apply: false,
      fingerprintKey: fpKey,
    })
    assert(badProvManifest.validationErrors.sourceUnsupportedProviders === 1, 'unsupported provider not flagged')
    assert(badProvManifest.safeToApply === false, 'unsupported provider must block safeToApply')
    let badProvApplyRejected = false
    try {
      await runLegacyOAuthMigration({
        client: mongoClient,
        sourceDbName: legacySrcDbName,
        targetDbName: dbName,
        apply: true,
        expectedTargetDb: dbName,
        fingerprintKey: fpKey,
        expectedSourceFingerprint: badProvManifest.sourceInventoryFingerprint,
      })
    } catch {
      badProvApplyRejected = true
    }
    assert(badProvApplyRejected, 'apply must abort on unsupported provider')
    await legacySrcDb.collection('accounts').deleteOne({ _id: badProvAcctId })
    await legacySrcDb.collection('users').deleteOne({ _id: badProvUserId })

    // 1c) Unlinked source user rejected
    const unlinkedUserId = new ObjectId()
    await legacySrcDb.collection('users').insertOne({
      _id: unlinkedUserId,
      name: 'Unlinked User',
      email: `unlinked-${Date.now()}@example.com`,
      image: null,
      emailVerified: null,
    })
    const unlinkedManifest = await runLegacyOAuthMigration({
      client: mongoClient,
      sourceDbName: legacySrcDbName,
      targetDbName: dbName,
      apply: false,
      fingerprintKey: fpKey,
    })
    assert(unlinkedManifest.validationErrors.sourceUnlinkedUsers === 1, 'unlinked source user not flagged')
    assert(unlinkedManifest.safeToApply === false, 'unlinked source user must block safeToApply')
    let unlinkedApplyRejected = false
    try {
      await runLegacyOAuthMigration({
        client: mongoClient,
        sourceDbName: legacySrcDbName,
        targetDbName: dbName,
        apply: true,
        expectedTargetDb: dbName,
        fingerprintKey: fpKey,
        expectedSourceFingerprint: unlinkedManifest.sourceInventoryFingerprint,
      })
    } catch {
      unlinkedApplyRejected = true
    }
    assert(unlinkedApplyRejected, 'apply must abort on unlinked source user')
    await legacySrcDb.collection('users').deleteOne({ _id: unlinkedUserId })

    // 1d) Missing/wrong expectedSourceFingerprint rejected (zero writes)
    let dryNoKeyRejected = false
    try {
      await runLegacyOAuthMigration({
        client: mongoClient,
        sourceDbName: legacySrcDbName,
        targetDbName: dbName,
        apply: false,
        expectedSourceFingerprint: expectedFp,
      })
    } catch {
      dryNoKeyRejected = true
    }
    assert(dryNoKeyRejected, 'dry-run with expectedSourceFingerprint but no key must throw')

    let applyNoFpRejected = false
    try {
      await runLegacyOAuthMigration({
        client: mongoClient,
        sourceDbName: legacySrcDbName,
        targetDbName: dbName,
        apply: true,
        expectedTargetDb: dbName,
        fingerprintKey: fpKey,
      })
    } catch {
      applyNoFpRejected = true
    }
    assert(applyNoFpRejected, 'apply without expectedSourceFingerprint must throw')

    const wrongFp = '0'.repeat(64)
    const wrongFpManifest = await runLegacyOAuthMigration({
      client: mongoClient,
      sourceDbName: legacySrcDbName,
      targetDbName: dbName,
      apply: false,
      fingerprintKey: fpKey,
      expectedSourceFingerprint: wrongFp,
    })
    assert(wrongFpManifest.validationErrors.expectedFingerprintMismatch === true, 'wrong fp not flagged')
    assert(wrongFpManifest.safeToApply === false, 'wrong fp must block safeToApply')
    let wrongFpApplyRejected = false
    try {
      await runLegacyOAuthMigration({
        client: mongoClient,
        sourceDbName: legacySrcDbName,
        targetDbName: dbName,
        apply: true,
        expectedTargetDb: dbName,
        fingerprintKey: fpKey,
        expectedSourceFingerprint: wrongFp,
      })
    } catch {
      wrongFpApplyRejected = true
    }
    assert(wrongFpApplyRejected, 'apply must abort on mismatched fingerprint')
    assert((await oauthUsersCol.countDocuments({})) === snapshotOauthUsers.length, 'rejected checks mutated oauth_users')

    // 2) Missing oauth_users unique index fails closed before writing
    await oauthUsersCol.dropIndex(OAUTH_USERS_EMAIL_UNIQUE_INDEX_NAME)
    let missingOauthIdxRejected = false
    try {
      await runLegacyOAuthMigration({
        client: mongoClient,
        sourceDbName: legacySrcDbName,
        targetDbName: dbName,
        apply: true,
        expectedTargetDb: dbName,
        fingerprintKey: fpKey,
        expectedSourceFingerprint: expectedFp,
      })
    } catch {
      missingOauthIdxRejected = true
    }
    assert(missingOauthIdxRejected, 'apply must abort when oauth_users unique email index is missing')
    await oauthUsersCol.createIndex(
      { email: 1 },
      { unique: true, name: OAUTH_USERS_EMAIL_UNIQUE_INDEX_NAME, collation: BINARY_COLLATION }
    )

    // 3) Cross-collection ObjectId collision blocks apply (zero writes)
    await legacySrcDb.collection('users').insertOne({
      _id: credCollideId,
      name: 'Google Collide',
      email: `gcollide-${Date.now()}@example.com`,
      image: null,
      emailVerified: null,
    })
    const collideManifest = await runLegacyOAuthMigration({
      client: mongoClient,
      sourceDbName: legacySrcDbName,
      targetDbName: dbName,
      apply: false,
      fingerprintKey: fpKey,
    })
    assert(collideManifest.validationErrors.crossCollectionObjectIdCollisions === 1, 'ObjectId collision not detected')
    assert(collideManifest.safeToApply === false, 'ObjectId collision must block safeToApply')
    let collideApplyRejected = false
    try {
      await runLegacyOAuthMigration({
        client: mongoClient,
        sourceDbName: legacySrcDbName,
        targetDbName: dbName,
        apply: true,
        expectedTargetDb: dbName,
        fingerprintKey: fpKey,
        expectedSourceFingerprint: collideManifest.sourceInventoryFingerprint,
      })
    } catch {
      collideApplyRejected = true
    }
    assert(collideApplyRejected, 'apply must abort on ObjectId collision')
    await legacySrcDb.collection('users').deleteOne({ _id: credCollideId })

    // 4) Interrupted execution mid-run -> safe retry converges with zero duplicates
    let interrupted = false
    try {
      await runLegacyOAuthMigration({
        client: mongoClient,
        sourceDbName: legacySrcDbName,
        targetDbName: dbName,
        apply: true,
        expectedTargetDb: dbName,
        fingerprintKey: fpKey,
        expectedSourceFingerprint: expectedFp,
        interruptAfterInserts: 2,
      })
    } catch (e) {
      interrupted = e instanceof Error && e.message === 'SIMULATED_MIGRATION_INTERRUPTION'
    }
    assert(interrupted, 'expected simulated mid-migration interruption')

    const applyManifest = await runLegacyOAuthMigration({
      client: mongoClient,
      sourceDbName: legacySrcDbName,
      targetDbName: dbName,
      apply: true,
      expectedTargetDb: dbName,
      fingerprintKey: fpKey,
      expectedSourceFingerprint: expectedFp,
    })
    assert(applyManifest.manifestBalanced === true && applyManifest.safeToApply === true, 'apply manifest invalid')
    assert(applyManifest.usersAlreadyPresentIdempotent === 2, 'resume should detect 2 already-inserted users')
    assert(applyManifest.usersPlannedOrInserted === 1, 'resume should insert remaining 1 user')
    assert(applyManifest.accountsPlannedOrInserted === 4, 'resume should insert all 4 accounts')
    assert(applyManifest.postApplyReconciliation?.passed === true, 'post-apply reconciliation failed')
    assert(applyManifest.postApplyReconciliation?.sourceTargetFingerprintMatch === true, 'post-apply fingerprint mismatch')
    assert(applyManifest.targetMatchedInventoryFingerprint === expectedFp, 'target matched fingerprint mismatch')
    assert(applyManifest.unexpectedTargetOauthUsers === 0 && applyManifest.unexpectedTargetAccounts === 0, 'unexpected target docs after apply')

    // 5) Repeat full run -> zero duplicates
    const repeatManifest = await runLegacyOAuthMigration({
      client: mongoClient,
      sourceDbName: legacySrcDbName,
      targetDbName: dbName,
      apply: true,
      expectedTargetDb: dbName,
      fingerprintKey: fpKey,
      expectedSourceFingerprint: expectedFp,
    })
    assert(repeatManifest.usersPlannedOrInserted === 0 && repeatManifest.usersAlreadyPresentIdempotent === 3, 'repeat users not idempotent')
    assert(repeatManifest.accountsPlannedOrInserted === 0 && repeatManifest.accountsAlreadyPresentIdempotent === 4, 'repeat accounts not idempotent')
    assert(repeatManifest.postApplyReconciliation?.passed === true, 'repeat post-apply reconciliation failed')
    assert((await oauthUsersCol.countDocuments({})) === snapshotOauthUsers.length + 3, 'oauth_users duplicate detected')
    assert((await accountsCol.countDocuments({})) === snapshotAccounts.length + 4, 'accounts duplicate detected')

    // 5c) Preflight record-level reconciliation distinguishes verified retained legacy vs unresolved mismatch
    const preflightOk = await compareLegacyAndTargetAuthRecords(mongoClient, legacySrcDbName, dbName)
    assert(preflightOk.allLegacyRecordsVerifiedInTarget === true, 'preflight should verify all retained legacy records')
    assert(preflightOk.legacyUsersUnresolved === 0 && preflightOk.legacyAccountsUnresolved === 0, 'unexpected unresolved legacy counts')
    assert(preflightOk.unexpectedTargetOauthUsers === 0 && preflightOk.unexpectedTargetAccounts === 0, 'unexpected target rows in preflight')

    // Mutate 1 migrated account's userId temporarily -> must detect unresolved binding conflict
    await accountsCol.updateOne({ provider: 'google', providerAccountId: gClean2SubA }, { $set: { userId: gClean1Id } }, { collation: BINARY_COLLATION })
    const preflightBadAcct = await compareLegacyAndTargetAuthRecords(mongoClient, legacySrcDbName, dbName)
    assert(preflightBadAcct.allLegacyRecordsVerifiedInTarget === false && preflightBadAcct.legacyAccountsUnresolved === 1, 'preflight missed tampered account binding')
    await accountsCol.updateOne({ provider: 'google', providerAccountId: gClean2SubA }, { $set: { userId: gClean2Id } }, { collation: BINARY_COLLATION })

    // Mutate 1 migrated user's email temporarily -> must detect unresolved user mismatch
    const gClean1Orig = await legacySrcDb.collection('users').findOne({ _id: gClean1Id })
    await oauthUsersCol.updateOne({ _id: gClean1Id }, { $set: { email: `tampered-${Date.now()}@example.com` } })
    const preflightBadUser = await compareLegacyAndTargetAuthRecords(mongoClient, legacySrcDbName, dbName)
    assert(preflightBadUser.allLegacyRecordsVerifiedInTarget === false && preflightBadUser.legacyUsersUnresolved === 1, 'preflight missed tampered oauth_users email')
    await oauthUsersCol.updateOne({ _id: gClean1Id }, { $set: { email: gClean1Orig.email } })

    // 5d) Unexpected destination records block migration apply
    const strayOauthId = new ObjectId()
    const strayAcctId = new ObjectId()
    await oauthUsersCol.insertOne({ _id: strayOauthId, name: 'Stray', email: `stray-${Date.now()}@example.com`, image: null, emailVerified: null })
    await accountsCol.insertOne({ _id: strayAcctId, userId: strayOauthId, type: 'oauth', provider: 'google', providerAccountId: `stray-sub-${Date.now()}` })
    const strayManifest = await runLegacyOAuthMigration({
      client: mongoClient,
      sourceDbName: legacySrcDbName,
      targetDbName: dbName,
      apply: false,
      fingerprintKey: fpKey,
    })
    assert(strayManifest.unexpectedTargetOauthUsers === 1 && strayManifest.unexpectedTargetAccounts === 1, 'unexpected target docs not counted')
    assert(strayManifest.safeToApply === false, 'unexpected target docs must block safeToApply')
    let strayApplyRejected = false
    try {
      await runLegacyOAuthMigration({
        client: mongoClient,
        sourceDbName: legacySrcDbName,
        targetDbName: dbName,
        apply: true,
        expectedTargetDb: dbName,
        fingerprintKey: fpKey,
        expectedSourceFingerprint: expectedFp,
      })
    } catch {
      strayApplyRejected = true
    }
    assert(strayApplyRejected, 'apply must abort on unexpected destination records')
    await accountsCol.deleteOne({ _id: strayAcctId })
    await oauthUsersCol.deleteOne({ _id: strayOauthId })

    // 6) Real oauthAdapter resolves ALL 4 bindings (incl. multi-account & overlapping email) with original _ids
    assert((await oauthAdapter.getUserByAccount({ provider: 'google', providerAccountId: gClean1Sub }))?.id === gClean1Id.toHexString(), 'clean1 lookup failed')
    assert((await oauthAdapter.getUserByAccount({ provider: 'google', providerAccountId: gClean2SubA }))?.id === gClean2Id.toHexString(), 'multi A lookup failed')
    assert((await oauthAdapter.getUserByAccount({ provider: 'google', providerAccountId: gClean2SubB }))?.id === gClean2Id.toHexString(), 'multi B lookup failed')
    assert((await oauthAdapter.getUserByAccount({ provider: 'google', providerAccountId: gOverlapSub }))?.id === gOverlapId.toHexString(), 'overlapping Google identity lost')
    // Overlapping credentials user stays completely isolated in `users` with zero accounts linked
    assert((await usersCol.findOne({ _id: credOverlapId }))?.email === credOverlapEmail, 'credentials user altered')
    assert((await accountsCol.countDocuments({ userId: credOverlapId })) === 0, 'account leaked onto credentials user')
    // Legacy source DB completely untouched
    assert((await legacySrcDb.collection('users').countDocuments({})) === 3, 'legacy source users altered')
    assert((await legacySrcDb.collection('accounts').countDocuments({})) === 4, 'legacy source accounts altered')
    assert((await legacySrcDb.collection('blogposts').countDocuments({})) === 1, 'legacy source blogposts altered')
    // Authoritative blog post intact
    const finalBlog = await db.collection('blogposts').findOne({ slug: blogSlug })
    assert(finalBlog.title === 'Authoritative Main Blog', 'blog title overwritten')
    assert(finalBlog.publishedAt.toISOString() === mainBlogPubAt.toISOString(), 'blog publishedAt changed')
    assert(finalBlog.content.includes('Authoritative newer longer'), 'blog content overwritten')

    // 7) Rollback restores pre-cutover auth collections WITHOUT losing post-cutover WishBloom writes OR post-cutover new OAuth identities
    const postCutoverWbId = new ObjectId()
    await db.collection('wishblooms').insertOne({
      _id: postCutoverWbId,
      recipientName: 'Post Cutover Gift',
      introMessage: 'Must survive rollback.',
      uniqueUrl: `post-cutover-${Date.now()}`,
      createdBy: { id: 'anon', name: 'Guest', contributionCount: 1 },
      contributors: [],
      memories: [],
      messages: [],
      celebrationWishPhrases: [],
      createdDate: new Date(),
      viewCount: 0,
      isArchived: false,
    })
    const postCutoverOauthUserId = new ObjectId()
    const postCutoverAcctId = new ObjectId()
    const postCutoverAcctSub = `post-cutover-sub-${Date.now()}`
    await oauthUsersCol.insertOne({
      _id: postCutoverOauthUserId,
      name: 'Post Cutover Google User',
      email: `post-cutover-oauth-${Date.now()}@example.com`,
      image: null,
      emailVerified: null,
    })
    await accountsCol.insertOne({
      _id: postCutoverAcctId,
      userId: postCutoverOauthUserId,
      type: 'oauth',
      provider: 'google',
      providerAccountId: postCutoverAcctSub,
    })

    // Confirm preflight sees both retained legacy matches and the 1 new post-cutover OAuth record
    const preflightPostCutover = await compareLegacyAndTargetAuthRecords(mongoClient, legacySrcDbName, dbName)
    assert(preflightPostCutover.allLegacyRecordsVerifiedInTarget === true, 'post-cutover legacy verification failed')
    assert(preflightPostCutover.unexpectedTargetOauthUsers === 1 && preflightPostCutover.unexpectedTargetAccounts === 1, 'post-cutover OAuth delta not visible in preflight')

    // Selective rollback: remove ONLY migrated pre-cutover source IDs, preserving post-cutover WishBloom + OAuth identity
    const migratedSourceUserIds = [gClean1Id, gClean2Id, gOverlapId]
    const migratedSourceAccountPairs = [gClean1Sub, gClean2SubA, gClean2SubB, gOverlapSub]
    await accountsCol.deleteMany(
      { provider: 'google', providerAccountId: { $in: migratedSourceAccountPairs } },
      { collation: BINARY_COLLATION }
    )
    await oauthUsersCol.deleteMany({ _id: { $in: migratedSourceUserIds } })
    assert((await oauthUsersCol.findOne({ _id: gClean1Id })) === null, 'rollback did not revert oauth_users')
    assert((await accountsCol.countDocuments({ userId: gClean2Id })) === 0, 'rollback did not revert accounts')
    assert((await db.collection('wishblooms').findOne({ _id: postCutoverWbId })) !== null, 'rollback lost post-cutover WishBloom')
    assert((await oauthUsersCol.findOne({ _id: postCutoverOauthUserId })) !== null, 'rollback lost post-cutover oauth_users identity')
    assert(
      (await oauthAdapter.getUserByAccount({ provider: 'google', providerAccountId: postCutoverAcctSub }))?.id ===
        postCutoverOauthUserId.toHexString(),
      'rollback lost post-cutover OAuth account binding'
    )
    assert((await usersCol.countDocuments({})) === snapshotUsers.length, 'credentials users altered during rollback')

    // Cleanup Task 2/3/4 rehearsal artifacts
    await legacySrcDb.dropDatabase().catch(() => {})
    await accountsCol.deleteOne({ _id: postCutoverAcctId })
    await oauthUsersCol.deleteOne({ _id: postCutoverOauthUserId })
    await db.collection('wishblooms').deleteMany({ _id: { $in: [preWbWishBloomId, ownLegacyWbId, postCutoverWbId] } })
    await db.collection('drafts').deleteMany({ _id: { $in: [preWbDraftId, preWbAmbigDraftId, ownLegacyDraftId] } })
    await db.collection('blogposts').deleteOne({ slug: blogSlug })
    await usersCol.deleteMany({ email: { $in: [credOverlapEmail, credCollideEmail, legProbeEmail] } })
    console.log('✅ Separate oauth_users migration utility rehearsal (empty/unsupported/unlinked/fingerprint guards, index guard, ObjectId collision abort, unexpected destination guard, post-apply & preflight record-level reconciliation, interruption recovery, idempotency, blog preservation, legacy DB intact, rollback preserving post-cutover WishBlooms & OAuth identities) PASSED')
  } finally {
    await stopProcess(nextServer)
    await proxy.close()
    await mongoClient?.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error('❌ Stage 1C integration runner failed:', err)
  process.exit(1)
})
