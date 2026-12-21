import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isChennaiDeliveryPoint, lookupDeliveryPoint } from './geocoding'

vi.mock('../constants/env', () => ({ googleMapsApiKey: 'test-key', googleMapsConfigured: true }))
vi.mock('../utils/googleMapsApi', () => ({
  loadGoogleMapsApi: vi.fn().mockResolvedValue(undefined),
  subscribeGoogleMapsAuthFailure: vi.fn(() => vi.fn()),
}))

describe('lookupDeliveryPoint with Google geocoding', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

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

  it('falls back to OpenStreetMap when Google denies the geocoding request', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        address: { city: 'Chennai', state: 'Tamil Nadu' },
      }),
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('google', {
      maps: {
        Geocoder: class {
          geocode = vi.fn((_request, callback) => callback([], 'REQUEST_DENIED'))
        },
        GeocoderStatus: { OK: 'OK' },
      },
    })

    const lookup = lookupDeliveryPoint({ lat: 13.12345, lng: 80.12345 }, true)
    await new Promise((resolve) => setTimeout(resolve, 600))

    await expect(lookup).resolves.toEqual({
      address: 'Chennai, Tamil Nadu',
      isInChennai: true,
    })
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('nominatim.openstreetmap.org/reverse'),
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    )
  })
})
