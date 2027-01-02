import { config } from '../config.js'
import { logger } from '../lib/logger.js'
import { sendPushNotification } from './pushNotifications.js'
import { emitRealtimeToDriver } from './realtime.js'
import { supabase } from '../supabase.js'

type DriverRow = { id: string; auth_user_id: string }
type OfferRow = {
  id: string
  driver_id: string
  status: string
  expires_at: string
}

async function createDriverNotification(input: {
  recipientId: string
  eventType: string
  title: string
  payload: Record<string, unknown>
}) {
  const { data, error } = await supabase
    .from('notifications')
    .insert({
      recipient_id: input.recipientId,
      event_type: input.eventType,
      title: input.title,
      payload: input.payload,
    })
    .select('id')
    .single()
  if (error) {
    logger.warn('driver.notification_persist_failed', {
      recipientId: input.recipientId,
      eventType: input.eventType,
      error: error.message,
    })
    return null
  }
  return data?.id ?? null
}

export async function dispatchDriverOffers(bookingId: string) {
  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id,reference,vendor_id,driver_id,status')
    .eq('id', bookingId)
    .maybeSingle()
  if (bookingError) throw new Error(`Driver offer booking lookup failed: ${bookingError.message}`)
  if (
    !booking ||
    booking.status !== 'vendor_assigned' ||
    booking.driver_id ||
    !booking.vendor_id
  ) {
    return
  }

  const { data: drivers, error: driversError } = await supabase
    .from('drivers')
    .select('id,auth_user_id')
    .eq('vendor_id', booking.vendor_id)
    .eq('is_active', true)
    .eq('is_online', true)
    .eq('verification', 'approved')
    .not('auth_user_id', 'is', null)
  if (driversError) throw new Error(`Eligible drivers could not be loaded: ${driversError.message}`)

  const eligible = (drivers ?? []) as DriverRow[]
  if (!eligible.length) return

  const driverIds = eligible.map((driver) => driver.id)
  const now = new Date()
  const nowIso = now.toISOString()
  const { data: existing, error: existingError } = await supabase
    .from('driver_order_offers')
    .select('id,driver_id,status,expires_at')
    .eq('booking_id', booking.id)
    .in('driver_id', driverIds)
  if (existingError) throw new Error(`Existing driver offers could not be loaded: ${existingError.message}`)

  const previousOffers = (existing ?? []) as OfferRow[]
  const expiredIds = previousOffers
    .filter(
      (offer) =>
        offer.status === 'offered' && Date.parse(offer.expires_at) <= now.getTime(),
    )
    .map((offer) => offer.id)
  if (expiredIds.length) {
    const { error } = await supabase
      .from('driver_order_offers')
      .update({ status: 'expired', updated_at: nowIso })
      .in('id', expiredIds)
      .eq('status', 'offered')
    if (error) throw new Error(`Expired driver offers could not be updated: ${error.message}`)
  }

  const reusableOffers = previousOffers.filter((offer) => offer.status === 'expired')
  const reusableIds = reusableOffers.map((offer) => offer.id)
  const expiresAt = new Date(
    now.getTime() + config.DRIVER_OFFER_TTL_SECONDS * 1000,
  ).toISOString()
  let reopened: OfferRow[] = []

  if (reusableIds.length) {
    const { data, error } = await supabase
      .from('driver_order_offers')
      .update({
        status: 'offered',
        expires_at: expiresAt,
        rejection_reason: null,
        updated_at: nowIso,
      })
      .in('id', reusableIds)
      .eq('status', 'expired')
      .select('id,driver_id,status,expires_at')
    if (error) throw new Error(`Expired driver offers could not be reopened: ${error.message}`)
    reopened = (data ?? []) as OfferRow[]
  }

  const knownDriverIds = new Set(previousOffers.map((offer) => offer.driver_id))
  const newDrivers = eligible.filter((driver) => !knownDriverIds.has(driver.id))
  let created: OfferRow[] = []
  if (newDrivers.length) {
    const { data, error } = await supabase
      .from('driver_order_offers')
      .upsert(
        newDrivers.map((driver) => ({
          booking_id: booking.id,
          driver_id: driver.id,
          status: 'offered',
          expires_at: expiresAt,
        })),
        { onConflict: 'booking_id,driver_id', ignoreDuplicates: true },
      )
      .select('id,driver_id,status,expires_at')
    if (error) throw new Error(`Driver offers could not be created: ${error.message}`)
    created = (data ?? []) as OfferRow[]
  }

  const newOffers = [...reopened, ...created]
  const driverById = new Map(eligible.map((driver) => [driver.id, driver]))
  for (const offer of newOffers) {
    const driver = driverById.get(offer.driver_id)
    if (!driver) continue
    const payload = {
      bookingId: booking.id,
      offerId: offer.id,
      reference: booking.reference,
      expiresAt: offer.expires_at,
    }
    const notificationId = await createDriverNotification({
      recipientId: driver.auth_user_id,
      eventType: 'driver_order_offer',
      title: 'New delivery request',
      payload,
    })
    emitRealtimeToDriver(driver.id, 'driver.order.new', {
      ...payload,
      ...(notificationId ? { eventId: notificationId } : {}),
    })
    void sendPushNotification({
      recipientId: driver.auth_user_id,
      title: 'New delivery request',
      body: `Booking ${booking.reference} is available.`,
      data: {
        eventType: 'driver_order_offer',
        ...payload,
        ...(notificationId
          ? { eventId: notificationId, notificationId }
          : {}),
      },
    }).catch((error: unknown) => {
      logger.warn('driver_offer.push_failed', {
        bookingId: booking.id,
        driverId: driver.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
    })
  }
}

export async function notifyAssignedDriver(
  driverId: string,
  bookingId: string,
  reference: string,
) {
  const { data: driver, error } = await supabase
    .from('drivers')
    .select('auth_user_id')
    .eq('id', driverId)
    .maybeSingle()
  if (error) throw new Error(`Assigned driver lookup failed: ${error.message}`)
  if (!driver?.auth_user_id) return

  const payload = { bookingId, reference }
  const notificationId = await createDriverNotification({
    recipientId: driver.auth_user_id,
    eventType: 'driver_order_assigned',
    title: 'A delivery was assigned to you',
    payload,
  })
  emitRealtimeToDriver(driverId, 'driver.order.assigned', {
    ...payload,
    ...(notificationId ? { eventId: notificationId } : {}),
  })
  void sendPushNotification({
    recipientId: driver.auth_user_id,
    title: 'A delivery was assigned to you',
    body: `Booking ${reference} is ready for pickup.`,
    data: {
      eventType: 'driver_order_assigned',
      ...payload,
      ...(notificationId ? { eventId: notificationId, notificationId } : {}),
    },
  }).catch((pushError: unknown) => {
    logger.warn('driver_assignment.push_failed', {
      bookingId,
      driverId,
      error: pushError instanceof Error ? pushError.message : 'Unknown error',
    })
  })
}
