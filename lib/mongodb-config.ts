/**
 * Shared MongoDB database-name consistency guard for Mongoose and NextAuth's
 * MongoDB adapter so authentication and application collections can never
 * silently diverge onto different databases.
 */

export interface MongoDbNameResolution {
  dbName: string
  uriDbName: string | null
  missingUriPath: boolean
}

export function extractMongoUriDbName(uri: string): string | null {
  const trimmed = uri.trim()
  if (!trimmed) {
    return null
  }
  const parsed = new URL(trimmed)
  const rawPath = parsed.pathname.replace(/^\/+/, '').trim()
  if (!rawPath) {
    return null
  }
  return decodeURIComponent(rawPath)
}

/**
 * Resolve and validate the single authoritative MongoDB database name.
 * - Throws if MONGODB_URI includes a database path that disagrees with DB_NAME
 *   (whether DB_NAME was explicitly set or defaulted).
 * - Never logs the connection URI, credentials, or hostnames.
 */
export function resolveVerifiedMongoDbName(params: {
  uri: string
  configuredDbName?: string | null
}): MongoDbNameResolution {
  const uriDbName = extractMongoUriDbName(params.uri)
  const configured = (params.configuredDbName ?? '').trim()

  if (uriDbName && configured && uriDbName !== configured) {
    throw new Error(
      `MongoDB database name mismatch: MONGODB_URI path database "${uriDbName}" disagrees with DB_NAME "${configured}". Refusing to silently switch authentication or application databases.`
    )
  }

  if (uriDbName) {
    return { dbName: uriDbName, uriDbName, missingUriPath: false }
  }

  if (configured) {
    return { dbName: configured, uriDbName: null, missingUriPath: true }
  }

  throw new Error(
    'MongoDB database name could not be determined from DB_NAME or MONGODB_URI.'
  )
}
