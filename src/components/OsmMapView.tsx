import { useEffect, useMemo, useRef, useState } from 'react'
import { CircleMarker, MapContainer, Marker, Polyline, TileLayer, useMapEvents } from 'react-leaflet'
import { divIcon } from 'leaflet'
import type { LatLngBoundsExpression, Map as LeafletMap, Marker as LeafletMarker } from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { locationContent } from '../content/location'
import { osmTileUrl } from '../constants/env'
import { calculateBearing, type MapPoint } from '../utils/mapCoordinates'

type Props = {
  vehicle: MapPoint | null
  destination: MapPoint | null
  trail: MapPoint[]
  onMapClick?: (point: MapPoint) => void
  centerOnCurrentLocation?: boolean
}

const defaultCenter: MapPoint = { lat: 13.0827, lng: 80.2707 }

export default function OsmMapView({ vehicle, destination, trail, onMapClick, centerOnCurrentLocation = false }: Props) {
  const [hasPanned, setHasPanned] = useState(false)
  const [map, setMap] = useState<LeafletMap | null>(null)
  const [currentLocation, setCurrentLocation] = useState<MapPoint | null>(null)
  const followVehicleRef = useRef(true)
  const hasPannedRef = useRef(false)
  const vehicleRef = useRef(vehicle)
  const destinationRef = useRef(destination)
  const initialCenter = vehicle ?? destination ?? currentLocation ?? defaultCenter

  function stopFollowing() {
    followVehicleRef.current = false
    hasPannedRef.current = true
    setHasPanned(true)
  }

  useEffect(() => {
    vehicleRef.current = vehicle
    destinationRef.current = destination
  }, [vehicle, destination])

  useEffect(() => {
    if (!centerOnCurrentLocation || vehicle || destination || !navigator.geolocation) return
    let active = true
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        if (!active || hasPannedRef.current || vehicleRef.current || destinationRef.current) return
        setCurrentLocation({ lat: coords.latitude, lng: coords.longitude })
      },
      () => undefined,
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 8_000 },
    )
    return () => { active = false }
  }, [centerOnCurrentLocation, vehicle, destination])

  function recenter() {
    if (!vehicle || !map) return
    followVehicleRef.current = true
    hasPannedRef.current = false
    setHasPanned(false)
    map.flyTo(vehicle, Math.max(map.getZoom(), 15), { duration: 0.7 })
  }

  return <div className="osm-map-host">
    <MapContainer center={initialCenter} zoom={vehicle || destination ? 15 : 11} zoomControl={false} keyboard={false} scrollWheelZoom className="leaflet-map live-fleet-map__canvas">
      {osmTileUrl && <TileLayer attribution={locationContent.map.attribution} url={osmTileUrl} />}
      <LeafletMapEvents vehicle={vehicle} destination={destination} currentLocation={currentLocation} followVehicleRef={followVehicleRef} hasPannedRef={hasPannedRef} onUserPan={stopFollowing} onMapClick={onMapClick} onMapReady={setMap} />
      {trail.length > 1 && <Polyline positions={trail.map((point) => [point.lat, point.lng] as [number, number])} pathOptions={{ color: '#f28b30', weight: 4, opacity: 0.75 }} />}
      {vehicle && <AnimatedLeafletVehicle vehicle={vehicle} trail={trail} />}
      {destination && <CircleMarker center={destination} radius={8} pathOptions={{ color: '#0d7770', fillColor: '#13a69a', fillOpacity: 0.9 }} />}
    </MapContainer>
    {!osmTileUrl && <div className="map-provider-error" role="alert">Configure VITE_OSM_TILE_URL to load map tiles.</div>}
    {hasPanned && vehicle && <button className="map-recenter" type="button" onClick={recenter}>Recenter map</button>}
  </div>
}

function LeafletMapEvents({ vehicle, destination, currentLocation, followVehicleRef, hasPannedRef, onUserPan, onMapClick, onMapReady }: {
  vehicle: MapPoint | null
  destination: MapPoint | null
  currentLocation: MapPoint | null
  followVehicleRef: { current: boolean }
  hasPannedRef: { current: boolean }
  onUserPan: () => void
  onMapClick?: (point: MapPoint) => void
  onMapReady: (map: LeafletMap) => void
}) {
  const onMapClickRef = useRef(onMapClick)
  const onUserPanRef = useRef(onUserPan)
  useEffect(() => {
    onMapClickRef.current = onMapClick
    onUserPanRef.current = onUserPan
  }, [onMapClick, onUserPan])
  const map = useMapEvents({
    dragstart: () => onUserPanRef.current(),
    click: (event) => onMapClickRef.current?.({ lat: event.latlng.lat, lng: event.latlng.lng }),
  })
  const previousVehicleRef = useRef<MapPoint | null>(null)
  const previousDestinationRef = useRef<MapPoint | null>(null)
  const previousCurrentLocationRef = useRef<MapPoint | null>(null)
  const hasFitBoundsRef = useRef(false)

  useEffect(() => {
    onMapReady(map)
  }, [map, onMapReady])

  useEffect(() => {
    const previousVehicle = previousVehicleRef.current
    if (vehicle && destination && !hasFitBoundsRef.current && !hasPannedRef.current) {
      const bounds: LatLngBoundsExpression = [[vehicle.lat, vehicle.lng], [destination.lat, destination.lng]]
      map.fitBounds(bounds, { padding: [40, 40] })
      hasFitBoundsRef.current = true
    } else if (vehicle && !previousVehicle) {
      map.setView(vehicle, 15)
    } else if (vehicle && !samePoint(previousVehicle, vehicle) && followVehicleRef.current) {
      map.panTo(vehicle)
    } else if (!vehicle && destination && !previousDestinationRef.current) {
      map.setView(destination, 15)
    } else if (!vehicle && !destination && currentLocation && !previousCurrentLocationRef.current && !hasPannedRef.current) {
      map.setView(currentLocation, 15)
    }
    previousVehicleRef.current = vehicle
    previousDestinationRef.current = destination
    previousCurrentLocationRef.current = currentLocation
  }, [map, vehicle, destination, currentLocation, followVehicleRef, hasPannedRef])

  return null
}

function AnimatedLeafletVehicle({ vehicle, trail }: { vehicle: MapPoint; trail: MapPoint[] }) {
  const markerRef = useRef<LeafletMarker | null>(null)
  const [initialPosition] = useState(vehicle)
  const [initialIcon] = useState(() => leafletVehicleIcon(0))
  const displayedPositionRef = useRef<MapPoint>(vehicle)
  const target = useMemo(() => ({ lat: vehicle.lat, lng: vehicle.lng }), [vehicle.lat, vehicle.lng])

  useEffect(() => {
    const marker = markerRef.current
    if (!marker) return
    const from = displayedPositionRef.current
    const bearing = trail.length > 1 ? calculateBearing(trail[trail.length - 2], trail[trail.length - 1]) : calculateBearing(from, target)
    const body = marker.getElement()?.querySelector<HTMLElement>('.live-fleet-marker__body')
    if (body) body.style.transform = `rotate(${bearing}deg)`
    const startedAt = performance.now()
    let animationFrame: number | null = null
    const animate = (now: number) => {
      const progress = Math.min(1, (now - startedAt) / 1_100)
      const eased = progress * progress * (3 - 2 * progress)
      const point = {
        lat: from.lat + (target.lat - from.lat) * eased,
        lng: from.lng + (target.lng - from.lng) * eased,
      }
      marker.setLatLng(point)
      displayedPositionRef.current = point
      if (progress < 1) animationFrame = window.requestAnimationFrame(animate)
      else {
        marker.setLatLng(target)
        displayedPositionRef.current = target
        animationFrame = null
      }
    }
    if (!samePoint(from, target)) animationFrame = window.requestAnimationFrame(animate)
    return () => {
      if (animationFrame !== null) window.cancelAnimationFrame(animationFrame)
    }
  }, [target, trail])

  return <Marker ref={markerRef} position={initialPosition} icon={initialIcon} />
}

function leafletVehicleIcon(bearing: number) {
  return divIcon({
    className: 'live-fleet-marker',
    html: `<div class="live-fleet-marker__body" style="transform:rotate(${bearing}deg)"><svg viewBox="0 0 32 32" aria-hidden="true"><path d="M11 27 12 9l4-6 4 6 1 18z" /></svg></div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 36],
  })
}

function samePoint(left: MapPoint | null | undefined, right: MapPoint | null | undefined) {
  return left?.lat === right?.lat && left?.lng === right?.lng
}
