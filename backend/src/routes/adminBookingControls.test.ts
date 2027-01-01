import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  results: new Map<string, unknown[]>(),
  selects: [] as Array<{ table: string; columns: string }>,
  mutations: [] as Array<{ table: string; operation: string; value: unknown }>,
  rpc: vi.fn(),
  createSignedUrl: vi.fn(),
  listStorage: vi.fn<(path: string, options: { search?: string }) => Promise<unknown>>(),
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
  builder.delete = () => {
    state.mutations.push({ table, operation: 'delete', value: null })
    return builder
  }
  builder.select = (columns: string) => {
    state.selects.push({ table, columns })
    return builder
  }
  builder.insert = (value: unknown) => {
    state.mutations.push({ table, operation: 'insert', value })
    return builder
  }
  builder.update = (value: unknown) => {
    state.mutations.push({ table, operation: 'update', value })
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
    storage: {
      from: () => ({
        createSignedUrl: (...args: unknown[]) => state.createSignedUrl(...args),
        list: (...args: [string, { search?: string }]) => state.listStorage(...args),
      }),
    },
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
  state.mutations = []
  state.rpc.mockReset()
  state.createSignedUrl.mockReset()
  state.createSignedUrl.mockResolvedValue({
    data: { signedUrl: 'https://storage.example/short-lived' },
    error: null,
  })
  state.listStorage.mockReset()
  state.listStorage.mockImplementation((_path, options) => Promise.resolve({
    data: [{ name: options.search, metadata: { size: 1024 } }],
    error: null,
  }))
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

  describe('admin fleet asset vendor assignment', () => {
    it('returns driver details without exposing the full mobile number', async () => {
      const driverId = '88888888-8888-4888-8888-888888888888'
      state.results.set('drivers', [{
        data: {
          id: driverId,
          name: 'Jordan Driver',
          mobile_e164: '9876543210',
          licence_number: 'DL123456',
          verification: 'pending',
        },
        error: null,
      }])

      const response = await request(app).get(`/drivers/${driverId}`)

      expect(response.status).toBe(200)
      expect(response.body.name).toBe('Jordan Driver')
      expect(response.body.mobile_masked).toContain('••')
      expect(JSON.stringify(response.body)).not.toContain('9876543210')
    })

    it('returns a signed driver profile photo when one has been uploaded', async () => {
      const driverId = '88888888-8888-4888-8888-888888888888'
      const objectKey = 'admin-profile-id/admin-partners/upload/profile_photo.jpg'
      state.results.set('drivers', [{
        data: {
          id: driverId,
          name: 'Jordan Driver',
          mobile_e164: '9876543210',
          auth_user_id: null,
          verification: 'pending',
        },
        error: null,
      }])
      state.results.set('documents', [{
        data: [{ owner_id: driverId, object_key: objectKey }],
        error: null,
      }])

      const response = await request(app).get(`/drivers/${driverId}`)

      expect(response.status).toBe(200)
      expect(response.body.profile_photo_url).toBe(
        'https://storage.example/short-lived',
      )
      expect(JSON.stringify(response.body)).not.toContain(objectKey)
    })

    it('serves driver documents through short-lived signed URLs without exposing object keys', async () => {
      const driverId = '88888888-8888-4888-8888-888888888888'
      const objectKey = 'admin-profile-id/admin-partners/upload/aadhaar_card.pdf'
      state.results.set('drivers', [{ data: { id: driverId }, error: null }])
      state.results.set('documents', [{
        data: [{
          id: 'document-id',
          document_type: 'aadhaar_card',
          verification: 'pending',
          expires_on: null,
          object_key: objectKey,
          created_at: '2026-12-29T00:00:00.000Z',
        }],
        error: null,
      }])

      const response = await request(app).get(`/drivers/${driverId}/documents`)

      expect(response.status).toBe(200)
      expect(response.body).toEqual([
        expect.objectContaining({
          id: 'document-id',
          documentType: 'aadhaar_card',
          downloadUrl: 'https://storage.example/short-lived',
          expiresInSeconds: 300,
        }),
      ])
      expect(JSON.stringify(response.body)).not.toContain(objectKey)
      expect(state.createSignedUrl).toHaveBeenCalledWith(objectKey, 300)
    })

    it('creates drivers and vehicles without a vendor when required documents are supplied', async () => {
      const uploadBatchId = '77777777-7777-4777-8777-777777777777'
      state.results.set('drivers', [{
        data: { id: 'driver-id', vendor_id: null, verification: 'pending' },
        error: null,
      }])
      state.results.set('vehicles', [{
        data: { id: 'vehicle-id', vendor_id: null, verification: 'pending' },
        error: null,
      }])

      const driverResponse = await request(app).post('/drivers').send({
        name: 'Jordan Driver',
        mobileE164: '9876543210',
        licenceNumber: 'DL123456',
        uploadBatchId,
        documents: [
          { documentType: 'profile_photo', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/profile_photo.jpg` },
          { documentType: 'aadhaar_card', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/aadhaar_card.pdf` },
          { documentType: 'driving_licence', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/driving_licence.pdf` },
        ],
      })
      const vehicleResponse = await request(app).post('/vehicles').send({
        registrationNumber: 'KA01AB1234',
        capacityLitres: 5000,
        uploadBatchId,
        documents: [
          { documentType: 'vehicle_rc', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/vehicle_rc.pdf` },
          { documentType: 'vehicle_insurance', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/vehicle_insurance.pdf` },
        ],
      })

      expect(driverResponse.status).toBe(201)
      expect(driverResponse.body.vendor_id).toBeNull()
      expect(vehicleResponse.status).toBe(201)
      expect(vehicleResponse.body.vendor_id).toBeNull()
      expect(state.mutations.filter(({ table }) => table === 'drivers' || table === 'vehicles')).toEqual([
        {
          table: 'drivers',
          operation: 'insert',
          value: {
            vendor_id: null,
            name: 'Jordan Driver',
            mobile_e164: '9876543210',
            licence_number: 'DL123456',
            latitude: undefined,
            longitude: undefined,
            verification: 'pending',
            is_active: false,
          },
        },
        {
          table: 'vehicles',
          operation: 'insert',
          value: {
            vendor_id: null,
            registration_number: 'KA01AB1234',
            capacity_litres: 5000,
            supported_services: [],
            verification: 'pending',
          },
        },
      ])
      expect(state.mutations.filter(({ table }) => table === 'documents').map(({ value }) => value)).toEqual([
        [
          {
            owner_type: 'driver',
            owner_id: 'driver-id',
            document_type: 'profile_photo',
            object_key: `admin-profile-id/admin-partners/${uploadBatchId}/profile_photo.jpg`,
            verification: 'pending',
          },
          {
            owner_type: 'driver',
            owner_id: 'driver-id',
            document_type: 'aadhaar_card',
            object_key: `admin-profile-id/admin-partners/${uploadBatchId}/aadhaar_card.pdf`,
            verification: 'pending',
          },
          {
            owner_type: 'driver',
            owner_id: 'driver-id',
            document_type: 'driving_licence',
            object_key: `admin-profile-id/admin-partners/${uploadBatchId}/driving_licence.pdf`,
            verification: 'pending',
          },
        ],
        [
          {
            owner_type: 'vehicle',
            owner_id: 'vehicle-id',
            document_type: 'vehicle_rc',
            object_key: `admin-profile-id/admin-partners/${uploadBatchId}/vehicle_rc.pdf`,
            verification: 'pending',
          },
          {
            owner_type: 'vehicle',
            owner_id: 'vehicle-id',
            document_type: 'vehicle_insurance',
            object_key: `admin-profile-id/admin-partners/${uploadBatchId}/vehicle_insurance.pdf`,
            verification: 'pending',
          },
        ],
      ])
    })

    it('rejects asset creation if required documents are missing or do not belong to the upload batch', async () => {
      const missing = await request(app).post('/drivers').send({
        name: 'Jordan Driver',
        mobileE164: '9876543210',
        licenceNumber: 'DL123456',
      })
      const invalid = await request(app).post('/vehicles').send({
        registrationNumber: 'KA01AB1234',
        capacityLitres: 5000,
        uploadBatchId: '77777777-7777-4777-8777-777777777777',
        documents: [
          { documentType: 'vehicle_rc', objectKey: 'other-user/admin-partners/77777777-7777-4777-8777-777777777777/rc.pdf' },
          { documentType: 'vehicle_insurance', objectKey: 'admin-profile-id/admin-partners/66666666-6666-4666-8666-666666666666/insurance.pdf' },
        ],
      })

      expect(missing.status).toBe(400)
      expect(invalid.status).toBe(400)
      expect(state.mutations).toHaveLength(0)
    })

    it('does not create an asset until the uploaded document objects exist', async () => {
      const uploadBatchId = '77777777-7777-4777-8777-777777777777'
      state.listStorage.mockResolvedValue({ data: [], error: null })
      const response = await request(app).post('/vehicles').send({
        registrationNumber: 'KA01AB1234',
        capacityLitres: 5000,
        uploadBatchId,
        documents: [
          { documentType: 'vehicle_rc', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/vehicle_rc.pdf` },
          { documentType: 'vehicle_insurance', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/vehicle_insurance.pdf` },
        ],
      })

      expect(response.status).toBe(400)
      expect(response.body.error).toContain('finish uploading')
      expect(state.mutations).toHaveLength(0)
    })

    it('allows admins to replace the required asset documents', async () => {
      const driverId = '88888888-8888-4888-8888-888888888888'
      const vehicleId = '99999999-9999-4999-8999-999999999999'
      const uploadBatchId = '77777777-7777-4777-8777-777777777777'
      state.results.set('drivers', [{ data: { id: driverId }, error: null }])
      state.results.set('vehicles', [{ data: { id: vehicleId }, error: null }])

      const driverResponse = await request(app)
        .patch(`/drivers/${driverId}/documents`)
        .send({
          uploadBatchId,
          documents: [
            { documentType: 'profile_photo', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/profile_photo.jpg` },
            { documentType: 'aadhaar_card', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/aadhaar_card.pdf` },
            { documentType: 'driving_licence', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/driving_licence.pdf` },
          ],
        })
      const vehicleResponse = await request(app)
        .patch(`/vehicles/${vehicleId}/documents`)
        .send({
          uploadBatchId,
          documents: [
            { documentType: 'vehicle_rc', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/vehicle_rc.pdf` },
            { documentType: 'vehicle_insurance', objectKey: `admin-profile-id/admin-partners/${uploadBatchId}/vehicle_insurance.pdf` },
          ],
        })

      expect(driverResponse.status).toBe(201)
      expect(vehicleResponse.status).toBe(201)
      expect(state.mutations.filter(({ table }) => table === 'documents')).toHaveLength(2)
      expect(state.mutations.filter(({ table }) => table === 'documents').map(({ value }) => value)).toEqual([
        [
          expect.objectContaining({ owner_type: 'driver', owner_id: driverId, document_type: 'profile_photo', verification: 'pending' }),
          expect.objectContaining({ owner_type: 'driver', owner_id: driverId, document_type: 'aadhaar_card', verification: 'pending' }),
          expect.objectContaining({ owner_type: 'driver', owner_id: driverId, document_type: 'driving_licence', verification: 'pending' }),
        ],
        [
          expect.objectContaining({ owner_type: 'vehicle', owner_id: vehicleId, document_type: 'vehicle_rc', verification: 'pending' }),
          expect.objectContaining({ owner_type: 'vehicle', owner_id: vehicleId, document_type: 'vehicle_insurance', verification: 'pending' }),
        ],
      ])
    })

    it('links an unassigned vehicle and blocks reassignment during active bookings', async () => {
      const vehicleId = '22222222-2222-4222-8222-222222222222'
      const vendorId = '33333333-3333-4333-8333-333333333333'
      state.results.set('vehicles', [
        { data: { id: vehicleId, vendor_id: null }, error: null },
        { data: { id: vehicleId, vendor_id: vendorId }, error: null },
        { data: { id: vehicleId, vendor_id: vendorId }, error: null },
      ])
      state.results.set('bookings', [
        { data: null, error: null },
        { data: { id: 'active-booking' }, error: null },
      ])

      const linked = await request(app)
        .patch(`/vehicles/${vehicleId}`)
        .send({ vendorId })
      const blocked = await request(app)
        .patch(`/vehicles/${vehicleId}`)
        .send({ vendorId: null })

      expect(linked.status).toBe(200)
      expect(state.mutations.filter(({ table }) => table === 'vehicles')).toEqual([
        {
          table: 'vehicles',
          operation: 'update',
          value: { vendor_id: vendorId },
        },
      ])
      expect(blocked.status).toBe(409)
      expect(blocked.body.error).toContain('active booking')
      expect(state.mutations.filter(({ table }) => table === 'vehicles')).toHaveLength(1)
    })

    it('links an independent driver to a vendor', async () => {
      const driverId = '66666666-6666-4666-8666-666666666666'
      const vendorId = '33333333-3333-4333-8333-333333333333'
      state.results.set('drivers', [
        {
          data: { id: driverId, vendor_id: null, auth_user_id: null },
          error: null,
        },
        {
          data: { id: driverId, vendor_id: vendorId, auth_user_id: null },
          error: null,
        },
      ])
      state.results.set('bookings', [{ data: null, error: null }])

      const response = await request(app)
        .patch(`/drivers/${driverId}`)
        .send({ vendorId })

      expect(response.status).toBe(200)
      expect(state.mutations.filter(({ table }) => table === 'drivers')).toEqual([
        {
          table: 'drivers',
          operation: 'update',
          value: { vendor_id: vendorId },
        },
      ])
    })

    it('keeps a sign-in-linked driver attached to a vendor', async () => {
      const driverId = '44444444-4444-4444-8444-444444444444'
      state.results.set('drivers', [{
        data: {
          id: driverId,
          vendor_id: '33333333-3333-4333-8333-333333333333',
          auth_user_id: '55555555-5555-4555-8555-555555555555',
        },
        error: null,
      }])

      const response = await request(app)
        .patch(`/drivers/${driverId}`)
        .send({ vendorId: null })

      expect(response.status).toBe(409)
      expect(response.body.error).toContain('must remain assigned')
      expect(state.mutations).toHaveLength(0)
    })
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
