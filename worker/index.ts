/**
 * Service-worker activation cleanup for legacy cached blog API responses
 * (including authenticated draft responses written by prior `NetworkFirst`
 * `api-cache` rules). Unrelated static caches are preserved.
 */

export async function purgeLegacyBlogApiCaches(
  cacheStorage?: CacheStorage
): Promise<void> {
  const storage = cacheStorage ?? (typeof caches !== 'undefined' ? caches : undefined)
  if (!storage) return

  const names = await storage.keys()
  await Promise.all(
    names.map(async (cacheName) => {
      if (cacheName === 'api-cache') {
        await storage.delete(cacheName)
        return
      }
      const cache = await storage.open(cacheName)
      const requests = await cache.keys()
      await Promise.all(
        requests.map(async (req) => {
          try {
            const url = new URL(req.url)
            if (url.pathname === '/api/blog' || url.pathname.startsWith('/api/blog/')) {
              await cache.delete(req)
            }
          } catch {
            // ignore malformed request URLs
          }
        })
      )
    })
  )
}

interface ExtendableEventLike extends Event {
  waitUntil?: (promise: Promise<unknown>) => void
}

const swScope = globalThis as unknown as {
  addEventListener?: (type: 'activate', listener: (event: ExtendableEventLike) => void) => void
}

if (typeof swScope.addEventListener === 'function') {
  swScope.addEventListener('activate', (event: ExtendableEventLike) => {
    const cleanup = purgeLegacyBlogApiCaches()
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(cleanup)
    }
  })
}
