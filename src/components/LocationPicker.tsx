import type { LatLngLiteral } from 'leaflet'
import { AppMap } from './AppMap'

type Props = { value: LatLngLiteral | null; onChange: (value: LatLngLiteral) => void }

export function LocationPicker({ value, onChange }: Props) {
  return <AppMap className="booking-location-map" vehicle={null} destination={value} onMapClick={onChange} centerOnCurrentLocation />
}
