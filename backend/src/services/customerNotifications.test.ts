import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  insert: vi.fn(),
  emitRealtimeToUser: vi.fn(),
  sendPushNotification: vi.fn(),
}))

vi.mock('../supabase.js', () => ({
  supabase: {
    from: (table: string) => table === 'notification_preferences'
      ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }
      : {
          insert: mocks.insert,
        },
  },
}))
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn() },
}))
vi.mock('./realtime.js', () => ({
  emitRealtimeToUser: mocks.emitRealtimeToUser,
}))
vi.mock('./pushNotifications.js', () => ({
  sendPushNotification: mocks.sendPushNotification,
}))

import { notifyCustomer } from './customerNotifications.js'

describe('notifyCustomer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.insert.mockImplementation((payload: Record<string, unknown>) => ({
      select: () => ({
        single: async () => ({ data: { id: 'notification-1', ...payload }, error: null }),
      }),
    }))
    mocks.sendPushNotification.mockResolvedValue({ delivered: 1, configured: true })
  })

  it('uses the persisted notification ID as the push event ID', async () => {
    await notifyCustomer({
      customerId: 'customer-1',
      eventType: 'booking.updated',
      title: 'Booking updated',
      bookingId: 'booking-1',
    })

    expect(mocks.sendPushNotification).toHaveBeenCalledWith({
      recipientId: 'customer-1',
      title: 'Booking updated',
      body: undefined,
      data: {
        eventType: 'booking.updated',
        eventId: 'notification-1',
        bookingId: 'booking-1',
      },
    })
  })
})
