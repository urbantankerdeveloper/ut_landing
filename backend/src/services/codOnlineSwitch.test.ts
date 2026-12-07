import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { config } from '../config.js'

const state = vi.hoisted(() => ({
  results: new Map<string, unknown[]>(),
  calls: [] as Array<{ table: string; method: string; args: unknown[] }>,
}))

function nextResult(table: string) {
  const queue = state.results.get(table)
  return queue && queue.length > 0 ? queue.shift() : { data: null, error: null }
}

function queryBuilder(table: string) {
  const result = nextResult(table)
  const builder: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'in', 'or', 'is', 'update', 'insert', 'order', 'range', 'limit']) {
    builder[method] = (...args: unknown[]) => {
      state.calls.push({ table, method, args })
      return builder
    }
  }
  builder.maybeSingle = () => Promise.resolve(result)
  builder.single = () => Promise.resolve(result)
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve(result).then(resolve, reject)
  return builder
}

vi.mock('../supabase.js', () => ({
  supabase: { from: (table: string) => queryBuilder(table) },
  authSupabase: {},
}))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (request: { authUser?: unknown }, _response: unknown, next: () => void) => {
    request.authUser = { id: 'cust-1' }
    next()
  },
  requireRole: () => (_request: unknown, _response: unknown, next: () => void) => next(),
}))
vi.mock('express-rate-limit', () => ({
  default: () => (_request: unknown, _response: unknown, next: () => void) => next(),
}))
vi.mock('../services/scaling.js', () => ({ limiterStore: () => undefined }))
vi.mock('../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../services/whatsapp.js', () => ({ sendTemplateWhatsApp: vi.fn(async () => undefined) }))
vi.mock('../services/pushNotifications.js', () => ({ sendPushNotification: vi.fn(async () => undefined) }))
vi.mock('../services/realtime.js', () => ({ emitRealtimeToVendor: vi.fn() }))
vi.mock('../services/customerNotifications.js', () => ({ notifyCustomer: vi.fn() }))

import { logger } from '../lib/logger.js'
import { sendPushNotification } from './pushNotifications.js'
import { emitRealtimeToVendor } from './realtime.js'
import { sendTemplateWhatsApp } from './whatsapp.js'
import { notifyPaidOnlineAfterCodSwitch, notifyRevertedToCash } from './codOnlineSwitch.js'
import customerRouter from '../routes/customerExtended.js'

const BOOKING_ID = '11111111-1111-4111-8111-111111111111'

function setResults(table: string, ...results: unknown[]) {
  state.results.set(table, [...(state.results.get(table) ?? []), ...results])
}

function updatePayloads(table: string) {
  return state.calls.filter((call) => call.table === table && call.method === 'update').map((call) => call.args[0] as Record<string, unknown>)
}

const switchedBooking = {
  id: BOOKING_ID,
  reference: 'REF-1',
  vendor_id: 'vendor-1',
  driver_id: 'driver-1',
  payment_method: 'gateway',
  payment_switched_to_online_at: '2024-01-01T00:00:00.000Z',
}

beforeEach(() => {
  state.results.clear()
  state.calls.length = 0
  config.featureFlags.online_payment_enabled = true
  config.featureFlags.wallet_enabled = false
  vi.mocked(sendTemplateWhatsApp).mockClear()
  vi.mocked(sendPushNotification).mockClear()
  vi.mocked(emitRealtimeToVendor).mockClear()
  vi.mocked(logger.error).mockClear()
})

describe('notifyPaidOnlineAfterCodSwitch', () => {
  it('tells the vendor and driver once the booking is paid after a COD switch', async () => {
    setResults('bookings', { data: switchedBooking, error: null }, { data: { id: BOOKING_ID }, error: null })
    setResults('vendors', { data: { owner_profile_id: 'owner-1', phone_e164: '+919000000001' }, error: null })
    setResults('drivers', { data: { mobile_e164: '+919000000002' }, error: null })
    setResults('notifications', { data: null, error: null })

    await notifyPaidOnlineAfterCodSwitch(BOOKING_ID)

    expect(vi.mocked(sendTemplateWhatsApp).mock.calls.map((call) => call[1])).toEqual(['+919000000001', '+919000000002'])
    expect(vi.mocked(sendTemplateWhatsApp).mock.calls[0]).toEqual(['cod_switched_to_online', '+919000000001', { reference: 'REF-1' }])
    expect(vi.mocked(sendPushNotification).mock.calls[0]?.[0]).toMatchObject({ recipientId: 'owner-1' })
    expect(vi.mocked(emitRealtimeToVendor)).toHaveBeenCalledWith('vendor-1', 'booking.updated', { bookingId: BOOKING_ID })
  })

  it('does nothing when the booking was never switched to online', async () => {
    setResults('bookings', { data: { ...switchedBooking, payment_method: 'cod', payment_switched_to_online_at: null }, error: null })

    await notifyPaidOnlineAfterCodSwitch(BOOKING_ID)

    expect(vi.mocked(sendTemplateWhatsApp)).not.toHaveBeenCalled()
    expect(updatePayloads('bookings')).toHaveLength(0)
  })

  it('does not notify twice when another path already claimed the notification', async () => {
    setResults('bookings', { data: switchedBooking, error: null }, { data: null, error: null })

    await notifyPaidOnlineAfterCodSwitch(BOOKING_ID)

    expect(vi.mocked(sendTemplateWhatsApp)).not.toHaveBeenCalled()
  })

  it('never throws when the booking lookup fails', async () => {
    setResults('bookings', { data: null, error: { message: 'db down' } })

    await expect(notifyPaidOnlineAfterCodSwitch(BOOKING_ID)).resolves.toBeUndefined()
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith('cod_online.notification_failed', expect.objectContaining({ bookingId: BOOKING_ID }))
  })

  it('keeps notifying the driver when one SMS delivery fails', async () => {
    setResults('bookings', { data: switchedBooking, error: null }, { data: { id: BOOKING_ID }, error: null })
    setResults('vendors', { data: { owner_profile_id: 'owner-1', phone_e164: '+919000000001' }, error: null })
    setResults('drivers', { data: { mobile_e164: '+919000000002' }, error: null })
    setResults('notifications', { data: null, error: null })
    vi.mocked(sendTemplateWhatsApp).mockRejectedValueOnce(new Error('Combirds WhatsApp unavailable'))

    await expect(notifyPaidOnlineAfterCodSwitch(BOOKING_ID)).resolves.toBeUndefined()
    expect(vi.mocked(sendTemplateWhatsApp)).toHaveBeenCalledTimes(2)
  })
})

describe('notifyRevertedToCash', () => {
  it('tells the vendor and driver to collect cash with the revert template', async () => {
    setResults('bookings', { data: { ...switchedBooking, payment_method: 'cod', payment_switched_to_online_at: null }, error: null })
    setResults('vendors', { data: { owner_profile_id: 'owner-1', phone_e164: '+919000000001' }, error: null })
    setResults('drivers', { data: { mobile_e164: '+919000000002' }, error: null })
    setResults('notifications', { data: null, error: null })

    await notifyRevertedToCash(BOOKING_ID)

    expect(vi.mocked(sendTemplateWhatsApp).mock.calls.map((call) => call[0])).toEqual(['cod_reverted_to_cash', 'cod_reverted_to_cash'])
    expect(vi.mocked(sendPushNotification).mock.calls[0]?.[0]).toMatchObject({ recipientId: 'owner-1', title: 'Booking is cash on delivery' })
  })

  it('never throws when the booking lookup fails', async () => {
    setResults('bookings', { data: null, error: { message: 'db down' } })

    await expect(notifyRevertedToCash(BOOKING_ID)).resolves.toBeUndefined()
    expect(vi.mocked(sendTemplateWhatsApp)).not.toHaveBeenCalled()
  })
})

describe('POST /orders/:orderId/payment-method/online', () => {
  function app() {
    const instance = express()
    instance.use(express.json())
    instance.use('/api/customer', customerRouter)
    return instance
  }

  const switchRoute = `/api/customer/orders/${BOOKING_ID}/payment-method/online`

  it('returns 404 when the booking is not owned by the customer', async () => {
    setResults('bookings', { data: null, error: null })

    const response = await request(app()).post(switchRoute)

    expect(response.status).toBe(404)
  })

  it('is idempotent when the booking is already online', async () => {
    setResults('bookings', { data: { id: BOOKING_ID, status: 'accepted', payment_method: 'gateway' }, error: null })

    const response = await request(app()).post(switchRoute)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: BOOKING_ID, paymentMethod: 'gateway' })
    expect(updatePayloads('bookings')).toHaveLength(0)
  })

  it('returns 503 when the kill switch disables online switching', async () => {
    vi.stubEnv('COD_ONLINE_SWITCH_ENABLED', 'false')
    try {
      const response = await request(app()).post(switchRoute)

      expect(response.status).toBe(503)
      expect(state.calls.some((call) => call.table === 'bookings')).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('returns 503 when online payments are disabled by the feature flag', async () => {
    config.featureFlags.online_payment_enabled = false
    setResults('bookings', {
      data: { id: BOOKING_ID, status: 'accepted', payment_method: 'cod' },
      error: null,
    })

    const response = await request(app()).post(switchRoute)

    expect(response.status).toBe(503)
    expect(updatePayloads('bookings')).toHaveLength(0)
  })

  it('rejects a switch after delivery is complete', async () => {
    setResults('bookings', { data: { id: BOOKING_ID, status: 'delivered', payment_method: 'cod' }, error: null })

    const response = await request(app()).post(switchRoute)

    expect(response.status).toBe(409)
    expect(updatePayloads('bookings')).toHaveLength(0)
  })

  it.each(['en_route', 'arrived'])('allows online payment while status is %s', async (status) => {
    setResults('bookings', {
      data: { id: BOOKING_ID, status, payment_method: 'cod' },
      error: null,
    }, { data: { id: BOOKING_ID }, error: null })
    setResults('payments', { data: { status: 'pending' }, error: null }, { data: { status: 'pending' }, error: null })

    const response = await request(app()).post(switchRoute)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: BOOKING_ID, paymentMethod: 'gateway' })
    expect(updatePayloads('bookings')[0]).toMatchObject({ payment_method: 'gateway' })
  })

  it('rejects a switch when the booking is already paid', async () => {
    setResults('bookings', { data: { id: BOOKING_ID, status: 'accepted', payment_method: 'cod' }, error: null })
    setResults('payments', { data: { status: 'paid' }, error: null })

    const response = await request(app()).post(switchRoute)

    expect(response.status).toBe(409)
    expect(updatePayloads('bookings')).toHaveLength(0)
  })

  it('switches a COD booking to online before the driver is en route', async () => {
    setResults('bookings', { data: { id: BOOKING_ID, status: 'accepted', payment_method: 'cod' }, error: null }, { data: { id: BOOKING_ID }, error: null })
    setResults('payments', { data: { status: 'pending' }, error: null }, { data: { status: 'pending' }, error: null })

    const response = await request(app()).post(switchRoute)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: BOOKING_ID, paymentMethod: 'gateway' })
    expect(updatePayloads('bookings')[0]).toMatchObject({ payment_method: 'gateway' })
  })

  it('reverts to COD when a capture lands during the switch', async () => {
    setResults('bookings', { data: { id: BOOKING_ID, status: 'accepted', payment_method: 'cod' }, error: null }, { data: { id: BOOKING_ID }, error: null })
    setResults('payments', { data: { status: 'pending' }, error: null }, { data: { status: 'paid' }, error: null })

    const response = await request(app()).post(switchRoute)

    expect(response.status).toBe(409)
    expect(updatePayloads('bookings')[1]).toMatchObject({ payment_method: 'cod', payment_switched_to_online_at: null })
  })
})

describe('wallet feature flag', () => {
  function app() {
    const instance = express()
    instance.use(express.json())
    instance.use('/api/customer', customerRouter)
    return instance
  }

  it('blocks wallet reads and top-ups before database access when disabled', async () => {
    config.featureFlags.wallet_enabled = false

    const wallet = await request(app()).get('/api/customer/wallet')
    const topUp = await request(app())
      .post('/api/customer/wallet/top-up/order')
      .send({ amount: 100 })

    expect(wallet.status).toBe(403)
    expect(wallet.body).toEqual({ error: 'Wallet is currently disabled.' })
    expect(topUp.status).toBe(403)
    expect(topUp.body).toEqual({ error: 'Wallet is currently disabled.' })
    expect(state.calls).toHaveLength(0)
  })
})
