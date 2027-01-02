import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../config.js', () => ({
  config: {
    ONESIGNAL_APP_ID: 'app-id',
    ONESIGNAL_REST_API_KEY: 'secret',
    EXTERNAL_FETCH_TIMEOUT_MS: 1000,
  },
}))
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn() },
}))
vi.mock('../supabase.js', () => ({
  supabase: {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: async () => ({ data: [{ id: 'device-1', token: 'subscription-1' }], error: null }),
        }),
      }),
    }),
  },
}))

import { sendPushNotification } from './pushNotifications.js'

describe('sendPushNotification', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'push-1', recipients: 1 }),
    })
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('adds a unique event ID to push data without replacing caller data', async () => {
    await sendPushNotification({
      recipientId: 'customer-1',
      title: 'Booking update',
      data: { bookingId: 'booking-1' },
    })

    const requestBody = JSON.parse(fetchMock.mock.calls[0]![1].body as string)
    expect(requestBody.data).toMatchObject({ bookingId: 'booking-1' })
    expect(requestBody.data.eventId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    )
  })

  it('preserves an event ID associated with the persisted notification', async () => {
    await sendPushNotification({
      recipientId: 'customer-1',
      title: 'Booking update',
      data: { eventId: 'notification-1' },
    })

    const requestBody = JSON.parse(fetchMock.mock.calls[0]![1].body as string)
    expect(requestBody.data.eventId).toBe('notification-1')
  })
})
