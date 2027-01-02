import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  respond: vi.fn<(table: string, ops: Array<{ name: string; args: unknown[] }>) => unknown>(() => ({ data: null, error: null })),
  rpc: vi.fn(),
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  updateUserById: vi.fn(),
  generateLink: vi.fn(),
  getUserById: vi.fn(),
  verifyOtp: vi.fn(),
  signInWithPassword: vi.fn(),
  refreshSession: vi.fn(),
  isEmailConfigured: vi.fn(() => true),
  sendEmail: vi.fn(),
  sendTemplateEmail: vi.fn(),
  sendTemplateWhatsApp: vi.fn(),
  sendTemplateSms: vi.fn(),
  recentPhoneChallenge: null as null | { id: string; delivery_channel: string; created_at: string; expires_at: string },
  authUser: {
    id: 'user-1',
    email: 'guest@example.com',
    email_confirmed_at: '2026-01-01T00:00:00.000Z',
  },
}))

// Builds a chain like supabase-js. The final awaited call is answered by mocks.respond.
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
  supabase: {
    from: (table: string) => chain(table),
    rpc: (...args: unknown[]) => mocks.rpc(...args),
    storage: { from: () => ({ upload: vi.fn(), remove: vi.fn() }) },
  },
  authSupabase: {
    auth: {
      admin: {
        createUser: (...args: unknown[]) => mocks.createUser(...args),
        deleteUser: (...args: unknown[]) => mocks.deleteUser(...args),
        updateUserById: (...args: unknown[]) => mocks.updateUserById(...args),
        generateLink: (...args: unknown[]) => mocks.generateLink(...args),
        getUserById: (...args: unknown[]) => mocks.getUserById(...args),
      },
      verifyOtp: (...args: unknown[]) => mocks.verifyOtp(...args),
      signInWithPassword: (...args: unknown[]) => mocks.signInWithPassword(...args),
      refreshSession: (...args: unknown[]) => mocks.refreshSession(...args),
    },
  },
}))
vi.mock('express-rate-limit', () => ({ default: () => (_req: unknown, _res: unknown, next: () => void) => next() }))
vi.mock('../services/scaling.js', () => ({ limiterStore: () => undefined, getRedisPair: () => null }))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (request: object, _response: unknown, next: () => void) => {
    Object.assign(request, { authUser: mocks.authUser })
    next()
  },
}))
vi.mock('../services/sms.js', () => ({
  sendTemplateSms: (...args: unknown[]) => mocks.sendTemplateSms(...args),
}))
vi.mock('../services/providers.js', () => ({
  isEmailConfigured: () => mocks.isEmailConfigured(),
  sendEmail: (...args: unknown[]) => mocks.sendEmail(...args),
}))
vi.mock('../services/emailTemplates.js', () => ({
  sendTemplateEmail: (...args: unknown[]) => mocks.sendTemplateEmail(...args),
}))
vi.mock('../services/whatsapp.js', () => ({ sendTemplateWhatsApp: (...args: unknown[]) => mocks.sendTemplateWhatsApp(...args) }))

import authRouter from './auth.js'
import { hashOtp } from '../services/otp.js'
import { config } from '../config.js'

const CHALLENGE = '11111111-1111-4111-8111-111111111111'
const EMAIL_CHALLENGE = '22222222-2222-4222-8222-222222222222'
const PHONE = '9876543210'
const MFA_SESSION_ID = '33333333-3333-4333-8333-333333333333'
const MFA_ACCESS_TOKEN = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({
  session_id: MFA_SESSION_ID,
  exp: Math.floor(Date.now() / 1000) + 3600,
})).toString('base64url')}.signature`

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use(authRouter)
  return app
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  mocks.respond.mockReset()
  mocks.respond.mockImplementation((table, ops) => {
    const last = ops[ops.length - 1]?.name
    const hasInsert = ops.some((op) => op.name === 'insert')
    if (hasInsert && (table === 'email_otp_challenges' || table === 'guest_otp_challenges')) {
      return { data: { id: table === 'email_otp_challenges' ? EMAIL_CHALLENGE : CHALLENGE }, error: null }
    }
    if (last === 'maybeSingle' && table === 'email_otp_challenges') return { data: { id: EMAIL_CHALLENGE }, error: null }
    if (last === 'maybeSingle' && table === 'guest_otp_challenges') {
      return { data: ops.some((op) => op.name === 'gte') ? mocks.recentPhoneChallenge : { id: CHALLENGE }, error: null }
    }
    return { data: null, error: null }
  })
  mocks.rpc.mockReset()
  mocks.rpc.mockImplementation(async (procedure) => {
    if (procedure !== 'claim_guest_otp_challenge') return { data: null, error: null }
    const now = new Date()
    const recent = mocks.recentPhoneChallenge
    return {
      data: [{
        challenge_id: recent?.id ?? CHALLENGE,
        delivery_channel: recent?.delivery_channel ?? 'pending',
        created_at: recent?.created_at ?? now.toISOString(),
        expires_at: recent?.expires_at ?? new Date(now.getTime() + 600_000).toISOString(),
        is_new: recent == null,
      }],
      error: null,
    }
  })
  mocks.sendTemplateWhatsApp.mockReset()
  mocks.sendTemplateWhatsApp.mockResolvedValue({ queued: false, reason: 'WhatsApp unavailable' })
  mocks.sendTemplateSms.mockReset()
  mocks.sendTemplateSms.mockResolvedValue({ queued: false, reason: 'SMS unavailable' })
  mocks.recentPhoneChallenge = null
  config.featureFlags.admin_approval_required_enabled = false
  config.featureFlags.otp_sms_fallback_enabled = true
  mocks.createUser.mockReset()
  mocks.createUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null })
  mocks.deleteUser.mockReset()
  mocks.deleteUser.mockResolvedValue({ error: null })
  mocks.updateUserById.mockReset()
  mocks.updateUserById.mockResolvedValue({ data: { user: { id: 'user-1', email: 'new@example.com' } }, error: null })
  mocks.generateLink.mockReset()
  mocks.generateLink.mockResolvedValue({ data: { properties: { hashed_token: 'magic-token' } }, error: null })
  mocks.getUserById.mockReset()
  mocks.getUserById.mockResolvedValue({ data: { user: { email: 'member@example.com' } }, error: null })
  mocks.verifyOtp.mockReset()
  mocks.verifyOtp.mockResolvedValue({ data: { session: { access_token: 'access-token', refresh_token: 'refresh-token' }, user: { id: 'user-1', email: 'new@example.com' } }, error: null })
  mocks.signInWithPassword.mockReset()
  mocks.signInWithPassword.mockResolvedValue({ data: { session: { access_token: 'access-token', refresh_token: 'refresh-token' } }, error: null })
  mocks.refreshSession.mockReset()
  mocks.refreshSession.mockResolvedValue({
    data: {
      session: { access_token: 'access-token', refresh_token: 'refresh-token' },
      user: { id: 'user-1', email: 'admin@example.com' },
    },
    error: null,
  })
  mocks.isEmailConfigured.mockReturnValue(true)
  mocks.sendEmail.mockReset()
  mocks.sendEmail.mockResolvedValue({ queued: true })
  mocks.sendTemplateEmail.mockReset()
  mocks.sendTemplateEmail.mockResolvedValue({ queued: true })
  mocks.sendTemplateWhatsApp.mockReset()
  mocks.sendTemplateWhatsApp.mockResolvedValue({ queued: false, reason: 'Combirds WhatsApp is not configured' })
  mocks.authUser.id = 'user-1'
  mocks.authUser.email = 'guest@example.com'
  mocks.authUser.email_confirmed_at = '2026-01-01T00:00:00.000Z'
})

describe('POST /login admin access approval', () => {
  const adminProfile = {
    id: 'user-1',
    role: 'admin',
    admin_role: 'operations',
    full_name: 'Admin User',
    username: 'admin.user',
    phone_e164: '+919876543210',
    phone_verified: true,
    phone_verified_at: '2026-01-01T00:00:00.000Z',
    theme_mode: 'system',
    selfie_required: false,
    approval_status: 'approved',
    is_active: true,
  }

  beforeEach(() => {
    config.featureFlags.admin_approval_required_enabled = true
    mocks.signInWithPassword.mockResolvedValue({
      data: {
        session: { access_token: 'access-token', refresh_token: 'refresh-token' },
        user: { id: 'user-1', email: 'admin@example.com' },
      },
      error: null,
    })
  })

  it.each([
    ['pending', 'ADMIN_ACCESS_PENDING', 'Your admin access request is pending approval'],
    ['rejected', 'ADMIN_ACCESS_REJECTED', 'Your admin access request was rejected'],
  ])('blocks a %s administrator with a specific login message', async (status, code, message) => {
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'single') {
        return { data: adminProfile, error: null }
      }
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return { data: { admin_role: adminProfile.admin_role, admin_approval_status: status, is_active: true }, error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/login').send({
      email: 'admin@example.com',
      password: 'correct-password',
    })

    expect(response.status).toBe(403)
    expect(response.body).toEqual({ code, error: message })
  })

  it('blocks a deactivated administrator with the specific login message', async () => {
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'single') {
        return { data: adminProfile, error: null }
      }
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return { data: { admin_role: adminProfile.admin_role, admin_approval_status: 'approved', is_active: false }, error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/login').send({
      email: 'admin@example.com',
      password: 'correct-password',
    })

    expect(response.status).toBe(403)
    expect(response.body).toEqual({
      code: 'ADMIN_ACCESS_DEACTIVATED',
      error: 'Your admin access has been deactivated',
    })
  })

  it('allows an existing approved admin account to log in with the flag enabled', async () => {
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'single') {
        return { data: adminProfile, error: null }
      }
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return { data: { admin_role: adminProfile.admin_role, admin_approval_status: 'approved', is_active: true }, error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/login').send({
      email: 'admin@example.com',
      password: 'correct-password',
    })

    expect(response.status).toBe(200)
    expect(response.body.user.role).toBe('admin')
  })

  it('still requires approval when the approval feature flag is off', async () => {
    config.featureFlags.admin_approval_required_enabled = false
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'single') {
        return { data: adminProfile, error: null }
      }
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return { data: { admin_role: adminProfile.admin_role, admin_approval_status: 'pending', is_active: true }, error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/login').send({
      email: 'admin@example.com',
      password: 'correct-password',
    })

    expect(response.status).toBe(403)
    expect(response.body.code).toBe('ADMIN_ACCESS_PENDING')
  })
})

describe('POST /login admin email MFA', () => {
  const superAdminProfile = {
    id: 'user-1',
    role: 'admin',
    admin_role: 'super_admin',
    full_name: 'Admin User',
    username: 'admin.user',
    phone_e164: '+919876543210',
    phone_verified: true,
    phone_verified_at: '2026-01-01T00:00:00.000Z',
    theme_mode: 'system',
    selfie_required: false,
    approval_status: 'approved',
    admin_approval_status: 'approved',
    is_active: true,
  }

  beforeEach(() => {
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'email_otp_challenges' && ops.some((op) => op.name === 'insert')) {
        return { data: { id: EMAIL_CHALLENGE }, error: null }
      }
      if (table !== 'profiles') return { data: null, error: null }
      if (ops[ops.length - 1]?.name === 'single') return { data: superAdminProfile, error: null }
      if (ops[ops.length - 1]?.name === 'maybeSingle') {
        return { data: { admin_role: superAdminProfile.admin_role, admin_approval_status: 'approved', is_active: true }, error: null }
      }
      return { data: null, error: null }
    })
    mocks.signInWithPassword.mockResolvedValue({
      data: {
        session: { access_token: 'first-factor-access', refresh_token: 'first-factor-refresh' },
        user: { id: 'user-1', email: 'admin@example.com' },
      },
      error: null,
    })
  })

  it('returns an MFA challenge without exposing first-factor tokens', async () => {
    const response = await request(buildApp()).post('/login').send({
      email: 'admin@example.com',
      password: 'correct-password',
    })

    expect(response.status).toBe(202)
    expect(response.body).toMatchObject({
      mfaRequired: true,
      challengeId: EMAIL_CHALLENGE,
      emailHint: 'a***@example.com',
    })
    expect(response.body).not.toHaveProperty('accessToken')
    expect(response.body).not.toHaveProperty('refreshToken')
    expect(response.headers['set-cookie']).toBeUndefined()
    expect(mocks.respond).toHaveBeenCalledWith('email_otp_challenges', expect.arrayContaining([
      expect.objectContaining({
        name: 'insert',
        args: [expect.objectContaining({ purpose: 'admin_mfa', user_id: 'user-1' })],
      }),
    ]))
  })

  it('issues a session only after the admin MFA code is verified', async () => {
    mocks.verifyOtp.mockResolvedValue({
      data: {
        session: { access_token: MFA_ACCESS_TOKEN, refresh_token: 'refresh-token' },
        user: { id: 'user-1', email: 'admin@example.com' },
      },
      error: null,
    })
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'consume_admin_mfa_otp_attempt') {
        return { data: [{ otp_hash: hashOtp('654321'), email: 'admin@example.com', user_id: 'user-1' }], error: null }
      }
      if (procedure === 'auth_user_by_email') {
        return { data: [{ id: 'user-1', email_confirmed: true }], error: null }
      }
      return { data: null, error: null }
    })
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'single') {
        return { data: superAdminProfile, error: null }
      }
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return { data: { admin_role: superAdminProfile.admin_role, admin_approval_status: 'approved', is_active: true }, error: null }
      }
      if (table === 'email_otp_challenges' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return { data: { id: EMAIL_CHALLENGE }, error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/email/admin-mfa/verify-otp').send({
      challengeId: EMAIL_CHALLENGE,
      otp: '654321',
    })

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      accessToken: MFA_ACCESS_TOKEN,
      user: { role: 'admin', adminRole: 'super_admin' },
    })
    expect(mocks.respond).toHaveBeenCalledWith('admin_mfa_sessions', expect.arrayContaining([
      expect.objectContaining({
        name: 'insert',
        args: [expect.objectContaining({ session_id: MFA_SESSION_ID, user_id: 'user-1' })],
      }),
    ]))
  })
})

describe('legacy email OTP admin sign-in restrictions', () => {
  it('does not issue a passwordless sign-in code to admin accounts', async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ id: 'user-1', email_confirmed: true }],
      error: null,
    })
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return { data: { role: 'admin' }, error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/email/request-otp').send({
      email: 'admin@example.com',
    })

    expect(response.status).toBe(403)
    expect(mocks.respond).not.toHaveBeenCalledWith('email_otp_challenges', expect.anything())
  })

  it('rejects an already-issued legacy sign-in code for an admin account', async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ otp_hash: hashOtp('654321'), purpose: 'sign_in', user_id: 'user-1' }],
      error: null,
    })
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return {
          data: {
            id: 'user-1',
            role: 'admin',
            phone_verified: true,
            phone_verified_at: '2026-01-01T00:00:00.000Z',
          },
          error: null,
        }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/email/verify-otp').send({
      challengeId: EMAIL_CHALLENGE,
      email: 'admin@example.com',
      otp: '654321',
    })

    expect(response.status).toBe(403)
    expect(response.body.error).toContain('password and email verification')
    expect(mocks.generateLink).not.toHaveBeenCalled()
  })
})

describe.each(['/refresh', '/mobile-refresh'])('%s admin access approval', (path) => {
  const adminProfile = {
    id: 'user-1',
    role: 'admin',
    admin_role: 'operations',
    full_name: 'Admin User',
    username: 'admin.user',
    phone_e164: '+919876543210',
    phone_verified: true,
    phone_verified_at: '2026-01-01T00:00:00.000Z',
    theme_mode: 'system',
    selfie_required: false,
    approval_status: 'approved',
    is_active: true,
  }

  beforeEach(() => {
    config.featureFlags.admin_approval_required_enabled = true
    mocks.respond.mockImplementation((table, ops) => {
      if (table !== 'profiles') return { data: null, error: null }
      const profileSelect = ops.find((op) => op.name === 'select')?.args[0]
      const approvalStatusQuery = profileSelect === 'admin_role,admin_approval_status,is_active'
      return {
        data: approvalStatusQuery
          ? { admin_role: adminProfile.admin_role, admin_approval_status: 'approved', is_active: true }
          : adminProfile,
        error: null,
      }
    })
  })

  it.each([
    ['pending', 'ADMIN_ACCESS_PENDING', 'Your admin access request is pending approval'],
    ['rejected', 'ADMIN_ACCESS_REJECTED', 'Your admin access request was rejected'],
  ])('blocks a %s administrator from refreshing a session', async (status, code, message) => {
    mocks.respond.mockImplementation((table, ops) => {
      if (table !== 'profiles') return { data: null, error: null }
      const profileSelect = ops.find((op) => op.name === 'select')?.args[0]
      const approvalStatusQuery = profileSelect === 'admin_role,admin_approval_status,is_active'
      return {
        data: approvalStatusQuery
          ? { admin_role: adminProfile.admin_role, admin_approval_status: status, is_active: true }
          : adminProfile,
        error: null,
      }
    })

    const requestBuilder = request(buildApp()).post(path)
    if (path === '/refresh') requestBuilder.set('Origin', config.FRONTEND_ORIGIN)
    const response = await requestBuilder.send({ refreshToken: 'r'.repeat(32) })

    expect(response.status).toBe(403)
    expect(response.body).toEqual({ code, error: message })
  })

  it('allows an approved administrator to refresh a session', async () => {
    const requestBuilder = request(buildApp()).post(path)
    if (path === '/refresh') requestBuilder.set('Origin', config.FRONTEND_ORIGIN)
    const response = await requestBuilder.send({ refreshToken: 'r'.repeat(32) })

    expect(response.status).toBe(200)
    expect(response.body.accessToken).toBe('access-token')
    if (path === '/mobile-refresh') expect(response.body.user.role).toBe('admin')
  })
})

describe('POST /signup', () => {
  const body = {
    email: 'new@example.com',
    password: 'longenough1',
    name: 'New User',
    phone: PHONE,
    role: 'customer',
    phoneChallengeId: CHALLENGE,
    phoneOtp: '654321',
    emailChallengeId: EMAIL_CHALLENGE,
    emailOtp: '123456',
  }
  const profile = {
    id: 'user-1',
    role: 'customer',
    full_name: 'New User',
    username: 'new',
    phone_e164: '+919876543210',
    phone_verified: true,
    phone_verified_at: '2026-01-01T00:00:00.000Z',
    theme_mode: 'system',
    selfie_required: false,
    approval_status: 'approved',
  }

  beforeEach(() => {
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'consume_email_otp_attempt') {
        return { data: [{ otp_hash: hashOtp('123456'), purpose: 'signup', user_id: null }], error: null }
      }
      if (procedure === 'consume_guest_otp_attempt') {
        return { data: [{ otp_hash: hashOtp('654321') }], error: null }
      }
      return { data: null, error: null }
    })
    mocks.signInWithPassword.mockResolvedValue({
      data: {
        session: { access_token: 'access-token', refresh_token: 'refresh-token' },
        user: { id: 'user-1', email: 'new@example.com' },
      },
      error: null,
    })
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'auth') return { data: null, error: null }
      if (table === 'profiles' && ops.some((op) => op.name === 'upsert') && ops[ops.length - 1]?.name === 'single') {
        return { data: profile, error: null }
      }
      if (ops[ops.length - 1]?.name === 'maybeSingle' && table === 'email_otp_challenges') {
        return { data: { id: EMAIL_CHALLENGE }, error: null }
      }
      if (ops[ops.length - 1]?.name === 'maybeSingle' && table === 'guest_otp_challenges') {
        return { data: { id: CHALLENGE }, error: null }
      }
      return { data: null, error: null }
    })
  })

  it.each(['customer', 'vendor', 'driver', 'admin'])('creates and signs in a public %s account after both OTPs are verified', async (role) => {
    const response = await request(buildApp()).post('/signup').send({ ...body, role })
    expect(response.status).toBe(201)
    expect(response.body).toMatchObject({
      accessToken: 'access-token',
      user: { id: 'user-1', role, roles: [role], phoneVerified: true },
    })
    expect(mocks.createUser).toHaveBeenCalledWith(expect.objectContaining({
      email: body.email,
      password: body.password,
      email_confirm: true,
      app_metadata: { role, roles: [role] },
    }))
    expect(mocks.respond).toHaveBeenCalledWith('profiles', expect.arrayContaining([
      expect.objectContaining({ name: 'upsert', args: [expect.objectContaining({ role, approval_status: 'approved', phone_verified: true })] }),
    ]))
    expect(mocks.rpc).toHaveBeenCalledWith('consume_email_otp_attempt', expect.objectContaining({
      p_challenge_id: EMAIL_CHALLENGE,
      p_email: body.email,
      p_purposes: ['signup'],
    }))
    expect(mocks.rpc).toHaveBeenCalledWith('consume_guest_otp_attempt', {
      p_challenge_id: CHALLENGE,
      p_phone: '+919876543210',
    })
    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
  })

  it('requires both verification challenges and returns an account-exists response for a duplicate phone', async () => {
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'maybeSingle') return { data: { id: 'existing-user' }, error: null }
      return { data: null, error: null }
    })
    const response = await request(buildApp()).post('/signup').send({
      ...body,
      name: body.name,
      phone: body.phone,
      role: 'vendor',
    })
    expect(response.status).toBe(409)
    expect(response.body).toMatchObject({ code: 'ACCOUNT_EXISTS' })
    expect(mocks.createUser).not.toHaveBeenCalled()
  })

  it('rejects signup when only one email verification field is supplied', async () => {
    const response = await request(buildApp()).post('/signup').send({
      ...body,
      emailOtp: undefined,
    })
    expect(response.status).toBe(400)
    expect(mocks.createUser).not.toHaveBeenCalled()
  })

  it('creates a phone-verified account without an email session when email verification is deferred', async () => {
    const response = await request(buildApp())
      .post('/signup')
      .set('x-client-platform', 'mobile')
      .send({
        ...body,
        emailChallengeId: undefined,
        emailOtp: undefined,
      })

    expect(response.status).toBe(202)
    expect(response.body).toMatchObject({
      emailVerificationRequired: true,
      user: { id: 'user-1', role: 'customer', phoneVerified: true },
    })
    expect(response.body).not.toHaveProperty('accessToken')
    expect(mocks.createUser).toHaveBeenCalledWith(expect.objectContaining({
      email: body.email,
      email_confirm: false,
    }))
    expect(mocks.rpc).not.toHaveBeenCalledWith('consume_email_otp_attempt', expect.anything())
    expect(mocks.signInWithPassword).not.toHaveBeenCalled()
  })

  it('still requires email verification for web signup', async () => {
    const response = await request(buildApp()).post('/signup').send({
      ...body,
      emailChallengeId: undefined,
      emailOtp: undefined,
    })

    expect(response.status).toBe(400)
    expect(mocks.createUser).not.toHaveBeenCalled()
  })

  it.each([
    { channel: 'email', invalidCode: { emailOtp: '000000' } },
    { channel: 'mobile', invalidCode: { phoneOtp: '000000' } },
  ])('does not create an account when the $channel OTP is incorrect', async ({ invalidCode }) => {
    const response = await request(buildApp()).post('/signup').send({
      ...body,
      ...invalidCode,
    })
    expect(response.status).toBe(400)
    expect(mocks.createUser).not.toHaveBeenCalled()
  })
})

describe('OTP sign-in cannot create accounts outside the verified signup flow', () => {
  it('requires signup when a phone OTP belongs to no account', async () => {
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'consume_guest_otp_attempt') {
        return { data: [{ otp_hash: hashOtp('654321') }], error: null }
      }
      return { data: null, error: null }
    })
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profiles' && ops[ops.length - 1]?.name === 'maybeSingle') {
        return { data: null, error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/phone/verify-otp').send({
      challengeId: CHALLENGE,
      phone: PHONE,
      otp: '654321',
    })

    expect(response.status).toBe(409)
    expect(response.body.code).toBe('SIGNUP_REQUIRED')
    expect(mocks.createUser).not.toHaveBeenCalled()
  })

  it('requires signup when an email OTP belongs to no account', async () => {
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'consume_email_otp_attempt') {
        return { data: [{ otp_hash: hashOtp('123456'), purpose: 'signup', user_id: null }], error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/email/verify-otp').send({
      challengeId: EMAIL_CHALLENGE,
      email: 'new@example.com',
      otp: '123456',
      name: 'New User',
    })

    expect(response.status).toBe(409)
    expect(response.body.code).toBe('SIGNUP_REQUIRED')
    expect(mocks.createUser).not.toHaveBeenCalled()
  })
})

describe('POST /email/signup/request-otp', () => {
  it('creates a signup email challenge and sends the verification template', async () => {
    const response = await request(buildApp())
      .post('/email/signup/request-otp')
      .send({ email: ' New@Example.com ' })

    expect(response.status).toBe(202)
    expect(response.body).toMatchObject({ challengeId: EMAIL_CHALLENGE })
    expect(mocks.respond).toHaveBeenCalledWith(
      'email_otp_challenges',
      expect.arrayContaining([
        expect.objectContaining({
          name: 'insert',
          args: [expect.objectContaining({
            email: 'new@example.com',
            purpose: 'signup',
            user_id: null,
          })],
        }),
      ]),
    )
    expect(mocks.sendTemplateEmail).toHaveBeenCalledWith(
      'user_registration_otp',
      'new@example.com',
      expect.objectContaining({ otp: expect.any(String) }),
    )
  })

  it('directs an existing email account to sign in and add a role', async () => {
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'auth_user_by_email') {
        return { data: [{ id: 'existing-user', email_confirmed: true }], error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp())
      .post('/email/signup/request-otp')
      .send({ email: 'member@example.com' })

    expect(response.status).toBe(409)
    expect(response.body.code).toBe('ACCOUNT_EXISTS')
    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
  })

  it('issues a signup verification code for an existing unconfirmed account', async () => {
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'auth_user_by_email') {
        return { data: [{ id: 'unconfirmed-user', email_confirmed: false }], error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp())
      .post('/email/signup/request-otp')
      .send({ email: 'pending@example.com' })

    expect(response.status).toBe(202)
    expect(mocks.respond).toHaveBeenCalledWith('email_otp_challenges', expect.arrayContaining([
      expect.objectContaining({
        name: 'insert',
        args: [expect.objectContaining({
          email: 'pending@example.com',
          purpose: 'signup',
          user_id: 'unconfirmed-user',
        })],
      }),
    ]))
  })
})

describe('account role membership', () => {
  it('lets an authenticated user add a public role without accepting dispatcher', async () => {
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profile_roles' && ops.some((op) => op.name === 'upsert')) return { data: null, error: null }
      if (table === 'profile_roles' && ops.some((op) => op.name === 'select')) {
        return { data: [{ role: 'customer' }, { role: 'vendor' }], error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/roles').send({ role: 'vendor' })
    expect(response.status).toBe(201)
    expect(response.body.roles).toEqual(['customer', 'vendor'])
    expect(mocks.respond).toHaveBeenCalledWith('profile_roles', expect.arrayContaining([
      expect.objectContaining({
        name: 'upsert',
        args: [expect.objectContaining({ profile_id: 'user-1', role: 'vendor' }), { onConflict: 'profile_id,role', ignoreDuplicates: true }],
      }),
    ]))

    const invalid = await request(buildApp()).post('/roles').send({ role: 'dispatcher' })
    expect(invalid.status).toBe(400)
  })

  it('selects only a role attached to the authenticated account', async () => {
    mocks.respond.mockImplementation((table, ops) => {
      if (table === 'profile_roles' && ops.some((op) => op.name === 'maybeSingle')) {
        return { data: { role: 'driver' }, error: null }
      }
      if (table === 'profile_roles' && ops.some((op) => op.name === 'select')) {
        return { data: [{ role: 'customer' }, { role: 'driver' }], error: null }
      }
      if (table === 'profiles' && ops.some((op) => op.name === 'update') && ops[ops.length - 1]?.name === 'single') {
        return {
          data: {
            id: 'user-1',
            role: 'driver',
            admin_role: null,
            full_name: 'Member',
            username: 'member',
            phone_e164: '+919876543210',
            phone_verified: false,
            phone_verified_at: null,
            theme_mode: 'system',
            selfie_required: false,
            approval_status: 'approved',
          },
          error: null,
        }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/select-role').send({ role: 'driver' })
    expect(response.status).toBe(200)
    expect(response.body.user).toMatchObject({
      role: 'driver',
      roles: ['customer', 'driver'],
      phone: PHONE,
    })
  })
})

describe('POST /login Driver Partner platform', () => {
  it('identifies accounts that must verify email before password sign-in', async () => {
    mocks.signInWithPassword.mockResolvedValue({
      data: { session: null, user: null },
      error: { message: 'Email not confirmed' },
    })
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'auth_user_by_email') {
        return { data: [{ id: 'pending-user', email_confirmed: false }], error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/login').send({
      email: 'pending@example.com',
      password: 'correct-password',
    })

    expect(response.status).toBe(403)
    expect(response.body).toMatchObject({
      code: 'EMAIL_VERIFICATION_REQUIRED',
    })
  })

  it('allows a Driver Partner account to sign in on web', async () => {
    mocks.signInWithPassword.mockResolvedValue({
      data: {
        session: { access_token: 'access-token', refresh_token: 'refresh-token' },
        user: { id: 'user-1', email: 'driver@example.com' },
      },
      error: null,
    })
    mocks.respond.mockImplementation((table, ops) => {
      const last = ops[ops.length - 1]?.name
      if (table === 'profiles' && last === 'single') {
        return {
          data: {
            id: 'user-1',
            role: 'driver',
            full_name: 'Jordan Driver',
            approval_status: 'approved',
          },
          error: null,
        }
      }
      if (table === 'drivers' && last === 'maybeSingle') {
        return { data: { id: 'driver-1', is_active: true, verification: 'approved' }, error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/login').send({
      email: 'driver@example.com',
      password: 'correct-password',
    })

    expect(response.status).toBe(200)
    expect(response.body.user.role).toBe('driver')
  })
})

describe('partner phone OTP', () => {
  it('issues a public registration OTP challenge for the partner phone', async () => {
    mocks.sendTemplateWhatsApp.mockResolvedValue({ queued: true, provider: 'combirds-whatsapp', requestId: 'req-1' })
    const response = await request(buildApp()).post('/partner/request-otp').send({ phone: PHONE })
    expect(response.status).toBe(202)
    expect(response.body).toMatchObject({ challengeId: CHALLENGE, expiresInSeconds: 600 })
    expect(mocks.sendTemplateWhatsApp).toHaveBeenCalledWith(
      'user_registration_otp',
      '+919876543210',
      expect.any(Object),
    )
  })

  it('marks a valid partner phone challenge verified', async () => {
    mocks.rpc.mockResolvedValue({ data: [{ otp_hash: hashOtp('654321') }], error: null })
    const response = await request(buildApp()).post('/partner/verify-otp').send({
      challengeId: CHALLENGE,
      phone: PHONE,
      otp: '654321',
    })
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ verified: true })
    expect(mocks.rpc).toHaveBeenCalledWith(
      'consume_guest_otp_attempt',
      { p_challenge_id: CHALLENGE, p_phone: '+919876543210' },
    )
  })

  it('rejects an incorrect partner phone code', async () => {
    mocks.rpc.mockResolvedValue({ data: [{ otp_hash: hashOtp('123456') }], error: null })
    const response = await request(buildApp()).post('/partner/verify-otp').send({
      challengeId: CHALLENGE,
      phone: PHONE,
      otp: '654321',
    })
    expect(response.status).toBe(400)
    expect(response.body.error).toBe('The verification code is incorrect.')
  })
})

describe('POST /email/verify-otp signup phone verification', () => {
  it('allows email-verified signup to finish when phone OTP delivery was unavailable', async () => {
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'consume_email_otp_attempt') {
        return { data: [{ otp_hash: hashOtp('123456'), purpose: 'signup', user_id: 'user-1' }], error: null }
      }
      return { data: null, error: null }
    })
    mocks.respond.mockImplementation((table, ops) => {
      const last = ops[ops.length - 1]?.name
      const hasEq = (column: string, value: string) => ops.some(
        (op) => op.name === 'eq' && op.args[0] === column && op.args[1] === value,
      )
      if (table === 'profiles' && last === 'maybeSingle' && hasEq('id', 'user-1')) {
        return {
          data: {
            id: 'user-1',
            role: 'customer',
            phone_e164: null,
            phone_verified: false,
            phone_verified_at: null,
          },
          error: null,
        }
      }
      if (table === 'email_otp_challenges' && last === 'maybeSingle') {
        return { data: { id: EMAIL_CHALLENGE }, error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/email/verify-otp').send({
      challengeId: EMAIL_CHALLENGE,
      email: 'new@example.com',
      otp: '123456',
      name: 'New User',
    })

    expect(response.status).toBe(200)
    expect(response.body.user.role).toBe('customer')
    expect(response.body.user.phoneVerified).toBe(false)
    expect(mocks.updateUserById).toHaveBeenCalledWith('user-1', { email_confirm: true })
  })

  it('lets an email-verified deferred vendor signup open a session', async () => {
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'consume_email_otp_attempt') {
        return { data: [{ otp_hash: hashOtp('123456'), purpose: 'signup', user_id: 'user-1' }], error: null }
      }
      return { data: null, error: null }
    })
    mocks.respond.mockImplementation((table, ops) => {
      const last = ops[ops.length - 1]?.name
      const hasEq = (column: string, value: string) => ops.some(
        (op) => op.name === 'eq' && op.args[0] === column && op.args[1] === value,
      )
      if (table === 'profiles' && last === 'maybeSingle' && hasEq('id', 'user-1')) {
        return {
          data: {
            id: 'user-1',
            role: 'vendor',
            full_name: 'New Vendor',
            username: 'new-vendor',
            phone_e164: '+919876543210',
            phone_verified: true,
            phone_verified_at: '2026-01-01T00:00:00.000Z',
            theme_mode: 'system',
            selfie_required: false,
            approval_status: 'approved',
          },
          error: null,
        }
      }
      if (table === 'email_otp_challenges' && last === 'maybeSingle') {
        return { data: { id: EMAIL_CHALLENGE }, error: null }
      }
      if (table === 'profile_roles' && ops.some((op) => op.name === 'select')) {
        return { data: [{ role: 'vendor' }], error: null }
      }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/email/verify-otp').send({
      challengeId: EMAIL_CHALLENGE,
      email: 'new-vendor@example.com',
      otp: '123456',
    })

    expect(response.status).toBe(200)
    expect(response.body.user).toMatchObject({
      role: 'vendor',
      roles: ['vendor'],
      phoneVerified: true,
    })
  })

    it('requires the verified signup flow for an email OTP with no existing account', async () => {
      mocks.rpc.mockImplementation(async (procedure: string) => {
        if (procedure === 'consume_email_otp_attempt') {
          return { data: [{ otp_hash: hashOtp('123456'), purpose: 'signup', user_id: null }], error: null }
        }
        if (procedure === 'consume_guest_otp_attempt' || procedure === 'consume_user_phone_otp_attempt') {
          return { data: [{ otp_hash: hashOtp('654321') }], error: null }
        }
        return { data: null, error: null }
      })
      mocks.respond.mockImplementation((table, ops) => {
        const last = ops[ops.length - 1]?.name
        const hasEq = (column: string, value: string) => ops.some(
          (op) => op.name === 'eq' && op.args[0] === column && op.args[1] === value,
        )
        if (table === 'profiles' && last === 'maybeSingle' && hasEq('phone_e164', '+919876543210')) {
          return { data: { id: 'another-user' }, error: null }
        }
        if (table === 'email_otp_challenges' && last === 'maybeSingle') {
          return { data: { id: EMAIL_CHALLENGE }, error: null }
        }
        return { data: null, error: null }
      })

      const response = await request(buildApp()).post('/email/verify-otp').send({
        challengeId: EMAIL_CHALLENGE,
        email: 'new@example.com',
        otp: '123456',
        name: 'New User',
        phone: PHONE,
        phoneChallengeId: CHALLENGE,
        phoneOtp: '654321',
      })

      expect(response.status).toBe(409)
      expect(response.body.code).toBe('SIGNUP_REQUIRED')
      expect(mocks.createUser).not.toHaveBeenCalled()
      expect(mocks.rpc).not.toHaveBeenCalledWith('consume_guest_otp_attempt', expect.anything())
    })

    it('rejects an already-verified phone only after the SMS challenge passes', async () => {
      mocks.rpc.mockImplementation(async (procedure: string) => {
        if (procedure === 'consume_email_otp_attempt') {
          return { data: [{ otp_hash: hashOtp('123456'), purpose: 'signup', user_id: 'user-1' }], error: null }
        }
        if (procedure === 'consume_guest_otp_attempt' || procedure === 'consume_user_phone_otp_attempt') {
          return { data: [{ otp_hash: hashOtp('654321') }], error: null }
        }
        return { data: null, error: null }
      })
      mocks.respond.mockImplementation((table, ops) => {
        const last = ops[ops.length - 1]?.name
        const hasEq = (column: string, value: string) => ops.some(
          (op) => op.name === 'eq' && op.args[0] === column && op.args[1] === value,
        )
        if (table === 'profiles' && last === 'maybeSingle' && hasEq('id', 'user-1')) {
          return {
            data: {
              id: 'user-1',
              role: 'customer',
              full_name: 'New User',
              username: 'new',
              phone_e164: null,
              theme_mode: null,
              selfie_required: false,
              approval_status: 'approved',
            },
            error: null,
          }
        }
        if (table === 'profiles' && last === 'maybeSingle' && hasEq('phone_e164', '+919876543210')) {
          return { data: { id: 'another-user' }, error: null }
        }
        if (table === 'email_otp_challenges' && last === 'maybeSingle') {
          return { data: { id: EMAIL_CHALLENGE }, error: null }
        }
        return { data: null, error: null }
      })

      const response = await request(buildApp()).post('/email/verify-otp').send({
        challengeId: EMAIL_CHALLENGE,
        email: 'new@example.com',
        otp: '123456',
        phone: PHONE,
        phoneChallengeId: CHALLENGE,
        phoneOtp: '654321',
      })

      expect(response.status).toBe(409)
      expect(response.body.error).toBe('This mobile number is already registered. Try signing in instead.')
      expect(mocks.createUser).not.toHaveBeenCalled()
      expect(mocks.rpc).toHaveBeenCalledWith(
        'consume_user_phone_otp_attempt',
        expect.objectContaining({ p_phone: '+919876543210', p_challenge_id: CHALLENGE }),
      )
    })

    it('marks the profile phone verified only after the SMS challenge passes', async () => {
      mocks.rpc.mockImplementation(async (procedure: string) => {
        if (procedure === 'consume_email_otp_attempt') {
          return { data: [{ otp_hash: hashOtp('123456'), purpose: 'signup', user_id: 'user-1' }], error: null }
        }
        if (procedure === 'consume_guest_otp_attempt' || procedure === 'consume_user_phone_otp_attempt') {
          return { data: [{ otp_hash: hashOtp('654321') }], error: null }
        }
        return { data: null, error: null }
      })
      mocks.respond.mockImplementation((table, ops) => {
        const last = ops[ops.length - 1]?.name
        const hasEq = (column: string, value: string) => ops.some(
          (op) => op.name === 'eq' && op.args[0] === column && op.args[1] === value,
        )
        if (table === 'profiles' && last === 'maybeSingle' && hasEq('id', 'user-1')) {
          return {
            data: {
              id: 'user-1',
              role: 'customer',
              full_name: 'New User',
              username: 'new',
              phone_e164: null,
              theme_mode: null,
              selfie_required: false,
              approval_status: 'approved',
            },
            error: null,
          }
        }
        if (table === 'profiles' && last === 'maybeSingle' && hasEq('phone_e164', '+919876543210')) {
          return { data: null, error: null }
        }
        if (last === 'maybeSingle' && table === 'email_otp_challenges') {
          return { data: { id: EMAIL_CHALLENGE }, error: null }
        }
        if (last === 'maybeSingle' && table === 'guest_otp_challenges') {
          return { data: { id: CHALLENGE }, error: null }
        }
        return { data: null, error: null }
      })

      const response = await request(buildApp()).post('/email/verify-otp').send({
        challengeId: EMAIL_CHALLENGE,
        email: 'new@example.com',
        otp: '123456',
        phone: PHONE,
        phoneChallengeId: CHALLENGE,
        phoneOtp: '654321',
      })

      expect(response.status).toBe(200)
      expect(mocks.respond).toHaveBeenCalledWith(
        'profiles',
        expect.arrayContaining([
          expect.objectContaining({
            name: 'update',
            args: [expect.objectContaining({
              phone_e164: '+919876543210',
              phone_verified_at: expect.any(String),
            })],
          }),
        ]),
      )
  })
})

describe('POST /guest/request-otp', () => {
  it('creates a guest challenge and queues the OTP through Combirds WhatsApp', async () => {
    mocks.sendTemplateWhatsApp.mockResolvedValue({ queued: true, provider: 'combirds-whatsapp', requestId: 'guest-otp-1' })
    const response = await request(buildApp()).post('/guest/request-otp').send({ phone: PHONE })
    expect(response.status).toBe(202)
    expect(response.body).toMatchObject({ challengeId: CHALLENGE, channel: 'whatsapp', expiresInSeconds: 600 })
    expect(mocks.sendTemplateWhatsApp).toHaveBeenCalledWith('booking_verification_otp', '+919876543210', expect.objectContaining({ otp: expect.any(String) }))
  })

  it('falls back to SMS with the same code when Combirds rejects a send', async () => {
    mocks.sendTemplateSms.mockResolvedValue({ queued: true, provider: 'msg91', requestId: 'sms-1' })
    const response = await request(buildApp()).post('/phone/request-otp').send({ phone: PHONE })
    expect(response.status).toBe(202)
    expect(response.body).toMatchObject({ challengeId: CHALLENGE, channel: 'sms' })
    expect(mocks.sendTemplateWhatsApp).toHaveBeenCalledTimes(1)
    expect(mocks.sendTemplateSms).toHaveBeenCalledWith(
      'user_registration_otp',
      '+919876543210',
      mocks.sendTemplateWhatsApp.mock.calls[0]?.[2],
    )
  })

  it('allows disabling WhatsApp-to-SMS fallback with the feature flag', async () => {
    config.featureFlags.otp_sms_fallback_enabled = false
    const response = await request(buildApp()).post('/phone/request-otp').send({ phone: PHONE })
    expect(response.status).toBe(503)
    expect(mocks.sendTemplateWhatsApp).toHaveBeenCalledTimes(1)
    expect(mocks.sendTemplateSms).not.toHaveBeenCalled()
  })

  it('does not send duplicates when the same phone retries inside the cooldown', async () => {
    const now = new Date()
    mocks.recentPhoneChallenge = {
      id: CHALLENGE,
      delivery_channel: 'whatsapp',
      created_at: new Date(now.getTime() - 5_000).toISOString(),
      expires_at: new Date(now.getTime() + 595_000).toISOString(),
    }
    const response = await request(buildApp()).post('/phone/request-otp').send({ phone: PHONE })
    expect(response.status).toBe(202)
    expect(response.body).toMatchObject({ challengeId: CHALLENGE, channel: 'whatsapp' })
    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
    expect(mocks.sendTemplateSms).not.toHaveBeenCalled()
  })

  it('keeps the phone-only behavior: 503 when both providers fail and no email is given', async () => {
    const response = await request(buildApp()).post('/guest/request-otp').send({ phone: PHONE })
    expect(response.status).toBe(503)
    expect(response.body.error).toBe('OTP delivery failed.')
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('sends an email code when SMS is off and an email is given', async () => {
    const response = await request(buildApp()).post('/guest/request-otp').send({ phone: PHONE, email: 'guest@example.com' })
    expect(response.status).toBe(202)
    expect(response.body).toMatchObject({ challengeId: null, phoneOtpSent: false, phoneOtpChannel: null, emailChallengeId: EMAIL_CHALLENGE, emailOtpSent: true })
    expect(mocks.sendEmail).toHaveBeenCalledWith('guest@example.com', expect.any(String), expect.any(String))
  })

  it('returns both challenges when SMS and email both go out', async () => {
    mocks.sendTemplateWhatsApp.mockResolvedValue({ queued: true, provider: 'combirds-whatsapp', requestId: 'req-2' })
    const response = await request(buildApp()).post('/guest/request-otp').send({ phone: PHONE, email: 'guest@example.com' })
    expect(response.status).toBe(202)
    expect(response.body).toMatchObject({ challengeId: CHALLENGE, phoneOtpSent: true, phoneOtpChannel: 'whatsapp', emailChallengeId: EMAIL_CHALLENGE, emailOtpSent: true })
  })

  it('returns 503 when neither channel can send', async () => {
    mocks.isEmailConfigured.mockReturnValue(false)
    const response = await request(buildApp()).post('/guest/request-otp').send({ phone: PHONE, email: 'guest@example.com' })
    expect(response.status).toBe(503)
  })
})

describe('POST /booking/email-fallback', () => {
  it('sends a booking code to the authenticated user email', async () => {
    mocks.authUser.email = 'registered@example.com'
    const response = await request(buildApp())
      .post('/booking/email-fallback')
      .send({ phone: PHONE })

    expect(response.status).toBe(202)
    expect(response.body).toMatchObject({
      emailChallengeId: EMAIL_CHALLENGE,
      emailOtpSent: true,
    })
    expect(mocks.sendEmail).toHaveBeenCalledWith(
      'registered@example.com',
      expect.any(String),
      expect.any(String),
    )
  })

  it('does not send email fallback to a guest account', async () => {
    mocks.authUser.email = 'guest-123@guest.urbantanker.local'
    const response = await request(buildApp())
      .post('/booking/email-fallback')
      .send({ phone: PHONE })

    expect(response.status).toBe(403)
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })
})

describe('POST /guest/verify-phone (booking, signed in)', () => {
  it('accepts the booking email code alone', async () => {
    mocks.rpc.mockResolvedValue({ data: [{ otp_hash: hashOtp('123456'), purpose: 'booking', user_id: null }], error: null })
    const response = await request(buildApp()).post('/guest/verify-phone').send({
      phone: PHONE,
      email: 'guest@example.com',
      emailChallengeId: EMAIL_CHALLENGE,
      emailOtp: '123456',
    })
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ verified: true })
  })

  it('rejects a wrong email code', async () => {
    mocks.rpc.mockResolvedValue({ data: [{ otp_hash: hashOtp('123456'), purpose: 'booking', user_id: null }], error: null })
    const response = await request(buildApp()).post('/guest/verify-phone').send({
      phone: PHONE,
      email: 'guest@example.com',
      emailChallengeId: EMAIL_CHALLENGE,
      emailOtp: '654321',
    })
    expect(response.status).toBe(400)
    expect(response.body.error).toBe('The verification code is incorrect.')
  })

  it('requires a code from either channel', async () => {
    const response = await request(buildApp()).post('/guest/verify-phone').send({ phone: PHONE })
    expect(response.status).toBe(400)
  })
})

describe('POST /guest/verify-otp', () => {
  it('signs into the existing customer account when the verified phone is already registered', async () => {
    const profile = {
      id: 'existing-customer',
      role: 'customer',
      full_name: 'Existing Customer',
      username: 'customer-one',
      phone_e164: '+919876543210',
      phone_verified: true,
      phone_verified_at: '2026-01-01T00:00:00.000Z',
      theme_mode: 'dark',
      selfie_required: false,
    }
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'consume_guest_otp_attempt') return { data: [{ otp_hash: hashOtp('123456') }], error: null }
      return { data: null, error: null }
    })
    mocks.respond.mockImplementation((table, ops) => {
      const last = ops[ops.length - 1]?.name
      if (table === 'guest_otp_challenges' && last === 'maybeSingle') return { data: { id: CHALLENGE }, error: null }
      if (table === 'profiles' && last === 'maybeSingle') return { data: profile, error: null }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/guest/verify-otp').send({
      challengeId: CHALLENGE,
      phone: PHONE,
      otp: '123456',
      name: 'Existing Customer',
    })

    expect(response.status).toBe(200)
    expect(response.body.user).toMatchObject({ id: 'existing-customer', username: 'customer-one', name: 'Existing Customer', role: 'customer' })
    expect(response.body.accessToken).toBe('access-token')
    expect(mocks.createUser).not.toHaveBeenCalled()
    expect(mocks.getUserById).toHaveBeenCalledWith('existing-customer')
    expect(mocks.generateLink).toHaveBeenCalledWith({ type: 'magiclink', email: 'member@example.com' })
    expect(mocks.verifyOtp).toHaveBeenCalledWith({ token_hash: 'magic-token', type: 'magiclink' })
  })

  it('stores a verified booking email for an existing guest account', async () => {
    const profile = {
      id: 'existing-guest',
      role: 'customer',
      full_name: 'Guest Customer',
      username: 'guest_9876543210',
      phone_e164: '+919876543210',
      phone_verified: true,
      phone_verified_at: '2026-01-01T00:00:00.000Z',
      theme_mode: null,
      selfie_required: false,
    }
    mocks.getUserById.mockResolvedValue({
      data: { user: { email: 'guest-9876543210@guest.urbantanker.local', app_metadata: { role: 'customer' } } },
      error: null,
    })
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === 'consume_guest_otp_attempt') return { data: [{ otp_hash: hashOtp('123456') }], error: null }
      if (procedure === 'consume_email_otp_attempt') return { data: [{ otp_hash: hashOtp('654321'), purpose: 'booking', user_id: null }], error: null }
      return { data: null, error: null }
    })
    mocks.respond.mockImplementation((table, ops) => {
      const last = ops[ops.length - 1]?.name
      if (table === 'guest_otp_challenges' && last === 'maybeSingle') return { data: { id: CHALLENGE }, error: null }
      if (table === 'email_otp_challenges' && last === 'maybeSingle') return { data: { id: EMAIL_CHALLENGE }, error: null }
      if (table === 'profiles' && last === 'maybeSingle') return { data: profile, error: null }
      return { data: null, error: null }
    })

    const response = await request(buildApp()).post('/guest/verify-otp').send({
      challengeId: CHALLENGE,
      phone: PHONE,
      otp: '123456',
      email: 'guest@example.com',
      emailChallengeId: EMAIL_CHALLENGE,
      emailOtp: '654321',
    })

    expect(response.status).toBe(200)
    expect(mocks.updateUserById).toHaveBeenCalledWith('existing-guest', {
      app_metadata: { role: 'customer', booking_email: 'guest@example.com' },
    })
  })

  it('signs in a guest with the email code alone when SMS is off', async () => {
    mocks.rpc.mockResolvedValue({ data: [{ otp_hash: hashOtp('123456'), purpose: 'booking', user_id: null }], error: null })
    const response = await request(buildApp()).post('/guest/verify-otp').send({
      phone: PHONE,
      email: 'guest@example.com',
      emailChallengeId: EMAIL_CHALLENGE,
      emailOtp: '123456',
    })
    expect(response.status).toBe(200)
    expect(response.body.accessToken).toBe('access-token')
    expect(mocks.rpc).toHaveBeenCalledWith('consume_email_otp_attempt', expect.objectContaining({ p_purposes: ['booking'], p_email: 'guest@example.com' }))
    expect(mocks.createUser).toHaveBeenCalledWith(expect.objectContaining({
      app_metadata: { role: 'customer', booking_email: 'guest@example.com' },
    }))
  })

  it('rejects a wrong email code', async () => {
    mocks.rpc.mockResolvedValue({ data: [{ otp_hash: hashOtp('123456'), purpose: 'booking', user_id: null }], error: null })
    const response = await request(buildApp()).post('/guest/verify-otp').send({
      phone: PHONE,
      email: 'guest@example.com',
      emailChallengeId: EMAIL_CHALLENGE,
      emailOtp: '654321',
    })
    expect(response.status).toBe(400)
    expect(response.body.error).toBe('The verification code is incorrect.')
    expect(mocks.createUser).not.toHaveBeenCalled()
  })

  it('requires at least one challenge', async () => {
    const response = await request(buildApp()).post('/guest/verify-otp').send({ phone: PHONE, otp: '123456' })
    expect(response.status).toBe(400)
  })

  it('requires the email address with an email challenge', async () => {
    const response = await request(buildApp()).post('/guest/verify-otp').send({ phone: PHONE, emailChallengeId: EMAIL_CHALLENGE, emailOtp: '123456' })
    expect(response.status).toBe(400)
    expect(response.body.error).toBe('Enter the verification code sent to your email.')
  })
})
