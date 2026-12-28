export const SENSITIVE_CACHE_NAMES = [
  'api-cache',
  'next-data',
  'start-url',
  'cloudinary-images',
] as const

/**
 * Purge obsolete or user-sensitive CacheStorage buckets (e.g., pre-WB-001 api-cache,
 * cached dynamic RSC/Next data, and cached personal Cloudinary images) while leaving
 * public static asset caches (fonts, icons, JS, CSS, audio) intact.
 *
 * Note: Clearing local browser CacheStorage prevents stale client reuse after logout
 * or archival on that browser, but cannot revoke third-party CDN URLs or already
 * downloaded user files (e.g., saved PDFs/images).
 */
export async function clearSensitiveBrowserCaches(
  cacheStorage?: CacheStorage
): Promise<string[]> {
  const targetStorage =
    cacheStorage ??
    (typeof window !== 'undefined' && 'caches' in window ? window.caches : undefined)

  if (!targetStorage) {
    return []
  }

  const deleted: string[] = []

  try {
    const existingKeys = await targetStorage.keys()
    for (const cacheName of existingKeys) {
      if ((SENSITIVE_CACHE_NAMES as readonly string[]).includes(cacheName)) {
        const removed = await targetStorage.delete(cacheName)
        if (removed) {
          deleted.push(cacheName)
        }
        continue
      }

      if (typeof targetStorage.open !== 'function') {
        continue
      }

      const cache = await targetStorage.open(cacheName)
      const requests = await cache.keys()
      for (const req of requests) {
        try {
          const url = new URL(req.url)
          if (url.pathname === '/api/blog' || url.pathname.startsWith('/api/blog/')) {
            await cache.delete(req)
          }
        } catch {
          // ignore malformed request URLs
        }
      }
    }
  } catch {
    // CacheStorage may throw in restricted browser privacy modes; never block sign-out
  }

  return deleted
}
