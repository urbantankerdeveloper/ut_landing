import { AppMap } from './AppMap'
import type { MapPoint } from '../utils/mapCoordinates'

type Props = { value: MapPoint | null; onChange: (value: MapPoint) => void }

export function LocationPicker({ value, onChange }: Props) {
  return <AppMap className="booking-location-map" vehicle={null} destination={value} onMapClick={onChange} centerOnCurrentLocation />
}
