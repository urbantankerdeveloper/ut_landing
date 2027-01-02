import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  results: new Map<string, unknown[]>(),
  push: vi.fn(),
  emit: vi.fn(),
}))

function queryBuilder(table: string) {
  const queue = state.results.get(table)
  const result = queue?.shift() ?? { data: null, error: null }
  state.results.set(table, queue ?? [])
  const builder: Record<string, unknown> = {}
  for (const method of [
    'select',
    'eq',
    'in',
    'is',
    'not',
    'update',
    'upsert',
    'insert',
  ]) {
    builder[method] = () => builder
  }
  builder.maybeSingle = () => Promise.resolve(result)
  builder.single = () => Promise.resolve(result)
  builder.then = (
    resolve: (value: unknown) => unknown,
    reject?: (reason: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject)
  return builder
}

vi.mock('../config.js', () => ({
  config: { DRIVER_OFFER_TTL_SECONDS: 60 },
}))
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn() },
}))
vi.mock('../supabase.js', () => ({
  supabase: { from: (table: string) => queryBuilder(table) },
}))
vi.mock('./pushNotifications.js', () => ({
  sendPushNotification: state.push,
}))
vi.mock('./realtime.js', () => ({
  emitRealtimeToDriver: state.emit,
}))

import { dispatchDriverOffers } from './driverDispatch.js'

describe('dispatchDriverOffers', () => {
  beforeEach(() => {
    state.results.clear()
    state.push.mockReset()
    state.emit.mockReset()
    state.push.mockResolvedValue({ delivered: 1, configured: true })
    state.results.set('bookings', [{
      data: {
        id: 'booking-1',
        reference: 'UT-100',
        vendor_id: 'vendor-1',
        driver_id: null,
        status: 'vendor_assigned',
      },
      error: null,
    }])
    state.results.set('drivers', [{
      data: [{ id: 'driver-1', auth_user_id: 'profile-1' }],
      error: null,
    }])
    state.results.set('driver_order_offers', [
      { data: [], error: null },
      {
        data: [{
          id: 'offer-1',
          driver_id: 'driver-1',
          status: 'offered',
          expires_at: '2027-01-01T10:01:00.000Z',
        }],
        error: null,
      },
    ])
    state.results.set('notifications', [{
      data: { id: 'notification-1' },
      error: null,
    }])
  })

  it('persists driver offers and shares the notification ID with push and realtime', async () => {
    await dispatchDriverOffers('booking-1')

    expect(state.emit).toHaveBeenCalledWith(
      'driver-1',
      'driver.order.new',
      expect.objectContaining({
        bookingId: 'booking-1',
        eventId: 'notification-1',
      }),
    )
    expect(state.push).toHaveBeenCalledWith(expect.objectContaining({
      recipientId: 'profile-1',
      data: expect.objectContaining({
        eventType: 'driver_order_offer',
        eventId: 'notification-1',
        notificationId: 'notification-1',
      }),
    }))
  })
})
