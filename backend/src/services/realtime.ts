import type { Server } from 'socket.io'
import { randomUUID } from 'node:crypto'
import { supabase } from '../supabase.js'
import { logger } from '../lib/logger.js'
import { config } from '../config.js'
import { createAdminNotifications } from './adminMobileNotifications.js'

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
  const eventPayload = withEventId(payload)
  if (event === 'booking.updated') emitBookingUpdated(eventPayload, customerId)
  else if (config.featureFlags.REALTIME_ROOM_ROUTING) {
    const payloadObject = eventPayload && typeof eventPayload === 'object' ? eventPayload as Record<string, unknown> : {}
    if (typeof payloadObject.customerId === 'string') {
      realtimeServer?.to(`customer:${payloadObject.customerId}`).emit(event, eventPayload)
    } else if (typeof payloadObject.vendorId === 'string') {
      realtimeServer?.to(`vendor:${payloadObject.vendorId}`).emit(event, eventPayload)
    } else if (typeof payloadObject.bookingId === 'string') {
      realtimeServer?.to(`booking:${payloadObject.bookingId}`).emit(event, eventPayload)
    } else {
      logger.warn('realtime.unknown_room_target', { event })
    }
  } else realtimeServer?.emit(event, eventPayload)
  persistUnlessTransient(event, eventPayload)
}
export function emitRealtimeToUser(userId: string, event: string, payload: unknown = {}) {
  const eventPayload = withEventId(payload)
  realtimeServer?.to(`customer:${userId}`).emit(event, eventPayload)
  persistUnlessTransient(event, eventPayload)
}
export function emitRealtimeToVendor(vendorId: string, event: string, payload: unknown = {}) {
  const eventPayload = withEventId(payload)
  realtimeServer?.to(`vendor:${vendorId}`).emit(event, eventPayload)
  persistUnlessTransient(event, eventPayload)
}
export function emitRealtimeToDriver(driverId: string, event: string, payload: unknown = {}) {
  const eventPayload = withEventId(payload)
  realtimeServer?.to(`driver:${driverId}`).emit(event, eventPayload)
  persistUnlessTransient(event, eventPayload)
}
export function emitRealtimeToBooking(bookingId: string, event: string, payload: unknown = {}) {
  const eventPayload = withEventId(payload)
  realtimeServer?.to(`booking:${bookingId}`).emit(event, eventPayload)
  persistUnlessTransient(event, eventPayload)
}
export function emitRealtimeToAdmins(event: string, payload: unknown = {}) {
  realtimeServer?.to('admins').emit(event, withEventId(payload))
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
  realtimeServer?.to(bookingRooms(payload.bookingId, customerId)).emit(event, withEventId(payload))
}
function bookingRooms(bookingId: string, customerId?: string) {
  const rooms = [`booking:${bookingId}`, 'admins']
  if (customerId) rooms.push(`customer:${customerId}`)
  return rooms
}
function withEventId(payload: unknown) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload
  const payloadObject = payload as Record<string, unknown>
  const eventId = typeof payloadObject.eventId === 'string'
    ? payloadObject.eventId
    : typeof payloadObject.id === 'string'
      ? payloadObject.id
      : randomUUID()
  return { ...payloadObject, eventId }
}
function persistUnlessTransient(event: string, payload: unknown) {
  if (!transientRealtimeEvents.has(event)) void persistAdminEvent(event, payload)
}
async function persistAdminEvent(event: string, payload: unknown) {
  try {
    const payloadObject = payload && typeof payload === 'object' ? payload as Record<string, unknown> : { value: payload }
    const push = adminPushForEvent(event, payloadObject)
    const bookingId = payloadObject.bookingId ?? payloadObject.id
    await createAdminNotifications({
      eventType: event,
      title: push?.title ?? event.replace(/[._]/g, ' '),
      payload: payloadObject,
      ...(push ? {
        push: {
          body: push.body,
          data: {
            ...(typeof bookingId === 'string' ? { bookingId } : {}),
          },
        },
      } : {}),
    })
  } catch (error) {
    logger.error('admin.notification.persist_failed', {
      sourceEvent: event,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}
function adminPushForEvent(event: string, payload: Record<string, unknown>) {
  if (event === 'booking.created') {
    return { title: 'New booking received', body: 'A new booking needs review.' }
  }
  if (
    event === 'booking.updated' &&
    ['vendor_assigned', 'cancelled', 'en_route', 'delivered'].includes(String(payload.status))
  ) {
    const status = String(payload.status).replaceAll('_', ' ')
    return { title: 'Booking status changed', body: `A booking is now ${status}.` }
  }
  return null
}
export function realtimeHealth() { return { configured: Boolean(realtimeServer), connected: realtimeServer?.engine.clientsCount ?? 0 } }