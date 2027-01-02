import { googleMapsApiKey } from '../constants/env'
import { loadGoogleMapsApi } from '../utils/googleMapsApi'
import type { MapPoint } from '../utils/mapCoordinates'

export type DeliveryLocationLookup = { address: string; isInChennai: boolean }

export function isChennaiDeliveryPoint(point: MapPoint) {
  return point.lat >= 12.75 &&
    point.lat <= 13.35 &&
    point.lng >= 79.85 &&
    point.lng <= 80.45
}

export function isChennaiDeliveryAddress(value: string) {
  return value.split(',').some((part) => /^\s*(?:greater\s+)?chennai(?:\s+(?:city|district|metropolitan(?:\s+area)?))?(?:\s+\d{6})?\s*$/i.test(part))
}

const LOOKUP_CACHE_LIMIT = 50
const lookupCache = new Map<string, DeliveryLocationLookup>()

function cacheLookup(key: string, result: DeliveryLocationLookup) {
  if (lookupCache.size >= LOOKUP_CACHE_LIMIT) lookupCache.delete(lookupCache.keys().next().value as string)
  lookupCache.set(key, result)
  return result
}

function selectedDeliveryArea(point: MapPoint) {
  return `Selected delivery area (${point.lat.toFixed(5)}, ${point.lng.toFixed(5)})`
}

function reportGoogleMapsAuthFailure(reason: unknown) {
  console.warn(JSON.stringify({
    event: 'location.google_maps_auth_failed',
    error: reason instanceof Error ? reason.message : 'Unknown error',
  }))
}

async function fetchGoogleLookup(point: MapPoint): Promise<DeliveryLocationLookup> {
  if (!googleMapsApiKey.trim()) throw new Error('Google Maps is not configured for address lookup.')
  await loadGoogleMapsApi(googleMapsApiKey, reportGoogleMapsAuthFailure)
  const results = await new Promise<google.maps.GeocoderResult[]>((resolve, reject) => {
    new google.maps.Geocoder().geocode({ location: point }, (response, status) => {
      if (status !== google.maps.GeocoderStatus.OK) {
        reject(new Error(`Google address lookup failed: ${status}`))
        return
      }
      resolve(response ?? [])
    })
  })
  const result = results[0]
  if (!result?.formatted_address) throw new Error('No address was found for this location.')
  return {
    address: result.formatted_address,
    isInChennai: isChennaiDeliveryAddress(result.formatted_address),
  }
}

export function lookupDeliveryPoint(point: MapPoint, useGoogle = true): Promise<DeliveryLocationLookup> {
  const key = `${useGoogle ? 'google' : 'disabled'}:${point.lat.toFixed(5)},${point.lng.toFixed(5)}`
  const cached = lookupCache.get(key)
  if (cached) return Promise.resolve(cached)

  if (!useGoogle) {
    return Promise.resolve(cacheLookup(key, {
      address: selectedDeliveryArea(point),
      isInChennai: isChennaiDeliveryPoint(point),
    }))
  }

  return fetchGoogleLookup(point).then((result) => cacheLookup(key, result))
}

export async function reverseGeocodeDeliveryAddress(point: MapPoint, useGoogle = true) {
  return (await lookupDeliveryPoint(point, useGoogle)).address
}
