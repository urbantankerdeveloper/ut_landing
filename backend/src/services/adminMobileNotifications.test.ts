import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  adminRows: [{ id: 'admin-1' }],
  inserted: [] as Array<Record<string, unknown>>,
  sendPushNotification: vi.fn(),
}))

vi.mock('../supabase.js', () => ({
  supabase: {
    from: (table: string) => table === 'profiles'
      ? { select: () => ({ eq: async () => ({ data: state.adminRows, error: null }) }) }
      : {
          insert: (rows: Array<Record<string, unknown>>) => {
            state.inserted = rows
            return {
              select: async () => ({
                data: rows.map((row, index) => ({
                  id: `notification-${index + 1}`,
                  recipient_id: row.recipient_id,
                })),
                error: null,
              }),
            }
          },
        },
  },
}))
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn() },
}))
vi.mock('./pushNotifications.js', () => ({
  sendPushNotification: state.sendPushNotification,
}))

import { createAdminNotifications } from './adminMobileNotifications.js'

describe('createAdminNotifications', () => {
  beforeEach(() => {
    state.adminRows = [{ id: 'admin-1' }]
    state.inserted = []
    state.sendPushNotification.mockReset()
    state.sendPushNotification.mockResolvedValue({ delivered: 1, configured: true })
  })

  it('persists an admin inbox item and pushes the same notification ID', async () => {
    const count = await createAdminNotifications({
      eventType: 'driver.access_issue.created',
      title: 'Driver reported an access issue',
      payload: { bookingId: 'booking-1' },
      push: {
        body: 'A driver needs help with an active delivery.',
        data: { bookingId: 'booking-1' },
      },
    })

    expect(count).toBe(1)
    expect(state.inserted[0]).toMatchObject({
      recipient_id: 'admin-1',
      event_type: 'driver.access_issue.created',
      payload: { bookingId: 'booking-1' },
    })
    expect(state.sendPushNotification).toHaveBeenCalledWith({
      recipientId: 'admin-1',
      title: 'Driver reported an access issue',
      body: 'A driver needs help with an active delivery.',
      data: {
        eventType: 'driver.access_issue.created',
        eventId: 'notification-1',
        notificationId: 'notification-1',
        bookingId: 'booking-1',
      },
    })
  })
})
