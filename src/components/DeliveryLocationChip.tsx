import { useCallback, useEffect, useRef, useState } from 'react'
import { LocateFixed } from 'lucide-react'
import { useFeatureFlags } from '../hooks/useFeatureFlags'
import { reverseGeocodeDeliveryAddress } from '../services/geocoding'
import { homeContent as c } from '../content/home'
import { lastThreeAddressComponents } from '../utils/addressPreview'
import { useNavigationStore } from '../stores/navigationStore'

export function DeliveryLocationChip() {
  const featureFlags = useFeatureFlags()
  const sessionLocation = useNavigationStore((state) => state.sessionDeliveryLocation)
  const setSessionLocation = useNavigationStore((state) => state.setSessionDeliveryLocation)
  const supportsGeolocation = typeof navigator !== 'undefined' && Boolean(navigator.geolocation)
  const geocodingEnabled = featureFlags.data?.address_geocoding_enabled === true
  const [locationLabel, setLocationLabel] = useState<string>(sessionLocation?.address ?? (supportsGeolocation ? c.location.locating : c.location.defaultLabel))
  const [locationState, setLocationState] = useState<'idle' | 'loading' | 'ready' | 'unavailable'>(sessionLocation ? 'ready' : supportsGeolocation ? 'loading' : 'idle')
  const autoLocationRequestStarted = useRef(Boolean(sessionLocation))
  const mounted = useRef(false)

  const requestLocation = useCallback(() => {
    navigator.geolocation.getCurrentPosition(async ({ coords }) => {
      const location = { latitude: coords.latitude, longitude: coords.longitude, address: '' }
      setSessionLocation(location)
      try {
        const address = await reverseGeocodeDeliveryAddress(
          { lat: coords.latitude, lng: coords.longitude },
          geocodingEnabled,
        )
        setSessionLocation({ ...location, address })
        if (mounted.current) {
          setLocationLabel(address)
          setLocationState('ready')
        }
      } catch (error) {
        setSessionLocation(location)
        if (mounted.current) {
          setLocationLabel(c.location.unableToDetermine)
          setLocationState('unavailable')
        }
        console.warn(JSON.stringify({ event: 'home.location_reverse_geocode_failed', error: error instanceof Error ? error.message : 'Unknown error' }))
      }
    }, () => {
      setSessionLocation(null)
      if (mounted.current) {
        setLocationLabel(c.location.unavailable)
        setLocationState('unavailable')
      }
    }, { enableHighAccuracy: false, timeout: 10_000, maximumAge: 60_000 })
  }, [geocodingEnabled, setSessionLocation])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (!supportsGeolocation || sessionLocation || autoLocationRequestStarted.current) return
    autoLocationRequestStarted.current = true
    requestLocation()
  }, [requestLocation, sessionLocation, supportsGeolocation])

  function detectLocation() {
    if (!supportsGeolocation || locationState === 'loading') return
    setLocationState('loading')
    setLocationLabel(c.location.locating)
    setSessionLocation(null)
    autoLocationRequestStarted.current = true
    requestLocation()
  }

  return (
    <button
      type="button"
      className={`location-chip ${locationState === 'unavailable' ? 'location-chip-unavailable' : ''}`}
      onClick={detectLocation}
      disabled={!supportsGeolocation || locationState === 'loading'}
      aria-live="polite"
      aria-busy={locationState === 'loading'}
    >
      <LocateFixed size={13} />
      <span>{locationState === 'ready' ? c.location.deliveringTo : locationState === 'loading' ? c.location.locatingLabel : supportsGeolocation ? c.location.useMyLocation : c.location.areaLabel}</span>
      <strong>{locationState === 'loading' ? c.location.locating : locationState === 'ready' ? lastThreeAddressComponents(locationLabel || c.location.unableToDetermine) : locationLabel}</strong>
    </button>
  )
}
