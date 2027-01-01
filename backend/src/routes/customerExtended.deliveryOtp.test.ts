import express from 'express'
import request from 'supertest'
import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  results: new Map<string, unknown[]>(),
  writes: [] as Array<{ table: string; value: unknown }>,
  calls: [] as Array<{ table: string; method: string; args: unknown[] }>,
  hashOtp: vi.fn(),
  sendTemplateWhatsApp: vi.fn(),
}))

function queryBuilder(table: string) {
  const result = state.results.get(table)?.shift() ?? { data: null, error: null }
  const builder: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'update', 'insert', 'order', 'limit']) {
    builder[method] = (...args: unknown[]) => {
      state.calls.push({ table, method, args })
      if (method === 'update') state.writes.push({ table, value: args[0] })
      return builder
    }
  }
  builder.single = () => Promise.resolve(result)
  builder.maybeSingle = () => Promise.resolve(result)
  builder.then = (
    resolve: (value: unknown) => unknown,
    reject?: (reason: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject)
  return builder
}

vi.mock('../supabase.js', () => ({
  supabase: { from: (table: string) => queryBuilder(table) },
}))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (
    request: { authUser?: { id: string } },
    _response: unknown,
    next: () => void,
  ) => {
    request.authUser = { id: 'customer-1' }
    next()
  },
}))
vi.mock('../services/scaling.js', () => ({ limiterStore: () => undefined }))
vi.mock('../services/otp.js', () => ({ hashOtp: state.hashOtp }))
vi.mock('../services/whatsapp.js', () => ({
  sendTemplateWhatsApp: state.sendTemplateWhatsApp,
}))
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}))
vi.mock('../services/customerNotifications.js', () => ({
  notifyCustomer: vi.fn(),
}))
vi.mock('../services/bookingNotifications.js', () => ({
  notifyCustomerOfBooking: vi.fn(),
  notifyCustomerOfBookingStatus: vi.fn(),
}))
vi.mock('../services/bookingLifecycle.js', () => ({
  canCustomerCancelBooking: vi.fn(),
  transitionBooking: vi.fn(),
}))

import customerExtendedRouter from './customerExtended.js'

const bookingId = '20000000-0000-4000-8000-000000000001'

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/customer', customerExtendedRouter)
  return app
}

function setResults(table: string, ...results: unknown[]) {
  state.results.set(table, [
    ...(state.results.get(table) ?? []),
    ...results,
  ])
}

beforeEach(() => {
  state.results.clear()
  state.writes.length = 0
  state.calls.length = 0
  vi.clearAllMocks()
  state.hashOtp.mockImplementation((otp: string) => `hash:${otp}`)
  state.sendTemplateWhatsApp.mockResolvedValue({ queued: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('customer delivery OTP issuance for assigned drivers', () => {
  it('issues a four-digit OTP when the assigned driver has a linked account', async () => {
    const randomInt = vi.spyOn(crypto, 'randomInt')
    setResults('bookings', {
      data: {
        id: bookingId,
        reference: 'UT-1',
        status: 'arrived',
        driver_id: 'driver-1',
      },
      error: null,
    })

    setResults('drivers', {
      data: { auth_user_id: 'driver-user-1' },
      error: null,
    })
    setResults('profiles', {
      data: { phone_e164: '+919000000000' },
      error: null,
    })
    setResults('bookings', { data: null, error: null })
    setResults('bookings', { data: { id: bookingId }, error: null })

    const response = await request(buildApp())
      .post(`/api/customer/orders/${bookingId}/delivery-otp`)

    expect(response.status).toBe(201)
    expect(response.body.otp).toMatch(/^\d{4}$/)
    expect(randomInt).toHaveBeenCalledWith(1000, 10000)
    expect(state.hashOtp).toHaveBeenCalledWith(response.body.otp)
  })

  it('keeps six-digit OTPs when no linked driver account is assigned', async () => {
    const randomInt = vi.spyOn(crypto, 'randomInt')
    setResults('bookings', {
      data: {
        id: bookingId,
        reference: 'UT-1',
        status: 'arrived',
        driver_id: null,
      },
      error: null,
    })
    setResults('profiles', {
      data: { phone_e164: '+919000000000' },
      error: null,
    })
    setResults('bookings', { data: null, error: null })
    setResults('bookings', { data: { id: bookingId }, error: null })

    const response = await request(buildApp())
      .post(`/api/customer/orders/${bookingId}/delivery-otp`)

    expect(response.status).toBe(201)
    expect(response.body.otp).toMatch(/^\d{6}$/)
    expect(randomInt).toHaveBeenCalledWith(100000, 1000000)
  })
})

describe('authenticated customer tracking', () => {
  it('returns status only before a driver is assigned', async () => {
    setResults('bookings', {
      data: {
        id: bookingId,
        status: 'pending_vendor',
        customer_id: 'customer-1',
        driver_id: null,
        vehicle_id: null,
      },
      error: null,
    })

    const response = await request(buildApp()).get(`/api/customer/orders/${bookingId}/tracking`)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ orderId: bookingId, status: 'pending_vendor', driverAssigned: false, trackingAvailable: false })
    expect(state.calls).toContainEqual({ table: 'bookings', method: 'eq', args: ['customer_id', 'customer-1'] })
  })

  it('returns driver details only after assignment and live coordinates only after trip start', async () => {
    setResults('bookings', {
      data: {
        id: bookingId,
        status: 'en_route',
        customer_id: 'customer-1',
        driver_id: 'driver-1',
        vehicle_id: 'vehicle-1',
        latitude: 13.08,
        longitude: 80.27,
        scheduled_for: '2026-10-08T10:00:00.000Z',
      },
      error: null,
    })
    setResults('vendor_location_updates', {
      data: { latitude: 13.09, longitude: 80.28, accuracy_metres: 15, recorded_at: '2026-10-08T09:30:00.000Z' },
      error: null,
    })
    setResults('vehicles', { data: { registration_number: 'TN-01-AB-1234' }, error: null })
    setResults('drivers', { data: { name: 'Ravi', mobile_e164: '+919000000000', latitude: 13.09, longitude: 80.28 }, error: null })

    const response = await request(buildApp()).get(`/api/customer/orders/${bookingId}/tracking`)

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      status: 'en_route',
      driverAssigned: true,
      vehicle: 'TN-01-AB-1234',
      driver: 'Ravi',
      driverPhone: '+919000000000',
      latitude: 13.09,
      customerLatitude: 13.08,
    })
  })

  it.each(['delivered', 'cancelled'] as const)('returns status only after %s', async (status) => {
    setResults('bookings', {
      data: {
        id: bookingId,
        status,
        customer_id: 'customer-1',
        driver_id: 'driver-1',
        vehicle_id: 'vehicle-1',
        latitude: 13.08,
        longitude: 80.27,
      },
      error: null,
    })

    const response = await request(buildApp()).get(`/api/customer/orders/${bookingId}/tracking`)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ orderId: bookingId, status, driverAssigned: false, trackingAvailable: false })
    expect(state.calls.some(({ table }) => ['drivers', 'vehicles', 'vendor_location_updates'].includes(table))).toBe(false)
  })

  it('does not disclose another customer booking', async () => {
    setResults('bookings', { data: null, error: null })

    const response = await request(buildApp()).get(`/api/customer/orders/${bookingId}/tracking`)

    expect(response.status).toBe(404)
    expect(state.calls).toContainEqual({ table: 'bookings', method: 'eq', args: ['customer_id', 'customer-1'] })
  })
})
