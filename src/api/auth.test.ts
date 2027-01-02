import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authApi, normalizeAuthUser, toApiAuthRole } from './auth'
import { useAuthStore } from '../stores/authStore'
import { roleFromPath, screenPath, workspaceScreen } from '../routing/paths'

describe('authentication roles', () => {
  beforeEach(() => {
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('sessionStorage', { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() })
    vi.stubGlobal('fetch', vi.fn())
    useAuthStore.setState({ user: null, accessToken: 'test-token' })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('normalizes the API driver role to the Delivery Partner workspace role', () => {
    const user = normalizeAuthUser({
      id: 'driver-1',
      phone: '9876543210',
      name: 'Delivery Partner',
      role: 'driver',
      roles: ['customer', 'driver'],
      adminRole: null,
    })

    expect(user).toMatchObject({
      username: '9876543210',
      role: 'deliveryPartner',
      roles: ['customer', 'deliveryPartner'],
      adminRole: null,
    })
    expect(toApiAuthRole('deliveryPartner')).toBe('driver')
    expect(workspaceScreen(user.role)).toBe('deliveryPartner-workspace')
    expect(screenPath('deliveryPartner-workspace')).toBe('/workspace/delivery-partner')
    expect(roleFromPath('/workspace/delivery-partner')).toBe('deliveryPartner')
  })

  it('adds and selects Delivery Partner using the backend driver role', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ roles: ['customer', 'driver'] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        user: { id: 'driver-1', username: 'delivery', name: 'Delivery Partner', role: 'driver', roles: ['customer', 'driver'] },
      }), { status: 200 }))

    await expect(authApi.addRole('deliveryPartner')).resolves.toEqual({ roles: ['customer', 'driver'] })
    await expect(authApi.selectRole('deliveryPartner')).resolves.toMatchObject({
      user: { role: 'deliveryPartner', roles: ['customer', 'deliveryPartner'] },
    })
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ role: 'driver' })
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/auth/roles')
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ role: 'driver' })
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/auth/select-role')
  })

  it('requests both signup codes and submits them with the selected account role', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ challengeId: 'phone-challenge', channel: 'sms', expiresInSeconds: 600, resendAfterSeconds: 30 }), { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ challengeId: 'email-challenge', expiresInSeconds: 600, resendAfterSeconds: 30 }), { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        accessToken: 'access',
        user: { id: 'user-1', name: 'A Driver', role: 'driver', roles: ['driver'] },
      }), { status: 201 }))

    await expect(authApi.requestSignupPhoneCode('9876543210')).resolves.toMatchObject({ challengeId: 'phone-challenge' })
    await expect(authApi.requestSignupEmailCode('driver@example.com')).resolves.toMatchObject({ challengeId: 'email-challenge' })
    await expect(authApi.signup({
      name: 'A Driver',
      phone: '9876543210',
      email: 'driver@example.com',
      password: 'password8',
      role: 'driver',
      phoneChallengeId: 'phone-challenge',
      phoneOtp: '123456',
      emailChallengeId: 'email-challenge',
      emailOtp: '654321',
    })).resolves.toMatchObject({ accessToken: 'access' })

    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/auth/phone/request-otp')
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ phone: '9876543210' })
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/auth/email/signup/request-otp')
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ email: 'driver@example.com' })
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain('/auth/signup')
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toMatchObject({
      role: 'driver',
      phoneOtp: '123456',
      emailOtp: '654321',
    })
  })
})
