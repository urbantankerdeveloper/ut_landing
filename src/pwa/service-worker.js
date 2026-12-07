// Template for dist/service-worker.js. The build fills in the two constants below (see serviceWorkerShell in vite.config.ts),
// so the shell list always matches the index.html that was deployed and every deploy gets new cache names.
const SHELL_URLS = []
const BUILD_ID = 'development'
const CACHE_VERSION = 'api-origin-v2'
const SHELL_CACHE = `urban-tanker-shell-${CACHE_VERSION}-${BUILD_ID}`
const ASSET_CACHE = `urban-tanker-assets-${CACHE_VERSION}-${BUILD_ID}`
// Lazily loaded route chunks are cached as they are used. Only the newest entries are kept.
const ASSET_CACHE_LIMIT = 80
const NETWORK_FIRST_PATHS = new Set(['/manifest.json', '/robots.txt', '/sitemap.xml'])
const PUBLIC_GET_PATHS = new Set(['/api/config/flags', '/api/customer/services'])
const PUBLIC_GET_MAX_AGE_MS = 10 * 60 * 1000
const PUBLIC_CACHE_TIME_HEADER = 'x-urban-tanker-cached-at'

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS.map((url) => new Request(url, { cache: 'reload' })))).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith('urban-tanker-') && key !== SHELL_CACHE && key !== ASSET_CACHE).map((key) => caches.delete(key)))),
      self.registration.navigationPreload ? self.registration.navigationPreload.enable() : Promise.resolve(),
    ]).then(() => self.clients.claim()),
  )
})

async function trimAssetCache(cache) {
  const keys = await cache.keys()
  await Promise.all(keys.slice(0, Math.max(0, keys.length - ASSET_CACHE_LIMIT)).map((key) => cache.delete(key)))
}

async function updateNavigationCache(request, event, cache) {
  let response = null
  try {
    response = await event.preloadResponse
  } catch {
    response = null
  }
  if (!response) response = await fetch(request)
  if (response.ok) await cache.put('/', response.clone()).catch(() => undefined)
  return response
}

async function handleNavigation(request, event) {
  const cache = await caches.open(SHELL_CACHE)
  const cached = await cache.match('/')
  if (cached) {
    event.waitUntil(updateNavigationCache(request, event, cache).catch(() => undefined))
    return cached
  }
  try {
    return await updateNavigationCache(request, event, cache)
  } catch {
    return Response.error()
  }
}

async function handlePublicGet(request) {
  if (request.headers.has('Authorization') || request.credentials !== 'omit') return fetch(request)
  const cache = await caches.open(SHELL_CACHE)
  const cached = await cache.match(request)
  const cachedAt = Number(cached?.headers.get(PUBLIC_CACHE_TIME_HEADER))
  const isFresh = cached && Number.isFinite(cachedAt) && Date.now() - cachedAt <= PUBLIC_GET_MAX_AGE_MS
  const network = fetch(request).then((response) => {
    if (canCachePublicResponse(response)) {
      const headers = new Headers(response.headers)
      headers.set(PUBLIC_CACHE_TIME_HEADER, String(Date.now()))
      const cacheResponse = new Response(response.clone().body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
      cache.put(request, cacheResponse).catch(() => undefined)
    } else {
      cache.delete(request).catch(() => undefined)
    }
    return response
  }).catch(() => null)
  if (isFresh) {
    void network
    return cached
  }
  return (await network) ?? Response.error()
}

function canCachePublicResponse(response) {
  if (!response.ok || response.headers.get('set-cookie')) return false
  const cacheControl = response.headers.get('cache-control') ?? ''
  if (/\b(?:private|no-store)\b/i.test(cacheControl)) return false
  const vary = (response.headers.get('vary') ?? '').split(',').map((value) => value.trim().toLowerCase())
  return !vary.some((value) => value === '*' || value === 'cookie' || value === 'authorization')
}

async function clearPublicGetCache() {
  const cache = await caches.open(SHELL_CACHE)
  const keys = await cache.keys()
  await Promise.all(keys
    .filter((request) => PUBLIC_GET_PATHS.has(new URL(request.url).pathname))
    .map((request) => cache.delete(request)))
}

function handleAsset(event) {
  return caches.open(ASSET_CACHE).then(async (cache) => {
    const cached = await cache.match(event.request)
    if (cached) return cached
    const response = await fetch(event.request)
    if (response.ok) event.waitUntil(cache.put(event.request, response.clone()).then(() => trimAssetCache(cache)).catch(() => undefined))
    return response
  })
}

async function handleNetworkFirst(request) {
  const cache = await caches.open(SHELL_CACHE)
  try {
    const response = await fetch(request)
    if (response.ok) cache.put(request, response.clone()).catch(() => undefined)
    return response
  } catch {
    return (await cache.match(request)) ?? Response.error()
  }
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return
  const requestUrl = new URL(event.request.url)
  if (PUBLIC_GET_PATHS.has(requestUrl.pathname)) return event.respondWith(handlePublicGet(event.request))
  if (requestUrl.origin !== self.location.origin) return
  if (event.request.mode === 'navigate') return event.respondWith(handleNavigation(event.request, event))
  if (requestUrl.pathname.startsWith('/assets/')) return event.respondWith(handleAsset(event))
  if (requestUrl.pathname === '/sounds/new_order_alert.wav') return event.respondWith(handleAsset(event))
  if (NETWORK_FIRST_PATHS.has(requestUrl.pathname)) event.respondWith(handleNetworkFirst(event.request))
})

self.addEventListener('push', (event) => {
  let data = null
  try { data = event.data?.json() ?? null } catch { data = null }
  const message = data && typeof data === 'object' ? data : { title: 'Urban Tanker update', body: 'You have a new booking update.' }
  event.waitUntil(self.registration.showNotification(message.title ?? 'Urban Tanker update', { body: message.body ?? message.detail ?? '', icon: '/urban-tanker-mark-192.png', badge: '/urban-tanker-badge-96.png', data: { url: message.url ?? '/' } }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  let target
  try { target = new URL(event.notification.data?.url ?? '/', self.location.origin) } catch { return }
  if (target.origin !== self.location.origin) return
  event.waitUntil(clients.openWindow(target.href))
})

self.addEventListener('sync', (event) => {
  if (event.tag !== 'urban-tanker-outbox') return
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
    clients.forEach((client) => client.postMessage({ type: 'urban-tanker-sync' }))
  }))
})

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'urban-tanker-clear-public-cache') return
  event.waitUntil(clearPublicGetCache())
})
