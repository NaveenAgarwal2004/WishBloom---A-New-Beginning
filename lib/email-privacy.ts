import crypto from 'node:crypto'
import { env } from './env'

export type EmailIdentifierStore = 'redis-ratelimit' | 'mongo-quota'
export type EmailIdentifierNamespace = 'pub' | 'creator' | 'cap'

const STORE_HKDF_INFO: Record<EmailIdentifierStore, Buffer> = {
  'redis-ratelimit': Buffer.from('wishbloom:email-ratelimit:hmac:v1', 'utf8'),
  'mongo-quota': Buffer.from('wishbloom:email-quota:hmac:v1', 'utf8'),
}

const MIN_SECRET_LENGTH = 16
const DIGEST_HEX_LENGTH = 32

let cachedMasterSecret: string | null = null
const cachedSubkeys = new Map<EmailIdentifierStore, Uint8Array>()

function resolveMasterSecret(): string {
  const raw =
    process.env.NEXTAUTH_SECRET !== undefined
      ? process.env.NEXTAUTH_SECRET
      : env.NEXTAUTH_SECRET ?? ''
  const secret = raw.trim()
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error('Missing server secret for keyed email identifier hashing')
  }
  return secret
}

function getDerivedSubkey(store: EmailIdentifierStore): Uint8Array {
  const masterSecret = resolveMasterSecret()
  if (cachedMasterSecret !== masterSecret) {
    cachedMasterSecret = masterSecret
    cachedSubkeys.clear()
  }

  const existing = cachedSubkeys.get(store)
  if (existing) {
    return existing
  }

  // Derive distinct HKDF subkeys per backing store from NEXTAUTH_SECRET
  // so digests are cryptographically separated from session JWTs, capability
  // tokens, and across Redis vs MongoDB stores.
  const derived = new Uint8Array(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(masterSecret, 'utf8'),
      Buffer.alloc(0),
      STORE_HKDF_INFO[store],
      32
    )
  )
  cachedSubkeys.set(store, derived)
  return derived
}

/**
 * Compute a domain-separated, secret-keyed HMAC-SHA256 digest (128-bit hex)
 * for email rate-limit and quota identifiers so raw publication slugs,
 * creator keys, and capability IDs are never persisted in Redis or MongoDB.
 *
 * Fails closed by throwing when NEXTAUTH_SECRET is missing or too short.
 */
export function computeKeyedEmailIdentifier(params: {
  store: EmailIdentifierStore
  namespace: EmailIdentifierNamespace
  value: string
}): string {
  const subkey = getDerivedSubkey(params.store)
  const message = `wishbloom:${params.store}:${params.namespace}:v1\0${params.value}`
  return crypto
    .createHmac('sha256', subkey)
    .update(message, 'utf8')
    .digest('hex')
    .slice(0, DIGEST_HEX_LENGTH)
}
