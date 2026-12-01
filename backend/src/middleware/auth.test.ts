import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  jwtVerify: vi.fn(),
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
  supabase: { auth: { getUser: vi.fn(async () => ({ data: { user: null }, error: null })) } },
}))
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), success: vi.fn(), debug: vi.fn() },
}))
vi.mock('../services/authCache.js', () => ({
  getCachedAuthProfile: vi.fn(),
}))

import { requireRole, resolveAuthenticatedUser } from './auth.js'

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
