import { beforeEach, describe, expect, it, vi } from 'vitest'
import { trackEvent } from './analytics'
import { useAuthStore } from '../stores/authStore'

describe('trackEvent', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  let dispatchEvent: ReturnType<typeof vi.fn>
  beforeEach(() => {
    useAuthStore.setState({ user: null, accessToken: null })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })))
    vi.stubGlobal('sessionStorage', {
      getItem: vi.fn(),
      setItem: vi.fn(),
    })
    dispatchEvent = vi.fn()
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent,
      setTimeout,
      clearTimeout,
    })
    vi.stubGlobal('CustomEvent', class CustomEvent {
      type: string
      detail: unknown
      constructor(type: string, init: { detail: unknown }) {
        this.type = type
        this.detail = init.detail
      }
    })
  })

  it('dispatches a browser event and sends a bounded payload', async () => {
    trackEvent('booking.created', {
      service: 'water_tanker',
      capacity: 5000,
      bookingId: 'booking-private',
      email: 'person@example.test',
      latitude: 13.081,
      sessionId: 'session-private',
      omitted: undefined,
    })
    await Promise.resolve()
    expect(dispatchEvent).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/api\/analytics\/events$/), expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('"eventName":"booking.created"'),
    }))
    const body = JSON.parse(fetchMock.mock.calls[0][1].body) as { properties: Record<string, unknown> }
    expect(body.properties).toEqual({ service: 'water_tanker', capacity: 5000 })
    expect(JSON.stringify(dispatchEvent.mock.calls[0][0])).not.toContain('person@example.test')
  })

  it('only allows approved non-sensitive property names and values', () => {
    expect(sanitizeAnalyticsProperties({
      role: 'vendor',
      paymentMethod: 'wallet',
      locationDetected: true,
      phone: '5551234',
      coordinates: '13.1,80.2',
      service: 'Customer address',
      capacity: Number.POSITIVE_INFINITY,
    })).toEqual({
      role: 'vendor',
      paymentMethod: 'wallet',
      locationDetected: true,
    })
  })

  it('does not send analytics for test-only sessions', () => {
    useAuthStore.setState({
      user: {
        id: 'test-only-admin',
        username: 'admin@urbantanker.in',
        name: 'Test Admin',
        role: 'admin',
      },
    })

    trackEvent('auth.login', { role: 'admin' })

    expect(window.dispatchEvent).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
  })
})
