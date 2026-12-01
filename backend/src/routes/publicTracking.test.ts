import { describe, expect, it } from 'vitest'
import { isPublicTrackingAvailable, publicCoordinate, publicDriverName } from './publicTracking.js'

describe('publicTrackingAvailability', () => {
  it('expires delivered and cancelled links immediately', () => {
    expect(isPublicTrackingAvailable('delivered', '2099-01-01T00:00:00.000Z')).toBe(false)
    expect(isPublicTrackingAvailable('cancelled', '2099-01-01T00:00:00.000Z')).toBe(false)
  })

  it('allows active bookings only before token expiry', () => {
    expect(isPublicTrackingAvailable('en_route', '2099-01-01T00:00:00.000Z', Date.parse('2026-01-01T00:00:00.000Z'))).toBe(true)
    expect(isPublicTrackingAvailable('en_route', '2026-01-01T00:00:00.000Z', Date.parse('2026-01-01T00:00:01.000Z'))).toBe(false)
  })
})

describe('publicDriverName', () => {
  it('shows only the first name while the delivery is active', () => {
    expect(publicDriverName('en_route', 'Ramesh  Kumar')).toBe('Ramesh')
    expect(publicDriverName('accepted', 'Asha')).toBe('Asha')
  })

  it('hides the driver before assignment and after the delivery is closed', () => {
    expect(publicDriverName('pending_vendor', 'Ramesh Kumar')).toBeNull()
    expect(publicDriverName('delivered', 'Ramesh Kumar')).toBeNull()
    expect(publicDriverName('cancelled', 'Ramesh Kumar')).toBeNull()
  })
})

describe('publicCoordinate', () => {
  it('keeps full precision before arrival', () => {
    expect(publicCoordinate(13.0827123, 'en_route')).toBe(13.0827123)
  })

  it('rounds to about 110 m after arrival', () => {
    expect(publicCoordinate(13.0827123, 'arrived')).toBe(13.083)
    expect(publicCoordinate(80.2707456, 'delivered')).toBe(80.271)
  })

  it('coarsens registered driver pins in public tracking links', () => {
    expect(publicCoordinate(13.0827123, 'en_route', 'registered')).toBe(13.08)
    expect(publicCoordinate(80.2707456, 'en_route', 'registered')).toBe(80.27)
  })
})
