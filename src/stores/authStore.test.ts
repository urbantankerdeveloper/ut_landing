import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { updateStoredUserProfile, useAuthStore } from './authStore'

describe('updateStoredUserProfile', () => {
  beforeEach(() => {
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('sessionStorage', { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() })
    useAuthStore.setState({
      user: {
        id: 'customer-1',
        username: 'customer',
        name: 'Old name',
        email: 'old@example.com',
        phone: '9876543210',
        role: 'customer',
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('web role switch session state', () => {
    beforeEach(() => {
      vi.stubGlobal('window', globalThis)
      vi.stubGlobal('sessionStorage', { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() })
    })

    afterEach(() => vi.unstubAllGlobals())

    it('keeps the normal admin token separately while switched', () => {
      useAuthStore.setState({
        user: { id: 'admin-1', username: 'admin', name: 'Admin', role: 'admin' },
        accessToken: 'normal-admin-token',
        normalAccessToken: null,
        switched: false,
      })

      useAuthStore.getState().setSwitchedSession({
        accessToken: 'role-view-token',
        switchId: 'switch-1',
        activeRole: 'customer',
        expiresAt: '2026-12-01T18:30:00.000Z',
      })

      expect(useAuthStore.getState()).toMatchObject({
        accessToken: 'role-view-token',
        normalAccessToken: 'normal-admin-token',
        switched: true,
        switchId: 'switch-1',
        activeRole: 'customer',
      })
    })

    it('restores the normal token and never persists switched state as the only cold-start session', () => {
      useAuthStore.setState({
        accessToken: 'role-view-token',
        normalAccessToken: 'normal-admin-token',
        switched: true,
        switchId: 'switch-1',
        activeRole: 'dispatcher',
        switchedExpiresAt: '2026-12-01T18:30:00.000Z',
      })

      expect(useAuthStore.getState().stopSwitchedSession()).toBe('normal-admin-token')
      expect(useAuthStore.getState()).toMatchObject({
        accessToken: 'normal-admin-token',
        normalAccessToken: null,
        switched: false,
        switchId: null,
        activeRole: 'admin',
        switchedExpiresAt: null,
      })
    })
  })

  it('updates the stored user with the saved profile without losing other user fields', () => {
    updateStoredUserProfile({
      name: 'New name',
      email: 'new@example.com',
      phone: '9123456780',
      phoneVerified: true,
    })

    expect(useAuthStore.getState().user).toMatchObject({
      id: 'customer-1',
      username: 'customer',
      name: 'New name',
      email: 'new@example.com',
      phone: '9123456780',
      phoneVerified: true,
      role: 'customer',
    })
  })

  it('does nothing when there is no signed-in user', () => {
    useAuthStore.setState({ user: null })

    expect(() => updateStoredUserProfile({
      name: 'New name',
      email: 'new@example.com',
      phone: '9123456780',
    })).not.toThrow()
    expect(useAuthStore.getState().user).toBeNull()
  })
})
