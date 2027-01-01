export const googleMapsApiKey: string = import.meta.env.VITE_GOOGLE_MAPS_API_KEY ?? ''
export const googleMapsConfigured = googleMapsApiKey.trim().length > 0
const developmentOsmTileUrl = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
export const osmTileUrl: string = import.meta.env.VITE_OSM_TILE_URL?.trim()
  || (import.meta.env.DEV ? developmentOsmTileUrl : '')
