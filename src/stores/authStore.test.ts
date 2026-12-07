import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { persistedAuthState, updateStoredUserProfile, useAuthStore } from './authStore'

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

  it('persists only the minimal user hint and never the access token', () => {
    const stored = persistedAuthState({
      user: {
        id: 'customer-1',
        username: 'customer@example.com',
        name: 'Customer Name',
        email: 'customer@example.com',
        phone: '9876543210',
        role: 'customer',
      },
      userHint: null,
    })

    expect(stored).toEqual({ userHint: { id: 'customer-1', role: 'customer' } })
    expect(JSON.stringify(stored)).not.toContain('Customer Name')
    expect(JSON.stringify(stored)).not.toContain('access-token-secret')
  })
})
