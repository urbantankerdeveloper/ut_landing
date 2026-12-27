import type { Server } from 'socket.io'
import { supabase } from '../supabase.js'
import { logger } from '../lib/logger.js'
import { config } from '../config.js'

let realtimeServer: Server | null = null

export function setRealtimeServer(server: Server) {
  realtimeServer = server
}

// Location pings are pushed live but not written to the admin feed. The lifecycle events repeat what booking.updated and notification.created already record.
const transientRealtimeEvents = new Set([
  'booking.location.updated',
  'driver.location.updated',
  'booking.vendor_accepted',
  'booking.delivered',
  'driver.order.new',
  'driver.order.taken',
])

export type BookingLifecyclePayload = { bookingId: string; vendorId?: string; reference?: string; deliveredAt?: string }

export function emitRealtime(event: string, payload: unknown = {}, customerId?: string) {
  if (event === 'booking.updated') emitBookingUpdated(payload, customerId)
  else if (config.featureFlags.REALTIME_ROOM_ROUTING) {
    const payloadObject = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
    if (typeof payloadObject.customerId === 'string') {
      realtimeServer?.to(`customer:${payloadObject.customerId}`).emit(event, payload)
    } else if (typeof payloadObject.vendorId === 'string') {
      realtimeServer?.to(`vendor:${payloadObject.vendorId}`).emit(event, payload)
    } else if (typeof payloadObject.bookingId === 'string') {
      realtimeServer?.to(`booking:${payloadObject.bookingId}`).emit(event, payload)
    } else {
      logger.warn('realtime.unknown_room_target', { event })
    }
  } else realtimeServer?.emit(event, payload)
  persistUnlessTransient(event, payload)
}
export function emitRealtimeToUser(userId: string, event: string, payload: unknown = {}) {
  realtimeServer?.to(`customer:${userId}`).emit(event, payload)
  persistUnlessTransient(event, payload)
}
export function emitRealtimeToVendor(vendorId: string, event: string, payload: unknown = {}) {
  realtimeServer?.to(`vendor:${vendorId}`).emit(event, payload)
  persistUnlessTransient(event, payload)
}
export function emitRealtimeToDriver(driverId: string, event: string, payload: unknown = {}) {
  realtimeServer?.to(`driver:${driverId}`).emit(event, payload)
  persistUnlessTransient(event, payload)
}
export function emitRealtimeToBooking(bookingId: string, event: string, payload: unknown = {}) {
  realtimeServer?.to(`booking:${bookingId}`).emit(event, payload)
  persistUnlessTransient(event, payload)
}
export function emitRealtimeToAdmins(event: string, payload: unknown = {}) {
  realtimeServer?.to('admins').emit(event, payload)
}
// Booking updates reach booking subscribers, admins, and an explicitly targeted customer if provided.
function emitBookingUpdated(payload: unknown, customerId?: string) {
  const bookingId = payload && typeof payload === 'object' ? (payload as { bookingId?: unknown }).bookingId : undefined
  if (typeof bookingId !== 'string') {
    logger.error('realtime.booking_updated_dropped', { reason: 'bookingId missing' })
    return
  }
  realtimeServer?.to(bookingRooms(bookingId, customerId)).emit('booking.updated', payload)
}
// Lifecycle events use the same rooms as booking.updated, so a socket in several of them receives one copy.
export function emitBookingLifecycleEvent(event: 'booking.vendor_accepted' | 'booking.delivered', payload: BookingLifecyclePayload, customerId?: string) {
  realtimeServer?.to(bookingRooms(payload.bookingId, customerId)).emit(event, payload)
}
function bookingRooms(bookingId: string, customerId?: string) {
  const rooms = [`booking:${bookingId}`, 'admins']
  if (customerId) rooms.push(`customer:${customerId}`)
  return rooms
}
function persistUnlessTransient(event: string, payload: unknown) {
  if (!transientRealtimeEvents.has(event)) void persistAdminEvent(event, payload)
}
async function persistAdminEvent(event: string, payload: unknown) {
  const { data: admins, error: adminError } = await supabase.from('profiles').select('id').eq('role', 'admin')
  if (adminError || !admins?.length) {
    if (adminError) logger.error('admin.notification.persist_failed', { sourceEvent: event, error: adminError.message })
    return
  }
  const { error } = await supabase.from('notifications').insert(admins.map((admin) => ({ recipient_id: admin.id, event_type: event, title: event.replace(/[._]/g, ' '), payload: payload && typeof payload === 'object' ? payload : { value: payload } })))
  if (error) logger.error('admin.notification.persist_failed', { sourceEvent: event, error: error.message })
}
export function realtimeHealth() { return { configured: Boolean(realtimeServer), connected: realtimeServer?.engine.clientsCount ?? 0 } }