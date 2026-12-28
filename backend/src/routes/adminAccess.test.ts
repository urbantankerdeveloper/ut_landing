import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  respond: vi.fn<(table: string, ops: Array<{ name: string; args: unknown[] }>) => unknown>(),
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  getUserById: vi.fn(),
  generateLink: vi.fn(),
  rpc: vi.fn(),
  isEmailConfigured: vi.fn(() => true),
  sendEmail: vi.fn(),
  adminRole: 'super_admin' as string,
  adminActive: true,
}))

function chain(table: string, ops: Array<{ name: string; args: unknown[] }> = []): unknown {
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then') {
        return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve(mocks.respond(table, ops)).then(resolve, reject)
      }
      return (...args: unknown[]) => chain(table, [...ops, { name: String(prop), args }])
    },
  })
}

vi.mock('../supabase.js', () => ({
  supabase: { from: (table: string) => chain(table), rpc: (...args: unknown[]) => mocks.rpc(...args) },
  authSupabase: {
    auth: {
      admin: {
        createUser: (...args: unknown[]) => mocks.createUser(...args),
        deleteUser: (...args: unknown[]) => mocks.deleteUser(...args),
        getUserById: (...args: unknown[]) => mocks.getUserById(...args),
        generateLink: (...args: unknown[]) => mocks.generateLink(...args),
      },
    },
  },
}))
vi.mock('express-rate-limit', () => ({
  default: () => (_request: unknown, _response: unknown, next: () => void) => next(),
}))
vi.mock('../services/scaling.js', () => ({ limiterStore: () => undefined }))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (request: object, _response: unknown, next: () => void) => {
    Object.assign(request, {
      authUser: { id: 'reviewing-admin' },
      profile: { id: 'reviewing-admin', role: 'admin', admin_role: mocks.adminRole, is_active: mocks.adminActive },
      adminMfaVerified: true,
    })
    next()
  },
  requireAdminScope: (scope: string) => (request: { profile?: { admin_role?: string; is_active?: boolean } }, response: { status: (status: number) => { json: (body: unknown) => unknown } }, next: () => void) => {
    const role = request.profile?.admin_role
    const allowed = scope === 'super_admin'
      ? role === 'super_admin'
      : ['super_admin', 'operations', 'finance'].includes(role ?? '')
    if (!allowed || request.profile?.is_active === false) {
      response.status(403).json({ error: 'Insufficient permissions' })
      return
    }
    next()
  },
  requireRole: () => (_request: unknown, _response: unknown, next: () => void) => next(),
}))
vi.mock('../services/providers.js', () => ({
  isEmailConfigured: () => mocks.isEmailConfigured(),
  sendEmail: (...args: unknown[]) => mocks.sendEmail(...args),
}))
vi.mock('../services/authCache.js', () => ({
  invalidateAuthProfile: vi.fn(),
}))
vi.mock('../services/signupEmail.js', () => ({
  adminAccessGrantedEmail: (name: string, link: string) => ({
    subject: `approved ${name}`,
    html: `<a href="${link}">Set password</a>`,
  }),
}))

import { config } from '../config.js'
import adminAccessRouter from './adminAccess.js'

const requestId = '11111111-1111-4111-8111-111111111111'
const phoneChallengeId = '22222222-2222-4222-8222-222222222222'
const requestBody = {
  name: 'Jordan Smith',
  email: 'jordan@example.com',
  phone: '9876543210',
  reason: 'I need access to manage regional operations.',
  phoneChallengeId,
}

function buildApp() {
  return express().use(express.json()).use(adminAccessRouter)
}

beforeEach(() => {
  config.featureFlags.admin_approval_required_enabled = false
  mocks.adminRole = 'super_admin'
  mocks.adminActive = true
  mocks.respond.mockReset()
  mocks.respond.mockImplementation((table, ops) => {
    const last = ops[ops.length - 1]?.name
    if (table === 'guest_otp_challenges' && last === 'maybeSingle') {
      return { data: { id: phoneChallengeId }, error: null }
    }
    return { data: null, error: null }
  })
  mocks.createUser.mockReset()
  mocks.createUser.mockResolvedValue({
    data: { user: { id: 'new-admin-id', email: 'jordan@example.com' } },
    error: null,
  })
  mocks.deleteUser.mockReset()
  mocks.deleteUser.mockResolvedValue({ error: null })
  mocks.getUserById.mockReset()
  mocks.getUserById.mockImplementation(async (id: string) => ({
    data: { user: { id, email: `${id}@example.com` } },
    error: null,
  }))
  mocks.generateLink.mockReset()
  mocks.generateLink.mockResolvedValue({
    data: { properties: { action_link: 'https://example.test/recovery-link' } },
    error: null,
  })
  mocks.isEmailConfigured.mockReturnValue(true)
  mocks.sendEmail.mockReset()
  mocks.sendEmail.mockResolvedValue({ queued: true })
  mocks.rpc.mockReset()
})

describe('admin access request endpoints', () => {
  it('keeps the public endpoints disabled by default', async () => {
    const response = await request(buildApp()).post('/requests').send(requestBody)
    expect(response.status).toBe(404)
  })

  it('requires a verified guest phone challenge before accepting a request', async () => {
    config.featureFlags.admin_approval_required_enabled = true
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'guest_otp_challenges' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return { data: null, error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/requests').send(requestBody)

    expect(response.status).toBe(400)
    expect(response.body.error).toContain('Verify your phone')
    expect(mocks.respond).not.toHaveBeenCalledWith(
      'admin_access_requests',
      expect.anything(),
    )
  })

  it('returns the same generic response for first and duplicate submissions', async () => {
    config.featureFlags.admin_approval_required_enabled = true
    const submit = () => request(buildApp()).post('/requests').send(requestBody)
    const first = await submit()
    mocks.respond.mockImplementation((table, ops) => {
      const last = ops[ops.length - 1]?.name
      if (table === 'guest_otp_challenges' && last === 'maybeSingle') {
        return { data: { id: phoneChallengeId }, error: null }
      }
      if (table === 'admin_access_requests') {
        return { data: null, error: { code: '23505', message: 'unique conflict' } }
      }
      return { data: null, error: null }
    })
    const duplicate = await submit()

    expect(first.status).toBe(202)
    expect(duplicate.status).toBe(202)
    expect(duplicate.body).toEqual(first.body)
    expect(first.body).toEqual({
      accepted: true,
      message: 'Your request has been received and will be reviewed.',
    })
    expect(JSON.stringify(duplicate.body)).not.toContain(requestBody.email)
    expect(JSON.stringify(duplicate.body)).not.toContain(requestBody.phone)
  })

  it('provisions an approved admin and sends a password setup link', async () => {
    config.featureFlags.admin_approval_required_enabled = true
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'admin_access_requests' && ops.some((op) => op.name === 'select')) {
        return {
          data: {
            id: requestId,
            name: requestBody.name,
            email: requestBody.email,
            phone_e164: '+919876543210',
            reason: requestBody.reason,
          },
          error: null,
        }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp())
      .patch(`/requests/${requestId}`)
      .send({ decision: 'approved' })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: requestId, status: 'approved' })
    expect(mocks.createUser).toHaveBeenCalledWith(expect.objectContaining({
      email: requestBody.email,
      email_confirm: true,
      app_metadata: { role: 'admin' },
    }))
    expect(mocks.respond).toHaveBeenCalledWith('profiles', expect.arrayContaining([
      expect.objectContaining({
        name: 'upsert',
        args: [expect.objectContaining({
          role: 'admin',
          admin_role: 'operations',
          approval_status: 'approved',
          admin_approval_status: 'approved',
        })],
      }),
    ]))
    expect(mocks.sendEmail).toHaveBeenCalledWith(
      requestBody.email,
      expect.any(String),
      expect.stringContaining('recovery-link'),
    )
  })

  it('allows an active operations admin to approve an access request', async () => {
    config.featureFlags.admin_approval_required_enabled = true
    mocks.adminRole = 'operations'
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'admin_access_requests' && ops.some((op) => op.name === 'select')) {
        return {
          data: {
            id: requestId,
            name: requestBody.name,
            email: requestBody.email,
            phone_e164: '+919876543210',
            reason: requestBody.reason,
          },
          error: null,
        }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp())
      .patch(`/requests/${requestId}`)
      .send({ decision: 'approved' })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: requestId, status: 'approved' })
    expect(mocks.createUser).toHaveBeenCalled()
  })

  it('allows an active operations admin to approve a pending Driver Partner signup with requests disabled', async () => {
    mocks.adminRole = 'operations'
    mocks.respond.mockImplementation((table, ops) => {
      if (table !== 'profiles') return { data: null, error: null }
      const hasUpdate = ops.some((op) => op.name === 'update')
      if (hasUpdate) return { data: { id: requestId }, error: null }
      if (ops[ops.length - 1]?.name === 'maybeSingle') {
        return {
          data: { id: requestId, role: 'driver', approval_status: 'pending' },
          error: null,
        }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp())
      .patch(`/requests/${requestId}`)
      .send({ decision: 'approved' })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: requestId, status: 'approved' })
    expect(mocks.respond).toHaveBeenCalledWith('profiles', expect.arrayContaining([
      expect.objectContaining({
        name: 'update',
        args: [expect.objectContaining({ approval_status: 'approved' })],
      }),
    ]))
  })

  it('lists pending Driver Partner signups to active admins with requests disabled', async () => {
    mocks.adminRole = 'operations'
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops.some((op) => op.name === 'select')) {
        return {
          data: [{
            id: requestId,
            role: 'driver',
            full_name: 'Jordan Smith',
            phone_e164: '+919876543210',
            approval_status: 'pending',
            created_at: '2026-01-01T00:00:00.000Z',
          }],
          error: null,
        }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).get('/requests')

    expect(response.status).toBe(200)
    expect(response.body).toContainEqual(expect.objectContaining({
      id: requestId,
      kind: 'request',
      role: 'driver',
      status: 'pending',
    }))
  })

  it('does not allow inactive admins to approve access requests', async () => {
    config.featureFlags.admin_approval_required_enabled = true
    mocks.adminRole = 'operations'
    mocks.adminActive = false

    const response = await request(buildApp())
      .patch(`/requests/${requestId}`)
      .send({ decision: 'rejected' })

    expect(response.status).toBe(403)
    expect(mocks.respond).not.toHaveBeenCalledWith('admin_access_requests', expect.anything())
  })

  it('keeps the admin account list restricted to Super admins', async () => {
    mocks.adminRole = 'operations'

    const response = await request(buildApp()).get('/admins')

    expect(response.status).toBe(403)
    expect(mocks.respond).not.toHaveBeenCalled()
  })

  it('marks a rejected request instead of deleting it', async () => {
    config.featureFlags.admin_approval_required_enabled = true
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'admin_access_requests' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return {
          data: {
            id: requestId,
            name: requestBody.name,
            email: requestBody.email,
            phone_e164: '+919876543210',
            reason: requestBody.reason,
          },
          error: null,
        }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp())
      .patch(`/requests/${requestId}`)
      .send({ decision: 'rejected' })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: requestId, status: 'rejected' })
    const calls = mocks.respond.mock.calls
    expect(calls.some(([table, ops]) =>
      table === 'admin_access_requests' &&
      ops.some((op) => op.name === 'update' && (op.args[0] as { status?: string }).status === 'rejected'),
    )).toBe(true)
    expect(calls.some(([, ops]) => ops.some((op) => op.name === 'delete'))).toBe(false)
  })

  it('lists every admin and every request with status and active state', async () => {
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops.some((op) => op.name === 'select')) {
        return {
          data: [{
            id: 'existing-admin',
            full_name: 'Existing Admin',
            phone_e164: '+919876543210',
            admin_role: 'finance',
            admin_approval_status: 'approved',
            approval_status: 'approved',
            is_active: false,
            created_at: '2026-01-01T00:00:00.000Z',
          }],
          error: null,
        }
      }
      if (table === 'admin_access_requests') {
        return {
          data: [
            {
              id: requestId,
              name: requestBody.name,
              email: requestBody.email,
              phone_e164: '+919876543210',
              reason: requestBody.reason,
              status: 'pending',
              requested_at: '2026-02-01T00:00:00.000Z',
              reviewed_by: null,
              reviewed_at: null,
              provisioned_user_id: null,
            },
          ],
          error: null,
        }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).get('/admins')

    expect(response.status).toBe(200)
    expect(response.body).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: requestId, kind: 'request', status: 'pending', is_active: null }),
      expect.objectContaining({ id: 'existing-admin', kind: 'admin', status: 'approved', is_active: false }),
    ]))
  })

  it('changes active state through the guarded database RPC', async () => {
    config.featureFlags.admin_approval_required_enabled = false
    mocks.rpc.mockResolvedValue({
      data: [{ profile_id: 'existing-admin', admin_role: 'operations', is_active: false }],
      error: null,
    })

    const response = await request(buildApp())
      .patch('/admins/11111111-1111-4111-8111-111111111111/status')
      .send({ isActive: false })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: 'existing-admin', is_active: false })
    expect(mocks.rpc).toHaveBeenCalledWith('update_admin_account_access', {
      p_admin_id: '11111111-1111-4111-8111-111111111111',
      p_admin_role: null,
      p_is_active: false,
    })
  })

  it('updates admin roles through the guarded database RPC', async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ profile_id: 'existing-admin', admin_role: 'finance', is_active: true }],
      error: null,
    })

    const response = await request(buildApp())
      .patch('/admins/11111111-1111-4111-8111-111111111111/role')
      .send({ adminRole: 'finance' })

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ id: 'existing-admin', admin_role: 'finance' })
    expect(mocks.rpc).toHaveBeenCalledWith('update_admin_account_access', {
      p_admin_id: '11111111-1111-4111-8111-111111111111',
      p_admin_role: 'finance',
      p_is_active: null,
    })
  })

  it('prevents removing the last active Super admin', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: '23514', message: 'last_active_super_admin' },
    })

    const response = await request(buildApp())
      .patch('/admins/11111111-1111-4111-8111-111111111111/role')
      .send({ adminRole: 'operations' })

    expect(response.status).toBe(409)
    expect(response.body.error).toContain('last active Super admin')
  })
})
