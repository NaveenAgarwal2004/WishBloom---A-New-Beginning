/**
 * Shared MongoDB database-name consistency guard for Mongoose and NextAuth's
 * MongoDB adapter so authentication and application collections can never
 * silently diverge onto different databases.
 *
 * Uses MongoDB's official `mongodb-connection-string-url` parser so standard,
 * SRV (`mongodb+srv://`), multi-host replica-set, and percent-encoded
 * credential URIs are handled accurately without ever leaking raw URIs or
 * credentials in error messages.
 */

import ConnectionString from 'mongodb-connection-string-url'

export interface MongoDbNameResolution {
  dbName: string
  uriDbName: string | null
  missingUriPath: boolean
  isSrv: boolean
}

export function parseMongoConnectionString(uri: string): ConnectionString {
  const trimmed = typeof uri === 'string' ? uri.trim() : ''
  if (!trimmed) {
    throw new Error('MongoDB connection URI is missing.')
  }
  try {
    const parsed = new ConnectionString(trimmed)
    if (parsed.protocol !== 'mongodb:' && parsed.protocol !== 'mongodb+srv:') {
      throw new Error('Unsupported protocol')
    }
    if (!Array.isArray(parsed.hosts) || parsed.hosts.length === 0) {
      throw new Error('Missing host')
    }
    return parsed
  } catch {
    // Never include the input URI, parser error text, credentials, or hostnames.
    throw new Error(
      'Invalid MongoDB connection URI format. Verify scheme (mongodb:// or mongodb+srv://), hosts, percent-encoded credentials, and options.'
    )
  }
}

export function extractMongoUriDbName(uri: string): string | null {
  const parsed = parseMongoConnectionString(uri)
  const rawPath = parsed.pathname.replace(/^\/+/, '').trim()
  if (!rawPath) {
    return null
  }
  try {
    const decoded = decodeURIComponent(rawPath)
    return decoded.length > 0 ? decoded : null
  } catch {
    throw new Error('Invalid percent-encoding in MongoDB connection URI database path.')
  }
}

/**
 * Resolve and validate the single authoritative MongoDB database name.
 * - Fails closed on malformed URIs (without exposing URI/credentials).
 * - Fails closed when MONGODB_URI omits an explicit database path so legacy
 *   driver default (`test`) and `DB_NAME` can never silently diverge.
 * - Fails closed when MONGODB_URI path database and `DB_NAME` disagree.
 */
export function resolveVerifiedMongoDbName(params: {
  uri: string
  configuredDbName?: string | null
}): MongoDbNameResolution {
  const parsed = parseMongoConnectionString(params.uri)
  const rawPath = parsed.pathname.replace(/^\/+/, '').trim()
  let uriDbName: string | null = null
  if (rawPath) {
    try {
      const decoded = decodeURIComponent(rawPath)
      uriDbName = decoded.length > 0 ? decoded : null
    } catch {
      throw new Error('Invalid percent-encoding in MongoDB connection URI database path.')
    }
  }
  const configured = (params.configuredDbName ?? '').trim()

  if (!uriDbName) {
    throw new Error(
      'MongoDB connection URI is missing an explicit database path. Refusing to silently switch between the driver default ("test") and DB_NAME.'
    )
  }

  if (configured && uriDbName !== configured) {
    throw new Error(
      'MongoDB database name mismatch: MONGODB_URI path database disagrees with DB_NAME. Refusing to silently switch authentication or application databases.'
    )
  }

  return {
    dbName: uriDbName,
    uriDbName,
    missingUriPath: false,
    isSrv: parsed.isSRV,
  }
}
