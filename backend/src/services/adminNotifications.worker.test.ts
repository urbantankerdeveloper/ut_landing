import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => {
  process.env.MAIL_FROM = 'admin@example.com'
  process.env.ADMIN_NOTIFY_DEV_MODE = 'false'
  return {
    rows: [] as Array<Record<string, unknown>>,
    updates: [] as Array<{ sql: string; params: unknown[] }>,
    emailMode: 'success' as 'success' | 'temporary' | 'permanent',
    whatsappMode: 'success' as 'success' | 'temporary' | 'permanent',
  }
})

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

vi.mock('./adminWhatsAppCloud.js', () => ({
  sendAdminWhatsAppTemplate: vi.fn(async () => {
    if (state.whatsappMode === 'temporary') {
      return { queued: false, permanent: false, reason: 'Meta unavailable' }
    }
    if (state.whatsappMode === 'permanent') {
      return { queued: false, permanent: true, reason: 'Invalid template' }
    }
    return { queued: true, providerMessageId: 'wamid-1', providerResponse: { httpStatus: 200 } }
  }),
}))

import { runAdminNotificationOutboxSweep } from './adminNotifications.js'
import { adminNotificationEvents } from './adminNotificationContent.js'
import { sendEmail } from './providers.js'
import { sendAdminWhatsAppTemplate } from './adminWhatsAppCloud.js'

function outboxRow(event: string, channel: 'email' | 'whatsapp', id: string, attempts = 1) {
  return {
    id,
    booking_id: '20000000-0000-4000-8000-000000000001',
    event_type: event,
    channel,
    recipient: channel === 'email' ? 'admin@example.com' : '+918220015521',
    source_change_id: id,
    payload: {
      reference: 'UT-100',
      bookingId: '20000000-0000-4000-8000-000000000001',
      createdAt: new Date().toISOString(),
      service: 'Water tanker',
      amountPaise: 145000,
      paymentMethod: 'cod',
      status: 'pending_vendor',
    },
    attempts,
  }
}

describe('admin notification outbox worker', () => {
  beforeEach(() => {
    state.rows.length = 0
    state.updates.length = 0
    state.emailMode = 'success'
    state.whatsappMode = 'success'
    vi.mocked(sendEmail).mockClear()
    vi.mocked(sendAdminWhatsAppTemplate).mockClear()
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

  it('uses exponential backoff between retryable attempts', async () => {
    state.emailMode = 'temporary'
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      state.rows.push(outboxRow(
        'booking.confirmed',
        'email',
        `email-retry-${attempt}`,
        attempt,
      ))
    }

    await runAdminNotificationOutboxSweep(10)

    const delays = state.updates
      .filter((update) => update.sql.includes('next_attempt_at'))
      .map((update) => update.params[2])
    expect(delays).toEqual([60_000, 120_000, 240_000, 480_000])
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
      update.sql.includes('status = $2')
      && update.params.includes('permanent_failed'),
    )).toBe(true)
    expect(state.updates.some((update) => update.sql.includes('next_attempt_at'))).toBe(false)
  })

  it('sends every event to each channel once', async () => {
    for (const [index, event] of adminNotificationEvents.entries()) {
      state.rows.push(
        outboxRow(event, 'email', `email-${index}`),
        outboxRow(event, 'whatsapp', `whatsapp-${index}`),
      )
    }

    const result = await runAdminNotificationOutboxSweep(50)

    expect(result).toMatchObject({
      scanned: adminNotificationEvents.length * 2,
      sent: adminNotificationEvents.length * 2,
    })
    expect(sendEmail).toHaveBeenCalledTimes(adminNotificationEvents.length)
    expect(sendAdminWhatsAppTemplate).toHaveBeenCalledTimes(adminNotificationEvents.length)
  })

  it('sends two reassignments of one booking independently per channel', async () => {
    state.rows.push(
      outboxRow('booking.reassigned', 'email', 'reassignment-email-1'),
      outboxRow('booking.reassigned', 'whatsapp', 'reassignment-whatsapp-1'),
      outboxRow('booking.reassigned', 'email', 'reassignment-email-2'),
      outboxRow('booking.reassigned', 'whatsapp', 'reassignment-whatsapp-2'),
    )

    const result = await runAdminNotificationOutboxSweep(10)

    expect(result).toMatchObject({ scanned: 4, sent: 4 })
    expect(sendEmail).toHaveBeenCalledTimes(2)
    expect(sendAdminWhatsAppTemplate).toHaveBeenCalledTimes(2)
  })

  it('leaves a retryable provider outage isolated to the notification row', async () => {
    state.emailMode = 'temporary'
    state.rows.push(outboxRow('booking.confirmed', 'email', 'email-outage'))

    const result = await runAdminNotificationOutboxSweep(10)

    expect(result).toMatchObject({ scanned: 1, sent: 0, failed: 1 })
    expect(state.updates.some((update) =>
      update.sql.includes("status = 'pending'")
      && update.sql.includes('next_attempt_at'),
    )).toBe(true)
  })

  it('stops retrying after the fifth attempt', async () => {
    state.emailMode = 'temporary'
    state.rows.push(outboxRow('booking.confirmed', 'email', 'email-fifth-attempt', 5))

    await runAdminNotificationOutboxSweep(10)

    expect(state.updates.some((update) =>
      update.sql.includes("status = $2")
      && update.params.includes('failed'),
    )).toBe(true)
    expect(state.updates.some((update) => update.sql.includes('next_attempt_at'))).toBe(false)
  })

  it('does not send anything when no new status-change rows were queued', async () => {
    const result = await runAdminNotificationOutboxSweep(10)

    expect(result).toMatchObject({ scanned: 0, sent: 0, failed: 0 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(sendAdminWhatsAppTemplate).not.toHaveBeenCalled()
  })
})
