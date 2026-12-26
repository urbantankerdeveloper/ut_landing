import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ sql: string; params: unknown[] }>,
  emailMode: 'success' as 'success' | 'temporary' | 'permanent',
}))

vi.mock('../database.js', () => ({
  databasePool: {
    connect: vi.fn(async () => ({
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('with candidates') && sql.includes('returning outbox.*')) {
          return { rows: state.rows }
        }
        state.updates.push({ sql, params })
        return { rows: [] }
      },
      release: vi.fn(),
    })),
  },
}))

vi.mock('./providers.js', () => ({
  sendEmail: vi.fn(async () => {
    if (state.emailMode === 'temporary') {
      throw new Error('503 email provider unavailable')
    }
    if (state.emailMode === 'permanent') {
      throw new Error('401 unauthorized')
    }
    return { queued: true, providerMessageId: 'email-message-1' }
  }),
}))

vi.mock('./whatsapp.js', () => ({
  sendTemplateWhatsApp: vi.fn(async () => ({
    queued: true,
    requestId: 'wamid-1',
  })),
}))

import { runAdminNotificationOutboxSweep } from './adminNotifications.js'

describe('admin notification outbox worker', () => {
  beforeEach(() => {
    state.rows.length = 0
    state.updates.length = 0
    state.emailMode = 'success'
  })

  it('schedules temporary provider failures for retry', async () => {
    state.emailMode = 'temporary'
    state.rows.push({
      id: '00000000-0000-4000-8000-000000000001',
      booking_id: '20000000-0000-4000-8000-000000000001',
      event_type: 'booking.confirmed',
      channel: 'email',
      payload: {
        reference: 'UT-100',
        bookingId: '20000000-0000-4000-8000-000000000001',
        createdAt: new Date().toISOString(),
        service: 'Water tanker',
        amountPaise: 145000,
        paymentMethod: 'cod',
        status: 'pending_vendor',
      },
      attempts: 1,
    })

    const result = await runAdminNotificationOutboxSweep(10)

    expect(result.scanned).toBe(1)
    expect(state.updates.some((update) =>
      update.sql.includes("status = 'pending'")
      && update.sql.includes('next_attempt_at'),
    )).toBe(true)
  })

  it('marks permanent email failures without scheduling a retry', async () => {
    state.emailMode = 'permanent'
    state.rows.push({
      id: '00000000-0000-4000-8000-000000000002',
      booking_id: '20000000-0000-4000-8000-000000000002',
      event_type: 'booking.partner_assigned',
      channel: 'email',
      payload: {
        reference: 'UT-101',
        bookingId: '20000000-0000-4000-8000-000000000002',
        createdAt: new Date().toISOString(),
        service: 'Water tanker',
        amountPaise: 145000,
        paymentMethod: 'gateway',
        status: 'vendor_assigned',
      },
      attempts: 1,
    })

    await runAdminNotificationOutboxSweep(10)

    expect(state.updates.some((update) =>
      update.sql.includes("status = 'permanent_failed'")
    )).toBe(true)
  })
})
