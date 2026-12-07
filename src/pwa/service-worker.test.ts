import { describe, expect, it, vi } from 'vitest'
import { runInNewContext } from 'node:vm'
import serviceWorkerSource from './service-worker.js?raw'

type WorkerEventHandler = (event: Record<string, unknown>) => void

function createWorker(cache: Cache, networkFetch: typeof fetch) {
  const listeners = new Map<string, WorkerEventHandler>()
  const workerSelf = {
    addEventListener: (type: string, handler: WorkerEventHandler) => listeners.set(type, handler),
    location: { origin: 'https://app.example.test' },
    registration: {},
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn() },
  }
  runInNewContext(serviceWorkerSource, {
    self: workerSelf,
    clients: { openWindow: vi.fn() },
    caches: { open: vi.fn().mockResolvedValue(cache) },
    fetch: networkFetch,
    Request,
    Response,
    Headers,
    URL,
    Promise,
    Date,
    setTimeout,
    clearTimeout,
  })
  return listeners
}

async function dispatchFetch(
  listeners: Map<string, WorkerEventHandler>,
  request: Request,
  additions: Record<string, unknown> = {},
  background: Promise<unknown>[] = [],
) {
  const response: { promise?: Promise<Response> } = {}
  listeners.get('fetch')?.({
    request,
    ...additions,
    respondWith: (promise: Promise<Response>) => { response.promise = promise },
    waitUntil: (promise: Promise<unknown>) => background.push(promise),
  })
  if (!response.promise) throw new Error('The service worker did not handle the request.')
  return response.promise
}

describe('service worker public GET cache', () => {
  it('does not read from or write to cache when Authorization is present', async () => {
    const cache = {
      match: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
      keys: vi.fn(),
    } as unknown as Cache
    const network = vi.fn().mockResolvedValue(new Response('private'))
    const listeners = createWorker(cache, network)

    const response = await dispatchFetch(
      listeners,
      new Request('https://api.example.test/api/config/flags', {
        headers: { Authorization: 'Bearer sensitive' },
      }),
    )

    expect(await response.text()).toBe('private')
    expect(cache.match).not.toHaveBeenCalled()
    expect(cache.put).not.toHaveBeenCalled()
  })

  it('does not cache requests that may use browser credentials', async () => {
    const cache = { match: vi.fn(), put: vi.fn(), delete: vi.fn(), keys: vi.fn() } as unknown as Cache
    const listeners = createWorker(cache, vi.fn().mockResolvedValue(new Response('response')))

    await dispatchFetch(listeners, new Request('https://api.example.test/api/config/flags', {
      credentials: 'include',
    }))

    expect(cache.match).not.toHaveBeenCalled()
    expect(cache.put).not.toHaveBeenCalled()
  })

  it.each([
    ['private cache control', { 'Cache-Control': 'private, max-age=600' }],
    ['cookie variation', { Vary: 'Cookie' }],
    ['set-cookie response', { 'Set-Cookie': 'session=secret' }],
  ])('does not cache a response with %s', async (_label, headers) => {
    const cache = {
      match: vi.fn().mockResolvedValue(null),
      put: vi.fn(),
      delete: vi.fn().mockResolvedValue(true),
      keys: vi.fn(),
    } as unknown as Cache
    const network = vi.fn().mockResolvedValue(new Response('response', { headers }))
    const listeners = createWorker(cache, network)

    await dispatchFetch(listeners, new Request('https://api.example.test/api/customer/services', { credentials: 'omit' }))

    expect(cache.put).not.toHaveBeenCalled()
    expect(cache.delete).toHaveBeenCalledOnce()
  })

  it('serves a fresh cached entry while revalidating and will not serve an expired entry offline', async () => {
    const freshCache = {
      match: vi.fn().mockResolvedValue(new Response('cached', {
        headers: { 'x-urban-tanker-cached-at': String(Date.now()) },
      })),
      put: vi.fn(),
      delete: vi.fn(),
      keys: vi.fn(),
    } as unknown as Cache
    const freshNetwork = vi.fn().mockResolvedValue(new Response('updated'))
    const freshWorker = createWorker(freshCache, freshNetwork)
    const freshResponse = await dispatchFetch(
      freshWorker,
      new Request('https://api.example.test/api/config/flags', { credentials: 'omit' }),
    )
    expect(await freshResponse.text()).toBe('cached')
    expect(freshNetwork).toHaveBeenCalledOnce()

    const expiredCache = {
      match: vi.fn().mockResolvedValue(new Response('too old', {
        headers: { 'x-urban-tanker-cached-at': String(Date.now() - 10 * 60 * 1000 - 1) },
      })),
      put: vi.fn(),
      delete: vi.fn(),
      keys: vi.fn(),
    } as unknown as Cache
    const expiredWorker = createWorker(expiredCache, vi.fn().mockRejectedValue(new TypeError('offline')))
    const expiredResponse = await dispatchFetch(
      expiredWorker,
      new Request('https://api.example.test/api/config/flags', { credentials: 'omit' }),
    )
    expect(expiredResponse.type).toBe('error')
  })

  it('deletes only the public API entries after the logout message', async () => {
    const publicFlags = new Request('https://api.example.test/api/config/flags')
    const publicServices = new Request('https://api.example.test/api/customer/services')
    const appAsset = new Request('https://app.example.test/assets/app.js')
    const cache = {
      keys: vi.fn().mockResolvedValue([publicFlags, publicServices, appAsset]),
      delete: vi.fn().mockResolvedValue(true),
    } as unknown as Cache
    const listeners = createWorker(cache, vi.fn())
    const cleanup: { promise?: Promise<void> } = {}
    listeners.get('message')?.({
      data: { type: 'urban-tanker-clear-public-cache' },
      waitUntil: (promise: Promise<void>) => { cleanup.promise = promise },
    })

    await cleanup.promise

    expect(cache.delete).toHaveBeenCalledTimes(2)
    expect(cache.delete).toHaveBeenCalledWith(publicFlags)
    expect(cache.delete).toHaveBeenCalledWith(publicServices)
  })

  it('uses the navigation preload response instead of issuing a duplicate fetch', async () => {
    const cache = {
      match: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined),
    } as unknown as Cache
    const network = vi.fn()
    const listeners = createWorker(cache, network)
    const navigation = new Request('https://app.example.test/workspace/customer')
    Object.defineProperty(navigation, 'mode', { value: 'navigate' })
    const preload = new Response('preloaded shell')

    const response = await dispatchFetch(
      listeners,
      navigation,
      { preloadResponse: Promise.resolve(preload) },
    )

    expect(await response.text()).toBe('preloaded shell')
    expect(network).not.toHaveBeenCalled()
    expect(cache.put).toHaveBeenCalledWith('/', expect.any(Response))
  })

  it('serves the cached shell immediately and refreshes it in the background', async () => {
    const cache = {
      match: vi.fn().mockResolvedValue(new Response('cached shell')),
      put: vi.fn().mockResolvedValue(undefined),
    } as unknown as Cache
    const network = vi.fn().mockResolvedValue(new Response('updated shell'))
    const listeners = createWorker(cache, network)
    const navigation = new Request('https://app.example.test/workspace/vendor')
    Object.defineProperty(navigation, 'mode', { value: 'navigate' })
    const background: Promise<unknown>[] = []

    const response = await dispatchFetch(listeners, navigation, { preloadResponse: Promise.resolve(null) }, background)

    expect(await response.text()).toBe('cached shell')
    expect(network).toHaveBeenCalledOnce()
    await Promise.all(background)
    expect(cache.put).toHaveBeenCalledWith('/', expect.any(Response))
  })

  it('caches the new-order alert sound as a runtime asset', async () => {
    const cache = {
      match: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined),
      keys: vi.fn().mockResolvedValue([]),
    } as unknown as Cache
    const network = vi.fn().mockResolvedValue(new Response('wav data'))
    const listeners = createWorker(cache, network)
    const request = new Request('https://app.example.test/sounds/new_order_alert.wav')
    const background: Promise<unknown>[] = []

    const response = await dispatchFetch(listeners, request, {}, background)

    expect(await response.text()).toBe('wav data')
    expect(network).toHaveBeenCalledWith(request)
    await Promise.all(background)
    expect(cache.put).toHaveBeenCalledWith(request, expect.any(Response))
  })
})
