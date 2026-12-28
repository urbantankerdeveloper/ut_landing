import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  jwtVerify: vi.fn(),
}))

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  decodeJwt: vi.fn(() => ({})),
  jwtVerify: (...args: unknown[]) => mocks.jwtVerify(...args),
}))
vi.mock('../config.js', () => ({
  config: {
    SUPABASE_URL: 'https://example.supabase.co',
    featureFlags: { AUTH_LOCAL_JWT_VERIFY: true, AUTH_PROFILE_CACHE: false },
  },
}))
vi.mock('../supabase.js', () => ({
  supabase: { auth: { getUser: vi.fn(async () => ({ data: { user: null }, error: null })) } },
}))
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), success: vi.fn(), debug: vi.fn() },
}))
vi.mock('../services/authCache.js', () => ({
  getCachedAuthProfile: vi.fn(),
}))

import { requireAdminScope, requireRole, resolveAuthenticatedUser, type AdminAccessScope } from './auth.js'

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
    requireRole(...allowed)({ profile: { role, admin_role: role === 'admin' ? 'operations' : null } } as never, res as never, next)
    if (expected === 200) expect(next).toHaveBeenCalledOnce()
    else expect(res.status).toHaveBeenCalledWith(403)
  })

  it('does not grant an unassigned public admin access to admin-only routes', () => {
    const next = vi.fn()
    const res = response()
    requireRole('admin')({ profile: { role: 'admin', admin_role: null } } as never, res as never, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(403)
  })

  describe('admin role permission boundaries', () => {
    const permissions: Array<[string, AdminAccessScope, boolean, boolean, boolean]> = [
      ['super_admin', 'operations', false, true, true],
      ['operations', 'operations', false, true, false],
      ['finance', 'operations', false, false, true],
      ['finance', 'finance', false, true, true],
      ['operations', 'finance', false, false, false],
      ['super_admin', 'super_admin', false, true, true],
      ['super_admin', 'dashboard', false, false, false],
      ['operations', 'super_admin', false, false, false],
      ['super_admin', 'dashboard', true, false, true],
      ['finance', 'dashboard', false, false, false],
    ]

    it.each(permissions)('%s access to %s scope (inactive: %s, MFA: %s) is %s', (admin_role, scope, inactive, allowed, mfaVerified) => {
      const next = vi.fn()
      const res = response()
      requireAdminScope(scope)({
        profile: { role: 'admin', admin_role, is_active: inactive ? false : true },
        adminMfaVerified: mfaVerified,
      } as never, res as never, next)
      if (allowed) expect(next).toHaveBeenCalledOnce()
      else expect(res.status).toHaveBeenCalledWith(403)
    })

    it('keeps legacy dispatcher access limited to operations routes', () => {
      const next = vi.fn()
      requireAdminScope('operations')({
        profile: { role: 'dispatcher' },
      } as never, response() as never, next)
      expect(next).toHaveBeenCalledOnce()
    })
  })
})

describe('JWT verification', () => {
  it('requires issuer, audience and exp claims during local verification', async () => {
    mocks.jwtVerify.mockResolvedValue({
      payload: {
        sub: 'user-1',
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
        requiredClaims: ['sub', 'exp', 'aud', 'iss'],
      }),
    )
  })
})
