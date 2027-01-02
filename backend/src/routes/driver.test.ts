import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  results: new Map<string, unknown[]>(),
  queryTables: [] as string[],
  acceptDriverOffer: vi.fn(),
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  transitionBooking: vi.fn(),
  otpMatches: vi.fn(),
  invalidateAuthProfile: vi.fn(),
  notifyCustomerOfBookingStatus: vi.fn(),
  notifyCustomer: vi.fn(),
  emitRealtime: vi.fn(),
  emitBookingLifecycleEvent: vi.fn(),
  emitRealtimeToBooking: vi.fn(),
  emitRealtimeToDriver: vi.fn(),
  emitRealtimeToAdmins: vi.fn(),
  emitRealtimeToVendor: vi.fn(),
  sendPushNotification: vi.fn(),
  createInvoiceIfEligible: vi.fn(),
  dispatchDriverOffers: vi.fn(),
  createAdminNotifications: vi.fn(),
}))

function nextResult(table: string) {
  const queue = state.results.get(table)
  return queue?.length ? queue.shift() : { data: null, error: null }
}

function queryBuilder(table: string) {
  const result = nextResult(table)
  const builder: Record<string, unknown> = {}
  for (const method of [
    'select',
    'eq',
    'in',
    'is',
    'not',
    'gt',
    'gte',
    'ilike',
    'update',
    'insert',
    'upsert',
    'order',
    'limit',
    'range',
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

vi.mock('../supabase.js', () => ({
  supabase: {
    from: (table: string) => {
      state.queryTables.push(table)
      return queryBuilder(table)
    },
    rpc: state.acceptDriverOffer,
  },
  authSupabase: {
    auth: {
      admin: {
        createUser: state.createUser,
        deleteUser: state.deleteUser,
      },
    },
  },
}))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (
    request: { headers: Record<string, unknown>; authUser?: unknown; profile?: unknown },
    _response: unknown,
    next: () => void,
  ) => {
    request.authUser = { id: 'profile-driver-1' }
    request.profile = {
      id: 'profile-driver-1',
      role: String(request.headers['x-test-role'] ?? 'driver'),
    }
    next()
  },
  requireRole: (role: string) => (
    request: { profile?: { role?: string } },
    response: { status: (code: number) => { json: (body: unknown) => void } },
    next: () => void,
  ) => request.profile?.role === role
    ? next()
    : response.status(403).json({ error: 'Insufficient permissions' }),
}))
vi.mock('../services/authCache.js', () => ({
  invalidateAuthProfile: state.invalidateAuthProfile,
}))
vi.mock('../services/bookingLifecycle.js', () => ({
  transitionBooking: state.transitionBooking,
}))
vi.mock('../services/bookingNotifications.js', () => ({
  notifyCustomerOfBookingStatus: state.notifyCustomerOfBookingStatus,
}))
vi.mock('../services/customerNotifications.js', () => ({
  notifyCustomer: state.notifyCustomer,
}))
vi.mock('../services/invoices.js', () => ({
  createInvoiceIfEligible: state.createInvoiceIfEligible,
}))
vi.mock('../services/otp.js', () => ({
  otpMatches: state.otpMatches,
}))
vi.mock('../services/realtime.js', () => ({
  emitBookingLifecycleEvent: state.emitBookingLifecycleEvent,
  emitRealtime: state.emitRealtime,
  emitRealtimeToBooking: state.emitRealtimeToBooking,
  emitRealtimeToDriver: state.emitRealtimeToDriver,
  emitRealtimeToAdmins: state.emitRealtimeToAdmins,
  emitRealtimeToVendor: state.emitRealtimeToVendor,
}))
vi.mock('../services/pushNotifications.js', () => ({
  sendPushNotification: state.sendPushNotification,
}))
vi.mock('../services/driverDispatch.js', () => ({
  dispatchDriverOffers: state.dispatchDriverOffers,
}))
vi.mock('../services/adminMobileNotifications.js', () => ({
  createAdminNotifications: state.createAdminNotifications,
}))
vi.mock('../lib/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

import driverRouter from './driver.js'

const driver = {
  id: 'driver-1',
  auth_user_id: 'profile-driver-1',
  vendor_id: 'vendor-1',
  name: 'Test Driver',
  mobile_e164: '9000000000',
  latitude: null,
  longitude: null,
  is_active: true,
  is_online: true,
  verification: 'approved',
}
const offerId = '10000000-0000-4000-8000-000000000001'
const bookingId = '20000000-0000-4000-8000-000000000001'

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/driver', driverRouter)
  return app
}

function setResults(table: string, ...results: unknown[]) {
  state.results.set(table, [...(state.results.get(table) ?? []), ...results])
}

beforeEach(() => {
  state.results.clear()
  state.queryTables.length = 0
  vi.clearAllMocks()
  state.acceptDriverOffer.mockResolvedValue({
    data: {
      accepted: true,
      idempotent: false,
      bookingId,
      reference: 'UT-1',
      customerId: 'customer-1',
    },
    error: null,
  })
  state.createUser.mockResolvedValue({
    data: { user: { id: 'profile-driver-1' } },
    error: null,
  })
  state.deleteUser.mockResolvedValue({ error: null })
  state.transitionBooking.mockResolvedValue({
    data: { id: bookingId, status: 'delivered' },
    error: null,
  })
  state.otpMatches.mockReturnValue(true)
  state.createAdminNotifications.mockResolvedValue(1)
})

describe('driver authentication and delivery APIs', () => {
  it('does not expose driver APIs to another account role', async () => {
    const response = await request(buildApp())
      .get('/api/driver/dashboard')
      .set('x-test-role', 'vendor')

    expect(response.status).toBe(403)
  })

  it('lists only the signed-in driver notification collection', async () => {
    setResults('notifications', {
      data: [{
        id: 'notification-1',
        recipient_id: 'profile-driver-1',
        event_type: 'driver_order_offer',
        title: 'New delivery request',
        payload: { bookingId },
        read_at: null,
        created_at: '2027-01-01T00:00:00.000Z',
      }],
      error: null,
    })

    const response = await request(buildApp())
      .get('/api/driver/notifications?page=1&pageSize=20')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      rows: [{ id: 'notification-1', event_type: 'driver_order_offer' }],
      page: 1,
      pageSize: 20,
    })
  })

  it('marks only a notification owned by the signed-in driver as read', async () => {
    setResults('notifications', {
      data: { id: 'notification-1', read_at: '2027-01-01T00:00:00.000Z' },
      error: null,
    })

    const response = await request(buildApp())
      .patch('/api/driver/notifications/notification-1/read')

    expect(response.status).toBe(200)
    expect(response.body.id).toBe('notification-1')
  })

  it('requires a linked, approved vendor driver to register', async () => {
    setResults('guest_otp_challenges', {
      data: {
        id: offerId,
        phone_e164: '+919000000000',
        verified_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        user_id: null,
      },
      error: null,
    })
    setResults('drivers', { data: null, error: null })

    const response = await request(buildApp())
      .post('/api/driver/register')
      .send({
        challengeId: offerId,
        phone: '9000000000',
        email: 'driver@example.test',
        password: 'correct-horse-battery',
        name: 'Test Driver',
        licenceNumber: 'DL12345',
      })

    expect(response.status).toBe(403)
    expect(state.createUser).not.toHaveBeenCalled()
  })

  it('creates driver credentials only for an approved, matching driver record', async () => {
    setResults(
      'guest_otp_challenges',
      {
        data: {
          id: offerId,
          phone_e164: '+919000000000',
          verified_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          user_id: null,
        },
        error: null,
      },
    )
    setResults(
      'drivers',
      { data: { id: 'driver-1', auth_user_id: null }, error: null },
      { data: { id: 'driver-1' }, error: null },
    )
    setResults('profiles', { data: null, error: null })

    const response = await request(buildApp())
      .post('/api/driver/register')
      .send({
        challengeId: offerId,
        phone: '9000000000',
        email: 'driver@example.test',
        password: 'correct-horse-battery',
        name: 'Test Driver',
        licenceNumber: 'DL12345',
      })

    expect(response.status).toBe(201)
    expect(response.body).toEqual({ registered: true })
    expect(state.createUser).toHaveBeenCalledWith(expect.objectContaining({
      app_metadata: { role: 'driver' },
    }))
    expect(state.invalidateAuthProfile).toHaveBeenCalledWith('profile-driver-1')
  })

  it('claims an offer through the atomic database transition', async () => {
    setResults('drivers', { data: driver, error: null })
    setResults('driver_order_offers', { data: [], error: null })

    const response = await request(buildApp())
      .post(`/api/driver/orders/${bookingId}/accept`)
      .send({ offerId })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      accepted: true,
      idempotent: false,
      bookingId,
    })
    expect(state.acceptDriverOffer).toHaveBeenCalledWith(
      'accept_driver_order_offer',
      {
        p_offer_id: offerId,
        p_driver_id: 'driver-1',
        p_actor_id: 'profile-driver-1',
      },
    )
  })

  it('does not update driver location for an invalid booking', async () => {
    setResults('drivers', { data: driver, error: null })
    setResults('bookings', { data: null, error: null })

    const response = await request(buildApp())
      .post('/api/driver/location')
      .send({
        bookingId,
        latitude: 12.9,
        longitude: 77.5,
      })

    expect(response.status).toBe(404)
    expect(state.queryTables).toEqual(['drivers', 'bookings'])
  })

  it('notifies the customer once the delivery partner is within 500 meters', async () => {
    setResults('drivers', { data: driver, error: null }, { data: null, error: null })
    setResults(
      'bookings',
      {
        data: {
          id: bookingId,
          status: 'en_route',
          customer_id: 'customer-1',
          vendor_id: driver.vendor_id,
          reference: 'UT-1',
          latitude: 12.9716,
          longitude: 77.5946,
        },
        error: null,
      },
      { data: { id: bookingId }, error: null },
    )
    setResults('vendor_location_updates', { data: null, error: null })

    const response = await request(buildApp())
      .post('/api/driver/location')
      .send({ bookingId, latitude: 12.9760966, longitude: 77.5946 })

    expect(response.status).toBe(201)
    expect(state.notifyCustomer).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'customer-1',
      eventType: 'booking_driver_nearby',
      bookingId,
      payload: expect.objectContaining({ reference: 'UT-1' }),
    }))
  })

  it('does not notify when the delivery partner is outside 500 meters', async () => {
    setResults('drivers', { data: driver, error: null }, { data: null, error: null })
    setResults('bookings', {
      data: {
        id: bookingId,
        status: 'en_route',
        customer_id: 'customer-1',
        vendor_id: driver.vendor_id,
        reference: 'UT-1',
        latitude: 12.9716,
        longitude: 77.5946,
      },
      error: null,
    })
    setResults('vendor_location_updates', { data: null, error: null })

    const response = await request(buildApp())
      .post('/api/driver/location')
      .send({ bookingId, latitude: 12.9761, longitude: 77.5946 })

    expect(response.status).toBe(201)
    expect(state.notifyCustomer).not.toHaveBeenCalled()
    expect(state.queryTables.filter((table) => table === 'bookings')).toHaveLength(1)
  })

  it('does not notify when the booking has no customer coordinates', async () => {
    setResults('drivers', { data: driver, error: null }, { data: null, error: null })
    setResults('bookings', {
      data: {
        id: bookingId,
        status: 'en_route',
        customer_id: 'customer-1',
        vendor_id: driver.vendor_id,
        reference: 'UT-1',
        latitude: null,
        longitude: null,
      },
      error: null,
    })
    setResults('vendor_location_updates', { data: null, error: null })

    const response = await request(buildApp())
      .post('/api/driver/location')
      .send({ bookingId, latitude: 12.9716, longitude: 77.5946 })

    expect(response.status).toBe(201)
    expect(state.notifyCustomer).not.toHaveBeenCalled()
  })

  it('does not send a duplicate nearby notification when the booking is already claimed', async () => {
    setResults('drivers', { data: driver, error: null }, { data: null, error: null })
    setResults(
      'bookings',
      {
        data: {
          id: bookingId,
          status: 'en_route',
          customer_id: 'customer-1',
          vendor_id: driver.vendor_id,
          reference: 'UT-1',
          latitude: 12.9716,
          longitude: 77.5946,
        },
        error: null,
      },
      { data: null, error: null },
    )
    setResults('vendor_location_updates', { data: null, error: null })

    const response = await request(buildApp())
      .post('/api/driver/location')
      .send({ bookingId, latitude: 12.9716, longitude: 77.5946 })

    expect(response.status).toBe(201)
    expect(state.notifyCustomer).not.toHaveBeenCalled()
  })

  it('broadcasts the current driver location to the admin fleet room', async () => {
    setResults('drivers', { data: driver, error: null }, { data: null, error: null })

    const response = await request(buildApp())
      .post('/api/driver/location')
      .send({ latitude: 12.9716, longitude: 77.5946 })

    expect(response.status).toBe(201)
    expect(state.emitRealtimeToAdmins).toHaveBeenCalledWith(
      'driver.location.updated',
      expect.objectContaining({
        driverId: driver.id,
        latitude: 12.9716,
        longitude: 77.5946,
      }),
    )
  })

  it('records access issues only against an active assigned delivery', async () => {
    setResults('drivers', { data: driver, error: null })
    setResults('bookings', {
      data: { id: bookingId, reference: 'UT-1', status: 'arrived' },
      error: null,
    })
    setResults('driver_order_issues', {
      data: {
        id: 'issue-1',
        category: 'gate_access',
        details: 'Gate is locked.',
        status: 'open',
        created_at: new Date().toISOString(),
      },
      error: null,
    })

    const response = await request(buildApp())
      .post(`/api/driver/orders/${bookingId}/issues`)
      .send({ category: 'gate_access', details: 'Gate is locked.' })

    expect(response.status).toBe(201)
    expect(response.body.issue).toMatchObject({
      id: 'issue-1',
      category: 'gate_access',
      status: 'open',
    })
    expect(state.emitRealtimeToVendor).toHaveBeenCalledWith(
      driver.vendor_id,
      'driver.access_issue.created',
      expect.objectContaining({ bookingId, issueId: 'issue-1' }),
    )
    expect(state.emitRealtimeToAdmins).toHaveBeenCalledWith(
      'driver.access_issue.created',
      expect.objectContaining({ bookingId, issueId: 'issue-1' }),
    )
  })

  it('does not verify an OTP before the order reaches arrived', async () => {
    setResults('drivers', { data: driver, error: null })
    setResults('bookings', {
      data: {
        id: bookingId,
        status: 'en_route',
        customer_id: 'customer-1',
        reference: 'UT-1',
        delivery_otp_hash: 'stored-hash',
        delivery_otp_expires_at: new Date(Date.now() + 60_000).toISOString(),
        delivery_otp_attempts: 0,
      },
      error: null,
    })

    const response = await request(buildApp())
      .post(`/api/driver/orders/${bookingId}/delivery/verify`)
      .send({ otp: '1234' })

    expect(response.status).toBe(409)
    expect(state.otpMatches).not.toHaveBeenCalled()
    expect(state.transitionBooking).not.toHaveBeenCalled()
  })

  it('rejects six-digit codes on the four-digit driver verification flow', async () => {
    const response = await request(buildApp())
      .post(`/api/driver/orders/${bookingId}/delivery/verify`)
      .send({ otp: '123456' })

    expect(response.status).toBe(400)
    expect(state.queryTables).toEqual([])
  })

  it('verifies a four-digit OTP after arrival without returning the code', async () => {
    setResults('drivers', { data: driver, error: null })
    setResults('bookings', {
      data: {
        id: bookingId,
        status: 'arrived',
        customer_id: 'customer-1',
        reference: 'UT-1',
        delivery_otp_hash: 'stored-hash',
        delivery_otp_expires_at: new Date(Date.now() + 60_000).toISOString(),
        delivery_otp_attempts: 0,
      },
      error: null,
    })
    setResults('bookings', { data: { id: bookingId }, error: null })
    setResults('bookings', { data: null, error: null })

    const response = await request(buildApp())
      .post(`/api/driver/orders/${bookingId}/delivery/verify`)
      .send({ otp: '0123' })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ bookingId, status: 'delivered' })
    expect(JSON.stringify(response.body)).not.toContain('0123')
    expect(state.otpMatches).toHaveBeenCalledWith('stored-hash', '0123')
    expect(state.transitionBooking).toHaveBeenCalledWith(expect.objectContaining({
      bookingId,
      status: 'delivered',
      expectedStatus: 'arrived',
    }))
  })
})
