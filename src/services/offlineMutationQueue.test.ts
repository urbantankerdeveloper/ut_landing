import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearOfflineQueue,
  OFFLINE_MUTATION_RETENTION_MS,
  sanitizeQueuedMutation,
} from './offlineMutationQueue'

describe('offline mutation storage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('uses a 72-hour retention window', () => {
    expect(OFFLINE_MUTATION_RETENTION_MS).toBe(72 * 60 * 60 * 1000)
  })

  it('keeps only allowlisted fields and never stores authorization headers', () => {
    const result = sanitizeQueuedMutation({
      endpoint: '/vendor/payouts/request',
      init: {
        method: 'POST',
        headers: {
          Authorization: 'Bearer access-token',
          'Content-Type': 'application/json',
          'X-OTP': '123456',
        },
        body: JSON.stringify({ amount: 1250, periodStart: '2026-12-01', periodEnd: '2026-12-07' }),
      },
    })

    expect(result.init.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(result.init.body).toBe(JSON.stringify({ amount: 1250, periodStart: '2026-12-01', periodEnd: '2026-12-07' }))
  })

  it('rejects free-text and OTP fields that are not on the queue allowlist', () => {
    expect(() => sanitizeQueuedMutation({
      endpoint: '/vendor/orders/123e4567-e89b-12d3-a456-426614174000/transition',
      init: {
        method: 'PATCH',
        body: JSON.stringify({ orderId: '123e4567-e89b-12d3-a456-426614174000', action: 'reject', otp: '123456' }),
      },
    })).toThrow(/cannot be stored/)
  })

  it('clears legacy localStorage payloads and every offline IndexedDB database', async () => {
    const removed: string[] = []
    const storage = {
      length: 2,
      key: (index: number) => ['urban-tanker-vendor-offline-mutations:alice', 'unrelated'][index] ?? null,
      removeItem: vi.fn((key: string) => removed.push(key)),
    }
    const deleted: string[] = []
    const indexedDBMock = {
      databases: vi.fn().mockResolvedValue([
        { name: 'urban-tanker-outbox:alice' },
        { name: 'urban-tanker-outbox:bob' },
        { name: 'other-database' },
      ]),
      deleteDatabase: vi.fn((name: string) => {
        const request: { onsuccess?: () => void } = {}
        deleted.push(name)
        queueMicrotask(() => request.onsuccess?.())
        return request
      }),
    }
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('indexedDB', indexedDBMock)

    await clearOfflineQueue()

    expect(removed).toEqual(['urban-tanker-vendor-offline-mutations:alice'])
    expect(deleted).toEqual(['urban-tanker-outbox:anonymous', 'urban-tanker-outbox:alice', 'urban-tanker-outbox:bob'])
  })
})
