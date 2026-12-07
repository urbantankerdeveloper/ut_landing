import { useAuthStore } from '../stores/authStore'

export type QueuedMutation = {
  id: string
  endpoint: string
  init: Pick<RequestInit, 'method' | 'headers' | 'body'>
  createdAt: string
  serverMutationId?: string
  clientVersion: number
  conflictStatus: 'queued' | 'conflict' | 'applied' | 'discarded'
}

export const OFFLINE_MUTATION_RETENTION_MS = 72 * 60 * 60 * 1000
const LEGACY_STORAGE_PREFIX = 'urban-tanker-vendor-offline-mutations'
const DB_PREFIX = 'urban-tanker-outbox'
const STORE_NAME = 'mutations'
const SYNC_TAG = 'urban-tanker-outbox'

type AllowlistRule = {
  method: string
  path: RegExp
  fields: readonly string[]
}

const QUEUED_MUTATION_ALLOWLIST: readonly AllowlistRule[] = [
  { method: 'POST', path: /^\/vendor\/payouts\/request$/, fields: ['amount', 'periodStart', 'periodEnd'] },
  { method: 'PATCH', path: /^\/vendor\/services\/[a-z0-9_-]+\/availability$/i, fields: ['enabled'] },
  { method: 'POST', path: /^\/vendor\/attendance$/, fields: ['driverId', 'status', 'date'] },
  { method: 'PATCH', path: /^\/vendor\/documents\/[a-z0-9_-]+$/, fields: ['expiresOn', 'verification'] },
  { method: 'PATCH', path: /^\/vendor\/orders\/[a-z0-9-]+\/transition$/i, fields: ['orderId', 'action', 'status', 'vehicleId', 'driverId'] },
]

let loadedOwner: string | null = null
let queue: QueuedMutation[] = []
let persistenceReady: Promise<void> = Promise.resolve()
let inFlightFlush: Promise<number> | null = null

function currentOwner() {
  return useAuthStore.getState().user?.username ?? 'anonymous'
}

function databaseName(owner: string) { return `${DB_PREFIX}:${owner}` }

function withinRetention(mutation: QueuedMutation) {
  const createdAt = Date.parse(mutation.createdAt)
  return Number.isFinite(createdAt) && Date.now() - createdAt < OFFLINE_MUTATION_RETENTION_MS
}

function allowlistRule(endpoint: string, method: string) {
  let url: URL
  try {
    url = new URL(endpoint, typeof location === 'undefined' ? 'https://urban-tanker.invalid' : location.origin)
  } catch {
    throw new Error('This action cannot be queued securely while offline.')
  }
  if (url.origin !== 'https://urban-tanker.invalid' && typeof location !== 'undefined' && url.origin !== location.origin) {
    throw new Error('This action cannot be queued securely while offline.')
  }
  if (url.search || url.hash) throw new Error('This action cannot be queued securely while offline.')
  return QUEUED_MUTATION_ALLOWLIST.find((rule) => rule.method === method && rule.path.test(url.pathname))
}

export function sanitizeQueuedMutation(
  mutation: Omit<QueuedMutation, 'id' | 'createdAt' | 'clientVersion' | 'conflictStatus'>,
): Omit<QueuedMutation, 'id' | 'createdAt' | 'clientVersion' | 'conflictStatus'> {
  const method = (mutation.init.method ?? 'GET').toUpperCase()
  const rule = allowlistRule(mutation.endpoint, method)
  if (!rule || typeof mutation.init.body !== 'string') {
    throw new Error('This action cannot be queued securely while offline.')
  }

  let payload: unknown
  try {
    payload = JSON.parse(mutation.init.body)
  } catch {
    throw new Error('This action cannot be queued securely while offline.')
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('This action cannot be queued securely while offline.')
  }

  const source = payload as Record<string, unknown>
  const allowedFields = new Set(rule.fields)
  if (Object.keys(source).some((field) => !allowedFields.has(field))) {
    throw new Error('This action contains fields that cannot be stored for offline use.')
  }

  const safePayload: Record<string, string | number | boolean> = {}
  for (const [field, value] of Object.entries(source)) {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new Error('This action contains fields that cannot be stored for offline use.')
    }
    safePayload[field] = value
  }

  const sourceHeaders = new Headers(mutation.init.headers)
  const safeHeaders: Record<string, string> = {}
  const contentType = sourceHeaders.get('Content-Type')
  if (contentType?.toLowerCase() === 'application/json') safeHeaders['Content-Type'] = contentType

  const baseUrl = typeof location === 'undefined' ? 'https://urban-tanker.invalid' : location.origin
  const endpoint = new URL(mutation.endpoint, baseUrl)
  return {
    endpoint: `${endpoint.pathname}${endpoint.search}`,
    init: {
      method,
      headers: safeHeaders,
      body: JSON.stringify(safePayload),
    },
  }
}

function idbAvailable() {
  return typeof indexedDB !== 'undefined'
}

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: 'id' })
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close()
      resolve(request.result)
    }
    request.onerror = () => reject(request.error)
  })
}

async function loadFromOutbox(owner: string) {
  if (!idbAvailable()) return
  const db = await openDatabase(databaseName(owner))
  try {
    const records = await new Promise<QueuedMutation[]>((resolve, reject) => {
      const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll()
      request.onsuccess = () => resolve(request.result as QueuedMutation[])
      request.onerror = () => reject(request.error)
    })
    if (loadedOwner !== owner) return
    const retained = records.flatMap((record) => {
      if (!withinRetention(record)) return []
      try {
        return [{ ...record, ...sanitizeQueuedMutation(record) }]
      } catch {
        return []
      }
    })
    queue = retained
    if (retained.length !== records.length) await saveOutbox(owner, retained)
  } finally {
    db.close()
  }
}

async function saveOutbox(owner: string, records: QueuedMutation[]) {
  if (!idbAvailable()) throw new Error('IndexedDB is unavailable; offline changes cannot be saved securely.')
  const db = await openDatabase(databaseName(owner))
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      transaction.objectStore(STORE_NAME).clear()
      records.forEach((record) => transaction.objectStore(STORE_NAME).put(record))
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    db.close()
  }
}

function persist() {
  const owner = loadedOwner ?? currentOwner()
  const snapshot = queue
  persistenceReady = persistenceReady.catch(() => undefined).then(() => saveOutbox(owner, snapshot))
  return persistenceReady
}

function syncOwner() {
  const owner = currentOwner()
  if (owner === loadedOwner) return
  loadedOwner = owner
  queue = []
  persistenceReady = typeof window === 'undefined'
    ? Promise.resolve()
    : loadFromOutbox(owner).catch(() => {
      queue = []
      console.warn('Offline changes could not be loaded from IndexedDB.')
    })
}

function requestBackgroundSync() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  void navigator.serviceWorker.ready.then((registration) => {
    const syncManager = (registration as ServiceWorkerRegistration & { sync?: { register: (tag: string) => Promise<void> } }).sync
    if (syncManager) return syncManager.register(SYNC_TAG)
  }).catch(() => { /* online event fallback still flushes the queue */ })
}

function deleteDatabase(name: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error ?? new Error('Offline database deletion failed.'))
    request.onblocked = () => reject(new Error('Offline database deletion is blocked by another open tab.'))
  })
}

function removeLegacyLocalStorageQueues() {
  if (typeof localStorage === 'undefined') return
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index)
    if (key?.startsWith(LEGACY_STORAGE_PREFIX)) localStorage.removeItem(key)
  }
}

export async function clearOfflineQueue() {
  const owner = loadedOwner ?? currentOwner()
  const pendingPersistence = persistenceReady
  queue = []
  loadedOwner = null
  persistenceReady = Promise.resolve()
  await pendingPersistence.catch(() => {
    console.warn('Pending offline changes could not be saved before sign-out cleanup.')
  })
  removeLegacyLocalStorageQueues()
  if (!idbAvailable()) return

  const names = new Set([databaseName(owner)])
  if (typeof indexedDB.databases === 'function') {
    const databases = await indexedDB.databases()
    databases.forEach((database) => {
      if (database.name?.startsWith(`${DB_PREFIX}:`)) names.add(database.name)
    })
  }
  const results = await Promise.allSettled([...names].map(deleteDatabase))
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failed) throw failed.reason
}

export function queuedMutations() { syncOwner(); return [...queue] }
export function retryQueuedMutation(id: string) { syncOwner(); queue = queue.map((item) => item.id === id ? { ...item, conflictStatus: 'queued' as const } : item); void persist().catch(() => console.warn('An offline change could not be saved.')); requestBackgroundSync() }
export function discardQueuedMutation(id: string) { syncOwner(); queue = queue.filter((item) => item.id !== id); void persist().catch(() => console.warn('An offline change could not be saved.')) }
export function enqueueMutation(mutation: Omit<QueuedMutation, 'id' | 'createdAt' | 'clientVersion' | 'conflictStatus'>) {
  syncOwner()
  const safeMutation = sanitizeQueuedMutation(mutation)
  const previous = queue.filter((item) => item.endpoint === safeMutation.endpoint).length
  queue = [...queue, { ...safeMutation, id: crypto.randomUUID(), createdAt: new Date().toISOString(), clientVersion: previous + 1, conflictStatus: 'queued' }]
  void persist().catch(() => console.warn('An offline change could not be saved.'))
  requestBackgroundSync()
  return queue.length
}
export function queuedMutationCount() { syncOwner(); return queue.length }

function offlineMutationDetails(mutation: QueuedMutation) {
  const path = mutation.endpoint.split('?')[0]
  const segments = path.split('/').filter(Boolean)
  const entityId = segments.length > 2 && /^[0-9a-f-]{36}$/i.test(segments[2]) ? segments[2] : undefined
  const payload = JSON.parse(String(mutation.init.body)) as Record<string, unknown>
  return { mutationType: mutation.init.method?.toLowerCase() ?? 'mutation', entityType: segments[1] ?? 'unknown', entityId, payload }
}

export function flushMutationQueue(
  fetcher: (endpoint: string, init: RequestInit) => Promise<unknown>,
  registerMutation?: (mutation: { mutationType: string; entityType: string; entityId?: string; payload: Record<string, unknown>; clientVersion: number }, signal?: AbortSignal) => Promise<{ id: string }>,
  signal?: AbortSignal,
) {
  inFlightFlush ??= runFlush(fetcher, registerMutation, signal).finally(() => { inFlightFlush = null })
  return inFlightFlush
}

async function runFlush(
  fetcher: (endpoint: string, init: RequestInit) => Promise<unknown>,
  registerMutation?: (mutation: { mutationType: string; entityType: string; entityId?: string; payload: Record<string, unknown>; clientVersion: number }, signal?: AbortSignal) => Promise<{ id: string }>,
  signal?: AbortSignal,
) {
  if (signal?.aborted || typeof navigator === 'undefined' || !navigator.onLine) return 0
  syncOwner()
  await persistenceReady
  const owner = loadedOwner
  const sent = new Set<string>()
  const failed = new Set<string>()
  const serverIds = new Map<string, string>()
  let flushed = 0
  for (const mutation of queue.filter(withinRetention)) {
    if (signal?.aborted) break
    if (loadedOwner !== owner) break
    try {
      let serverMutationId = mutation.serverMutationId
      if (!serverMutationId && registerMutation) {
        serverMutationId = (await registerMutation({ ...offlineMutationDetails(mutation), clientVersion: mutation.clientVersion }, signal)).id
        serverIds.set(mutation.id, serverMutationId)
      }
      const init = { ...mutation.init, signal, headers: { ...(mutation.init.headers ?? {}), ...(serverMutationId ? { 'x-offline-mutation-id': serverMutationId } : {}), 'x-client-version': String(mutation.clientVersion) } }
      await fetcher(mutation.endpoint, init)
      sent.add(mutation.id)
      flushed += 1
    } catch {
      if (signal?.aborted) break
      failed.add(mutation.id)
    }
  }
  if (loadedOwner !== owner) return flushed
  queue = queue
    .filter((item) => !sent.has(item.id) && withinRetention(item))
    .map((item) => ({
      ...item,
      ...(serverIds.has(item.id) ? { serverMutationId: serverIds.get(item.id) } : {}),
      ...(failed.has(item.id) ? { conflictStatus: 'conflict' as const } : {}),
    }))
  await persist()
  return flushed
}
