import { clearSensitiveBrowserCaches } from '../lib/cache-cleanup'

interface ExtendableEventLike extends Event {
  waitUntil?: (promise: Promise<unknown>) => void
}

interface WorkerMessageEventLike extends MessageEvent {
  waitUntil?: (promise: Promise<unknown>) => void
}

export async function handleSensitiveCacheCleanup(
  cacheStorage?: CacheStorage
): Promise<string[]> {
  const targetStorage =
    cacheStorage ?? (typeof caches !== 'undefined' ? caches : undefined)
  return clearSensitiveBrowserCaches(targetStorage)
}

interface ServiceWorkerEventTargetLike {
  addEventListener(type: 'activate', listener: (event: ExtendableEventLike) => void): void
  addEventListener(type: 'message', listener: (event: WorkerMessageEventLike) => void): void
}

const swScope = globalThis as unknown as Partial<ServiceWorkerEventTargetLike>

if (typeof swScope.addEventListener === 'function') {
  swScope.addEventListener('activate', (event: ExtendableEventLike) => {
    const cleanupPromise = handleSensitiveCacheCleanup()
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(cleanupPromise)
    }
  })

  swScope.addEventListener('message', (event: WorkerMessageEventLike) => {
    const data = event.data as { type?: unknown } | null | undefined
    if (data && data.type === 'CLEAR_SENSITIVE_CACHES') {
      const cleanupPromise = handleSensitiveCacheCleanup()
      if (typeof event.waitUntil === 'function') {
        event.waitUntil(cleanupPromise)
      }
    }
  })
}
