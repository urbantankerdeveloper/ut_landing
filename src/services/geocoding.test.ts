import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isChennaiDeliveryPoint, lookupDeliveryPoint } from './geocoding'

vi.mock('../constants/env', () => ({ googleMapsApiKey: 'test-key', googleMapsConfigured: true }))
vi.mock('../utils/googleMapsApi', () => ({
  loadGoogleMapsApi: vi.fn().mockResolvedValue(undefined),
  subscribeGoogleMapsAuthFailure: vi.fn(() => vi.fn()),
}))

describe('lookupDeliveryPoint', () => {
  beforeEach(() => {
    const geocode = vi.fn((_request, callback) => callback([
      { formatted_address: '12 Test Street, Chennai, Tamil Nadu, India' },
    ], 'OK'))
    vi.stubGlobal('google', {
      maps: {
        Geocoder: class {
          geocode = geocode
        },
        GeocoderStatus: { OK: 'OK' },
      },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('accepts a Chennai service point and rejects points outside the service bounds', () => {
    expect(isChennaiDeliveryPoint({ lat: 13.07727, lng: 80.28371 })).toBe(true)
    expect(isChennaiDeliveryPoint({ lat: 13.36, lng: 80.28371 })).toBe(false)
  })

  it('returns the full formatted address and recognizes Chennai with Google geocoding', async () => {
    const result = await lookupDeliveryPoint({ lat: 13.081, lng: 80.271 }, true)

    expect(result).toEqual({
      address: '12 Test Street, Chennai, Tamil Nadu, India',
      isInChennai: true,
    })
  })

  it('limits Nominatim requests to one per second globally', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('navigator', { language: 'en' })
    const requestStarts: number[] = []
    const fetchMock = vi.fn(() => {
      requestStarts.push(Date.now())
      return Promise.resolve(new Response(JSON.stringify({
        address: { city: 'Chennai', state: 'Tamil Nadu' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const first = lookupDeliveryPoint({ lat: 12.11111, lng: 80.11111 })
    await vi.advanceTimersByTimeAsync(500)
    await first
    const second = lookupDeliveryPoint({ lat: 12.22222, lng: 80.22222 })
    await vi.advanceTimersByTimeAsync(500)
    expect(fetchMock).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(500)
    await second
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(requestStarts[1] - requestStarts[0]).toBeGreaterThanOrEqual(1_000)
  })

  it('rounds coordinates for Nominatim and caches equivalent points', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('navigator', { language: 'en-US' })
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      display_name: 'Adyar, Chennai, Tamil Nadu',
      address: { suburb: 'Adyar', state: 'Tamil Nadu' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const request = lookupDeliveryPoint({ lat: 12.345678, lng: 80.123456 })

    await vi.advanceTimersByTimeAsync(4_000)
    await expect(request).resolves.toMatchObject({ address: 'Adyar, Tamil Nadu' })

    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    const params = new URL(url).searchParams
    expect(params.get('lat')).toBe('12.3457')
    expect(params.get('lon')).toBe('80.1235')
    expect(new Headers(options.headers).get('Accept-Language')).toBe('en-US')
    await expect(lookupDeliveryPoint({ lat: 12.34569, lng: 80.12349 })).resolves.toMatchObject({ address: 'Adyar, Tamil Nadu' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})
