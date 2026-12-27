import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  results: new Map<string, unknown[]>(),
  selects: [] as Array<{ table: string; columns: string }>,
  rpc: vi.fn(),
  emitRealtime: vi.fn(),
  notifyCustomerOfBookingStatus: vi.fn(),
}))

function queryBuilder(table: string) {
  const result = state.results.get(table)?.shift() ?? { data: null, error: null }
  const builder: Record<string, unknown> = {}
  for (const method of [
    'eq',
    'in',
    'is',
    'not',
    'gte',
    'lte',
    'lt',
    'order',
    'limit',
    'range',
  ]) {
    builder[method] = () => builder
  }
  builder.select = (columns: string) => {
    state.selects.push({ table, columns })
    return builder
  }
  builder.maybeSingle = () => Promise.resolve(result)
  builder.single = () => Promise.resolve(result)
  builder.then = (
    resolve: (value: unknown) => unknown,
    reject?: (reason: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject)
  return builder
}

vi.mock('../supabase.js', () => ({
  supabase: {
    from: (table: string) => queryBuilder(table),
    rpc: (...args: unknown[]) => state.rpc(...args),
  },
}))
vi.mock('../config.js', () => ({
  config: { featureFlags: { AUTH_MOUNT_ONCE: false } },
}))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (
    request: object,
    _response: unknown,
    next: () => void,
  ) => {
    Object.assign(request, {
      authUser: { id: 'admin-profile-id' },
      profile: {
        id: 'admin-profile-id',
        role: 'admin',
        admin_role: 'operations',
        is_active: true,
      },
    })
    next()
  },
  requireAdminScope: () => (_request: unknown, _response: unknown, next: () => void) => next(),
  requireRole: () => (_request: unknown, _response: unknown, next: () => void) => next(),
}))
vi.mock('../services/paymentReconciliation.js', () => ({ ATTENTION_NOTES: [] }))
vi.mock('../services/realtime.js', () => ({
  emitBookingLifecycleEvent: vi.fn(),
  emitRealtime: (...args: unknown[]) => state.emitRealtime(...args),
  emitRealtimeToVendor: vi.fn(),
  realtimeHealth: vi.fn(),
}))
vi.mock('../services/driverDispatch.js', () => ({
  dispatchDriverOffers: vi.fn(),
  notifyAssignedDriver: vi.fn(),
}))
vi.mock('../services/customerNotifications.js', () => ({ notifyCustomer: vi.fn() }))
vi.mock('../services/jobs.js', () => ({ runStorageCleanupSweep: vi.fn() }))
vi.mock('../services/bookingLifecycle.js', () => ({
  transitionBooking: vi.fn(),
}))
vi.mock('../services/pricingMath.js', () => ({
  buildVendorPayouts: vi.fn(),
  DEFAULT_VENDOR_SHARE_RATE: 0.8,
}))
vi.mock('../services/authCache.js', () => ({
  invalidateAuthProfile: vi.fn(),
  invalidateAuthVendor: vi.fn(),
}))
vi.mock('../services/manualAssignmentMode.js', () => ({
  getManualAssignmentModeEnabled: vi.fn(),
  setManualAssignmentModeEnabled: vi.fn(),
}))
vi.mock('../services/bookingNotifications.js', () => ({
  notifyCustomerOfBookingStatus: (...args: unknown[]) =>
    state.notifyCustomerOfBookingStatus(...args),
  notifyCustomerOfBookingWhatsApp: vi.fn(),
}))
vi.mock('../services/vendorNotifications.js', () => ({
  notifyVendorByProfileId: vi.fn(),
}))
vi.mock('../lib/logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }))
vi.mock('../lib/phone.js', () => ({ toE164IndianMobile: vi.fn() }))
vi.mock('../services/catalogCache.js', () => ({
  cachedCatalog: vi.fn(),
  invalidateCatalog: vi.fn(),
}))
vi.mock('../services/adminDashboard.js', () => ({
  ACTIVE_BOOKING_STATUSES: [],
  groupAvailabilityByArea: vi.fn(),
  indiaDayBounds: vi.fn(),
}))
vi.mock('../services/invoices.js', () => ({ createInvoiceIfEligible: vi.fn() }))

import adminExtendedRouter from './adminExtended.js'

const bookingId = '11111111-1111-4111-8111-111111111111'
const app = express().use(express.json()).use(adminExtendedRouter)

beforeEach(() => {
  state.results.clear()
  state.selects = []
  state.rpc.mockReset()
  state.emitRealtime.mockReset()
  state.notifyCustomerOfBookingStatus.mockReset()
})

describe('admin booking detail and reschedule endpoints', () => {
  it('returns masked customer contact and excludes delivery secrets and raw webhook data', async () => {
    const booking = {
      id: bookingId,
      reference: 'UT-1001',
      customer_id: 'customer-id',
      customer_phone_e164: '+919876543210',
      service_code: 'water',
      capacity_litres: 12000,
      scheduled_for: '2025-01-01T10:00:00.000Z',
      address_text: 'Bengaluru',
      latitude: 12.9,
      longitude: 77.6,
      quoted_amount_paise: 100000,
      status: 'pending_vendor',
      cancellation_reason: null,
      created_at: '2024-12-01T10:00:00.000Z',
      updated_at: '2024-12-01T10:00:00.000Z',
      vendor_id: null,
      vehicle_id: null,
      driver_id: null,
      payment_method: 'gateway',
      delivery_otp_hash: 'must-not-leak',
    }
    state.results.set('bookings', [{ data: booking, error: null }])
    state.results.set('profiles', [{
      data: { full_name: 'Jordan Smith', phone_e164: '+919876543210' },
      error: null,
    }])
    state.results.set('vendors', [{ data: null, error: null }])
    state.results.set('vehicles', [{ data: null, error: null }])
    state.results.set('drivers', [{ data: null, error: null }])
    state.results.set('payments', [{
      data: {
        id: 'payment-id',
        amount_paise: 100000,
        currency: 'INR',
        status: 'paid',
        method: 'card',
        refunded_paise: 0,
        captured_at: null,
        raw_webhook: { card_number: 'secret' },
      },
      error: null,
    }])
    state.results.set('booking_events', [{ data: [], error: null }])
    state.results.set('booking_schedule_changes', [{ data: [], error: null }])
    state.results.set('admin_notification_outbox', [{ data: [], error: null }])

    const response = await request(app).get(`/orders/${bookingId}`)

    expect(response.status).toBe(200)
    expect(response.body.customer_phone_masked).toContain('••')
    expect(JSON.stringify(response.body)).not.toContain('9876543210')
    expect(JSON.stringify(response.body)).not.toContain('must-not-leak')
    expect(JSON.stringify(response.body)).not.toContain('card_number')
    expect(state.selects.find((query) => query.table === 'bookings')?.columns)
      .not.toContain('delivery_otp_hash')
    expect(state.selects.find((query) => query.table === 'payments')?.columns)
      .not.toContain('raw_webhook')
  })

  it('requires a reason and a future schedule before calling the RPC', async () => {
    const response = await request(app)
      .patch(`/orders/${bookingId}/reschedule`)
      .send({ scheduledFor: '2035-01-01T10:00:00.000Z' })

    expect(response.status).toBe(400)
    expect(state.rpc).not.toHaveBeenCalled()
  })

  it('returns eligible vehicle and nearest available driver matches', async () => {
    state.results.set('bookings', [
      {
        data: {
          id: bookingId,
          status: 'pending_vendor',
          service_code: 'water',
          capacity_litres: 10000,
          latitude: 12.9,
          longitude: 77.6,
          vehicle_id: null,
          driver_id: null,
        },
        error: null,
      },
      { data: [], error: null },
    ])
    state.results.set('vendors', [{
      data: [{
        id: 'vendor-id',
        business_name: 'City Water',
        is_online: true,
        verification: 'approved',
      }],
      error: null,
    }])
    state.results.set('vehicles', [{
      data: [{
        id: 'vehicle-id',
        vendor_id: 'vendor-id',
        registration_number: 'KA01AB1234',
        capacity_litres: 12000,
        supported_services: ['water'],
        is_active: true,
        verification: 'approved',
      }],
      error: null,
    }])
    state.results.set('drivers', [{
      data: [{
        id: 'driver-id',
        vendor_id: 'vendor-id',
        name: 'A Driver',
        latitude: 12.91,
        longitude: 77.61,
        is_active: true,
        is_online: true,
        verification: 'approved',
      }],
      error: null,
    }])

    const response = await request(app)
      .get(`/orders/${bookingId}/eligible-vehicles`)

    expect(response.status).toBe(200)
    expect(response.body.rows).toHaveLength(1)
    expect(response.body.rows[0]).toMatchObject({
      vehicleId: 'vehicle-id',
      vendorId: 'vendor-id',
      driverId: 'driver-id',
      eligible: true,
      reason: null,
    })
    expect(response.body.rows[0].distanceKm).toBeGreaterThan(0)
  })

  it('reschedules atomically and returns only safe booking fields', async () => {
    state.rpc.mockResolvedValue({
      data: {
        id: bookingId,
        reference: 'UT-1001',
        customer_id: 'customer-id',
        status: 'pending_vendor',
        scheduled_for: '2035-01-01T10:00:00.000Z',
        delivery_otp_hash: 'must-not-leak',
      },
      error: null,
    })

    const response = await request(app)
      .patch(`/orders/${bookingId}/reschedule`)
      .send({
        scheduledFor: '2035-01-01T10:00:00.000Z',
        reason: 'Customer requested a different time',
      })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      id: bookingId,
      reference: 'UT-1001',
      status: 'pending_vendor',
      scheduled_for: '2035-01-01T10:00:00.000Z',
    })
    expect(state.rpc).toHaveBeenCalledWith('admin_reschedule_booking', {
      p_booking_id: bookingId,
      p_actor_id: 'admin-profile-id',
      p_scheduled_for: '2035-01-01T10:00:00.000Z',
      p_reason: 'Customer requested a different time',
    })
    expect(state.notifyCustomerOfBookingStatus).toHaveBeenCalledWith(
      bookingId,
      'rescheduled',
    )
  })
})
