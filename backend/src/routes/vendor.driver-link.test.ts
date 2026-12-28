import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  respond: vi.fn<(table: string, ops: Array<{ name: string; args: unknown[] }>) => unknown>(),
  rpc: vi.fn(),
  getUserById: vi.fn(),
  confirmed: true,
  licence: 'DL-12345',
}))

function chain(table: string, ops: Array<{ name: string; args: unknown[] }> = []): unknown {
  return new Proxy({}, {
    get(_target, property) {
      if (property === 'then') {
        return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve(mocks.respond(table, ops)).then(resolve, reject)
      }
      return (...args: unknown[]) => chain(table, [...ops, { name: String(property), args }])
    },
  })
}

vi.mock('../supabase.js', () => ({
  supabase: {
    from: (table: string) => chain(table),
    rpc: (...args: unknown[]) => mocks.rpc(...args),
  },
  authSupabase: {
    auth: {
      admin: {
        getUserById: (...args: unknown[]) => mocks.getUserById(...args),
      },
    },
  },
}))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (request: object, _response: unknown, next: () => void) => {
    Object.assign(request, { authUser: { id: 'vendor-owner' }, profile: { role: 'vendor' } })
    next()
  },
  requireRole: () => (_request: unknown, _response: unknown, next: () => void) => next(),
}))

import vendorExtendedRouter from './vendorExtended.js'

function buildApp() {
  return express().use(express.json()).use('/api/vendor', vendorExtendedRouter)
}

beforeEach(() => {
  mocks.confirmed = true
  mocks.licence = 'DL-12345'
  mocks.respond.mockReset()
  mocks.respond.mockImplementation((table, ops) => {
    const last = ops[ops.length - 1]?.name
    if (table === 'vendors' && last === 'single') return { data: { id: 'vendor-1' }, error: null }
    if (table === 'profiles' && last === 'maybeSingle') {
      return { data: { id: 'driver-user', full_name: 'Jordan Driver' }, error: null }
    }
    if (table === 'drivers' && last === 'single') return { data: { id: 'driver-1' }, error: null }
    return { data: null, error: null }
  })
  mocks.rpc.mockReset()
  mocks.rpc.mockImplementation(async () => ({
    data: [{ id: 'driver-user', email_confirmed: mocks.confirmed }],
    error: null,
  }))
  mocks.getUserById.mockReset()
  mocks.getUserById.mockImplementation(async () => ({
    data: { user: { user_metadata: { driver_licence_number: mocks.licence } } },
    error: null,
  }))
})

describe('POST /drivers signup account linking', () => {
  const payload = {
    name: 'Jordan Driver',
    mobileE164: '9876543210',
    licenceNumber: 'DL-12345',
    email: 'driver@example.com',
  }

  it('links an email-verified approved Driver Partner account to the vendor driver record', async () => {
    const response = await request(buildApp()).post('/api/vendor/drivers').send(payload)

    expect(response.status).toBe(201)
    expect(mocks.rpc).toHaveBeenCalledWith('auth_user_by_email', { p_email: 'driver@example.com' })
    expect(mocks.respond).toHaveBeenCalledWith('drivers', expect.arrayContaining([
      expect.objectContaining({
        name: 'insert',
        args: [expect.objectContaining({ vendor_id: 'vendor-1', auth_user_id: 'driver-user' })],
      }),
    ]))
  })

  it('rejects linking when the vendor-entered licence does not match signup metadata', async () => {
    mocks.licence = 'DL-OTHER'

    const response = await request(buildApp()).post('/api/vendor/drivers').send(payload)

    expect(response.status).toBe(409)
    expect(response.body.error).toContain('licence number does not match')
    expect(mocks.respond).not.toHaveBeenCalledWith('drivers', expect.anything())
  })

  it('requires a verified email before linking an account without a verified phone', async () => {
    mocks.confirmed = false

    const response = await request(buildApp()).post('/api/vendor/drivers').send(payload)

    expect(response.status).toBe(409)
    expect(response.body.error).toContain('email-verified Driver Partner')
    expect(mocks.respond).not.toHaveBeenCalledWith('drivers', expect.anything())
  })
})
