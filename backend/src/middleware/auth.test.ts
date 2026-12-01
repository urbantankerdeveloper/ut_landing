import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  jwtVerify: vi.fn(),
  from: vi.fn(),
  profile: null as Record<string, unknown> | null,
}))

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: (...args: unknown[]) => mocks.jwtVerify(...args),
}))
vi.mock('../config.js', () => ({
  config: {
    SUPABASE_URL: 'https://example.supabase.co',
    featureFlags: { AUTH_LOCAL_JWT_VERIFY: true, AUTH_PROFILE_CACHE: false },
  },
}))
vi.mock('../supabase.js', () => ({
  supabase: {
    from: (...args: unknown[]) => mocks.from(...args),
    auth: { getUser: vi.fn(async () => ({ data: { user: null }, error: null })) },
  },
}))
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), success: vi.fn(), debug: vi.fn() },
}))
vi.mock('../services/authCache.js', () => ({
  getCachedAuthProfile: vi.fn(),
}))

import { requireAuth, requireRole, resolveAuthenticatedUser } from './auth.js'

function response() {
  return { status: vi.fn().mockReturnThis(), json: vi.fn() }
}

describe('protected route role boundaries', () => {
  it.each([
    ['customer', ['customer'], 200],
    ['vendor', ['vendor'], 200],
    ['admin', ['admin'], 200],
    ['dispatcher', ['admin', 'dispatcher'], 200],
    ['customer-to-admin', ['admin'], 403],
    ['vendor-to-customer', ['customer'], 403],
    ['dispatcher-to-vendor', ['vendor'], 403],
  ])('%s role access returns the expected result', (role, allowed, expected) => {
    const next = vi.fn()
    const res = response()
    requireRole(...allowed)({ profile: { role } } as never, res as never, next)
    if (expected === 200) expect(next).toHaveBeenCalledOnce()
    else expect(res.status).toHaveBeenCalledWith(403)
  })
})

describe('JWT verification', () => {
  it('requires issuer, audience, issued-at, and expiry claims during local verification', async () => {
    mocks.jwtVerify.mockResolvedValue({
      payload: {
        sub: 'user-1',
        iat: 1_700_000_000,
        exp: 4102444800,
        aud: 'authenticated',
        iss: 'https://example.supabase.co/auth/v1',
        role: 'authenticated',
      },
    })

    const result = await resolveAuthenticatedUser('valid-token')

    expect(result.user?.id).toBe('user-1')
    expect(mocks.jwtVerify).toHaveBeenCalledWith(
      'valid-token',
      expect.anything(),
      expect.objectContaining({
        issuer: 'https://example.supabase.co/auth/v1',
        audience: 'authenticated',
        requiredClaims: ['sub', 'iat', 'exp', 'aud', 'iss'],
      }),
    )
  })

  it('rejects a JWT issued before the profile session revocation timestamp', async () => {
    mocks.profile = {
      id: 'user-1',
      role: 'customer',
      full_name: 'Customer',
      is_active: true,
      approval_status: 'approved',
      admin_approval_status: null,
      auth_tokens_revoked_before: new Date(1_800_000_000 * 1000).toISOString(),
    }
    mocks.from.mockReturnValue({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: mocks.profile, error: null }) }),
      }),
    })
    mocks.jwtVerify.mockResolvedValue({
      payload: {
        sub: 'user-1',
        iat: 1_700_000_000,
        exp: 1_900_000_000,
        aud: 'authenticated',
        iss: 'https://example.supabase.co/auth/v1',
        role: 'authenticated',
      },
    })
    const req = {
      headers: { authorization: 'Bearer valid-token' },
      method: 'GET',
      originalUrl: '/api/customer/orders',
    }
    const res = response()
    const next = vi.fn()

    await requireAuth(req as never, res as never, next)

    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('blocks switched-mode mutations centrally while allowing the stop endpoint', async () => {
    const switched = {
      authUser: { id: 'admin-1' },
      profile: { id: 'admin-1', role: 'customer', full_name: 'Admin' },
      roleFeatureSession: { switched: true },
      method: 'POST',
      originalUrl: '/api/payment/razorpay/order',
    }
    const res = response()
    const next = vi.fn()
    await requireAuth(switched as never, res as never, next)
    expect(res.status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()

    const stop = { ...switched, originalUrl: '/api/admin/role-switch/stop' }
    await requireAuth(stop as never, response() as never, next)
    expect(next).toHaveBeenCalledOnce()
  })
})
