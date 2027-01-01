import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  claimedRows: [] as Array<{
    id: string
    booking_id: string
    event_type: 'assigned' | 'reassigned' | 'trip_started' | 'cancelled' | 'delivered'
    channel: 'email' | 'whatsapp'
    attempts: number
  }>,
  booking: {
    id: '',
    reference: '',
    order_group_reference: null as string | null,
    status: '',
    customer_id: null as string | null,
    scheduled_for: null as string | null,
    driver_id: null as string | null,
    vehicle_id: null as string | null,
  },
  profile: { phone_e164: null as string | null, whatsapp_tracking_opt_in: false },
  user: { data: { user: { email: null as string | null } }, error: null },
  vehicle: null as { registration_number: string } | null,
  driver: null as { name: string; mobile_e164: string } | null,
  finalized: [] as Array<{ sql: string; params: unknown[] }>,
  sendTemplateEmail: vi.fn(),
  sendTemplateWhatsApp: vi.fn(),
  poolQuery: vi.fn(),
  clientQuery: vi.fn(),
}))

state.poolQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
  state.finalized.push({ sql, params })
  return { rows: [], rowCount: 1 }
})
state.clientQuery.mockImplementation(async (sql: string) => {
  if (sql.includes('with candidates')) {
    const rows = state.claimedRows.splice(0)
    return { rows, rowCount: rows.length }
  }
  return { rows: [], rowCount: 0 }
})

vi.mock('../database.js', () => ({
  databasePool: {
    connect: async () => ({ query: state.clientQuery, release: vi.fn() }),
    query: state.poolQuery,
  },
}))
vi.mock('../config.js', () => ({
  config: { FRONTEND_ORIGIN: 'https://urban-tanker.example' },
}))
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}))
vi.mock('../supabase.js', () => ({
  supabase: {
    from: (table: string) => {
      const query = {
        select: vi.fn(() => query),
        eq: vi.fn(() => query),
        maybeSingle: vi.fn(async () => {
          if (table === 'bookings') return { data: state.booking, error: null }
          if (table === 'profiles') return { data: state.profile, error: null }
          if (table === 'vehicles') return { data: state.vehicle, error: null }
          if (table === 'drivers') return { data: state.driver, error: null }
          return { data: null, error: null }
        }),
      }
      return query
    },
    auth: { admin: { getUserById: async () => state.user } },
  },
}))
vi.mock('./emailTemplates.js', () => ({
  sendTemplateEmail: state.sendTemplateEmail,
}))
vi.mock('./whatsapp.js', () => ({
  sendTemplateWhatsApp: state.sendTemplateWhatsApp,
}))

import { runBookingTrackingMessageOutboxSweep } from './bookingTrackingMessages.js'

const bookingId = '20000000-0000-4000-8000-000000000001'

function enqueue(
  event_type: 'assigned' | 'reassigned' | 'trip_started' | 'cancelled' | 'delivered',
  channel: 'email' | 'whatsapp',
) {
  state.claimedRows.push({
    id: `${event_type}-${channel}`,
    booking_id: bookingId,
    event_type,
    channel,
    attempts: 1,
  })
}

beforeEach(() => {
  state.claimedRows.length = 0
  state.finalized.length = 0
  state.booking = {
    id: bookingId,
    reference: 'UT-100',
    order_group_reference: null,
    status: 'vendor_assigned',
    customer_id: 'customer-1',
    scheduled_for: '2026-10-08T10:00:00.000Z',
    driver_id: 'driver-1',
    vehicle_id: 'vehicle-1',
  }
  state.profile = { phone_e164: '+919000000000', whatsapp_tracking_opt_in: true }
  state.user = { data: { user: { email: 'registered@example.com' } }, error: null }
  state.vehicle = { registration_number: 'TN-01-AB-1234' }
  state.driver = { name: 'Ravi', mobile_e164: '+919111111111' }
  state.sendTemplateEmail.mockReset().mockResolvedValue({ queued: true, providerMessageId: 'email-message-1' })
  state.sendTemplateWhatsApp.mockReset().mockResolvedValue({ queued: true, requestId: 'wa-message-1' })
  state.clientQuery.mockClear()
  state.poolQuery.mockClear()
})

describe('booking tracking message outbox', () => {
  it.each([
    ['assigned', 'vendor_assigned', 'Driver assigned'],
    ['reassigned', 'accepted', 'Driver reassigned'],
    ['trip_started', 'en_route', 'En route'],
  ] as const)('sends active tracking details for %s only to registered contacts', async (event, status, expectedStatus) => {
    state.booking.status = status
    enqueue(event, 'email')

    const result = await runBookingTrackingMessageOutboxSweep()

    expect(result).toEqual({ scanned: 1, sent: 1, failed: 0 })
    expect(state.sendTemplateEmail).toHaveBeenCalledWith('booking_tracking_active', 'registered@example.com', expect.objectContaining({
      reference: 'UT-100',
      status: expectedStatus,
      driver: 'Ravi',
      phone: '+919111111111',
      vehicle: 'TN-01-AB-1234',
      trackingUrl: `https://urban-tanker.example/track/${bookingId}`,
    }))
    expect(state.finalized[0]?.sql).toContain("status = 'sent'")
  })

  it.each([
    ['cancelled', 'cancelled', 'Cancelled'],
    ['delivered', 'delivered', 'Delivered'],
  ] as const)('sends a %s message without driver or tracking details', async (event, status, expectedStatus) => {
    state.booking.status = status
    enqueue(event, 'whatsapp')

    const result = await runBookingTrackingMessageOutboxSweep()

    expect(result).toEqual({ scanned: 1, sent: 1, failed: 0 })
    expect(state.sendTemplateWhatsApp).toHaveBeenCalledWith('booking_tracking_terminal', '+919000000000', {
      reference: 'UT-100',
      status: expectedStatus,
    })
  })

  it('logs an email contact gap while still delivering on opted-in WhatsApp', async () => {
    state.user = { data: { user: { email: null } }, error: null }
    enqueue('assigned', 'email')
    enqueue('assigned', 'whatsapp')

    const result = await runBookingTrackingMessageOutboxSweep()

    expect(result).toEqual({ scanned: 2, sent: 1, failed: 1 })
    expect(state.sendTemplateEmail).not.toHaveBeenCalled()
    expect(state.sendTemplateWhatsApp).toHaveBeenCalledTimes(1)
    expect(state.finalized.some(({ sql, params }) => sql.includes("status = $2") && params[1] === 'permanent_failed')).toBe(true)
  })

  it('does not send WhatsApp without recorded customer opt-in', async () => {
    state.profile.whatsapp_tracking_opt_in = false
    enqueue('assigned', 'whatsapp')

    const result = await runBookingTrackingMessageOutboxSweep()

    expect(result).toEqual({ scanned: 1, sent: 0, failed: 1 })
    expect(state.sendTemplateWhatsApp).not.toHaveBeenCalled()
    expect(state.finalized.some(({ params }) => params[1] === 'permanent_failed')).toBe(true)
  })

  it('schedules retry after provider failure', async () => {
    state.sendTemplateEmail.mockResolvedValue({ queued: false, reason: 'Provider temporarily unavailable' })
    enqueue('assigned', 'email')

    const result = await runBookingTrackingMessageOutboxSweep()

    expect(result).toEqual({ scanned: 1, sent: 0, failed: 1 })
    expect(state.finalized[0]?.sql).toContain("status = $2")
    expect(state.finalized[0]?.params).toEqual(['assigned-email', 'failed', 'Provider temporarily unavailable', 60_000])
  })
})
