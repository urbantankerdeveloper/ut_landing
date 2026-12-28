import { describe, expect, it } from 'vitest'
import { adminRegistrationKeyMatches, escapeIlike, hasRecoveryClaim, passwordWithinBcryptLimit, refreshTokenForClient, signupSchema } from './auth.js'
import { config } from '../config.js'

function jwtWith(payload: unknown) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature-placeholder`
}

describe('escapeIlike', () => {
  it('escapes LIKE wildcards and the escape character so a username matches literally', () => {
    expect(escapeIlike('a_b%c')).toBe('a\\_b\\%c')
    expect(escapeIlike('back\\slash')).toBe('back\\\\slash')
    expect(escapeIlike('plain.name')).toBe('plain.name')
  })
})

describe('passwordWithinBcryptLimit', () => {
  it('caps signup passwords at 72 bytes, not characters', () => {
    expect(passwordWithinBcryptLimit('a'.repeat(72))).toBe(true)
    expect(passwordWithinBcryptLimit('a'.repeat(73))).toBe(false)
    expect(passwordWithinBcryptLimit('é'.repeat(37))).toBe(false)
  })
})

describe('public signup validation', () => {
  const fields = {
    name: 'A User',
    phone: '9876543210',
    email: 'user@example.com',
    password: 'password123',
    phoneChallengeId: '11111111-1111-4111-8111-111111111111',
    phoneOtp: '123456',
    emailChallengeId: '22222222-2222-4222-8222-222222222222',
    emailOtp: '654321',
  }

  it.each(['customer', 'vendor', 'driver', 'admin'])('accepts the public %s role without role-specific details', (role) => {
    expect(signupSchema.safeParse({ ...fields, role }).success).toBe(true)
  })

  it('requires and normalizes the email, while allowing email verification to be deferred', () => {
    expect(signupSchema.parse({ ...fields, role: 'customer', email: ' User@Example.com ' }).email).toBe('user@example.com')
    expect(signupSchema.safeParse({ ...fields, role: 'customer', email: '' }).success).toBe(false)
    expect(signupSchema.safeParse({
      ...fields,
      role: 'customer',
      emailChallengeId: undefined,
      emailOtp: undefined,
    }).success).toBe(true)
    expect(signupSchema.safeParse({
      ...fields,
      role: 'customer',
      emailChallengeId: undefined,
    }).success).toBe(false)
    expect(signupSchema.safeParse({ ...fields, role: 'customer', phoneOtp: '123' }).success).toBe(false)
  })

  it('rejects invalid mobile numbers, short passwords, and non-public roles', () => {
    expect(signupSchema.safeParse({ ...fields, role: 'customer', phone: '987654321' }).success).toBe(false)
    expect(signupSchema.safeParse({ ...fields, role: 'customer', password: '1234567' }).success).toBe(false)
    expect(signupSchema.safeParse({ ...fields, role: 'dispatcher' }).success).toBe(false)
  })
})

describe('refreshTokenForClient', () => {
  it('returns the refresh token in the body only for the exact mobile platform header', () => {
    expect(refreshTokenForClient('mobile', 'rt')).toEqual({ refreshToken: 'rt' })
    expect(refreshTokenForClient('web', 'rt')).toEqual({})
    expect(refreshTokenForClient('Mobile', 'rt')).toEqual({})
    expect(refreshTokenForClient(undefined, 'rt')).toEqual({})
  })
})

describe('hasRecoveryClaim', () => {
  it('accepts a recovery amr entry', () => {
    expect(hasRecoveryClaim(jwtWith({ amr: [{ method: 'recovery', timestamp: 1 }] }))).toBe(true)
    expect(hasRecoveryClaim(jwtWith({ amr: ['recovery'] }))).toBe(true)
  })
  it('rejects password sessions, missing claims and malformed tokens', () => {
    expect(hasRecoveryClaim(jwtWith({ amr: [{ method: 'password', timestamp: 1 }] }))).toBe(false)
    expect(hasRecoveryClaim(jwtWith({ sub: 'user' }))).toBe(false)
    expect(hasRecoveryClaim('not-a-jwt')).toBe(false)
    expect(hasRecoveryClaim(`h.${Buffer.from('not json').toString('base64url')}.s`)).toBe(false)
  })
})

describe('admin registration key', () => {
  it('requires an exact configured key and rejects missing or wrong values', () => {
    config.ADMIN_REGISTRATION_KEY = 'admin-registration-test-key'
    expect(adminRegistrationKeyMatches('admin-registration-test-key')).toBe(true)
    expect(adminRegistrationKeyMatches('wrong-key')).toBe(false)
    expect(adminRegistrationKeyMatches(undefined)).toBe(false)
  })
})
