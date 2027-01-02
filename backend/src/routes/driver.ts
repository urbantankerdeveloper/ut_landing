import { Router } from 'express'
import { z } from 'zod'
import { authSupabase, supabase } from '../supabase.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { databaseFailure, failure } from '../lib/httpErrors.js'
import { logger } from '../lib/logger.js'
import { toE164IndianMobile } from '../lib/phone.js'
import { createInvoiceIfEligible } from '../services/invoices.js'
import { notifyCustomerOfBookingStatus } from '../services/bookingNotifications.js'
import { otpMatches } from '../services/otp.js'
import { transitionBooking, type BookingStatus } from '../services/bookingLifecycle.js'
import { invalidateAuthProfile } from '../services/authCache.js'
import {
  emitBookingLifecycleEvent,
  emitRealtime,
  emitRealtimeToBooking,
  emitRealtimeToDriver,
  emitRealtimeToAdmins,
  emitRealtimeToVendor,
} from '../services/realtime.js'
import { notifyCustomer } from '../services/customerNotifications.js'
import { dispatchDriverOffers } from '../services/driverDispatch.js'
import { createAdminNotifications } from '../services/adminMobileNotifications.js'
import { listWindow, sendList, type ListWindow } from '../lib/listParams.js'

const router = Router()
const exactNotificationCount = (range: ListWindow) =>
  range.mode === 'paged' ? { count: 'exact' as const } : undefined
const maxDeliveryOtpAttempts = 5
const legacyRouterAuth = (
  request: Parameters<typeof requireAuth>[0],
  response: Parameters<typeof requireAuth>[1],
  next: Parameters<typeof requireAuth>[2],
) => requireAuth(request, response, next)
const offerRejectionReasons = [
  'Vehicle under maintenance',
  'Driver not available right now',
  'Pickup too far from me',
  "Timing doesn't work for me",
  'Drop location not serviceable',
] as const
const driverIssueCategories = [
  'gate_access',
  'customer_unreachable',
  'incorrect_address',
  'safety_concern',
  'vehicle_breakdown',
  'other',
] as const
const phoneSchema = z.string().regex(/^\d{10}$/)

type DriverRow = {
  id: string
  auth_user_id: string
  vendor_id: string
  name: string
  mobile_e164: string
  latitude: number | string | null
  longitude: number | string | null
  is_active: boolean
  is_online: boolean
  verification: string
}
type BookingRow = {
  id: string
  reference: string
  service_code: string
  address_text: string
  latitude: number | string | null
  longitude: number | string | null
  access_notes: string | null
  quoted_amount_paise: number
  status: string
  scheduled_for: string | null
  payment_method: string
  capacity_litres: number | null
  vehicle_id: string | null
  customer_id: string | null
  vendor_id: string
  driver_id: string | null
}
type DocumentRow = {
  owner_id: string
  document_type: string
  expires_on: string | null
  verification: string
}

async function findDriver(userId: string) {
  const { data, error } = await supabase
    .from('drivers')
    .select('id,auth_user_id,vendor_id,name,mobile_e164,latitude,longitude,is_active,is_online,verification')
    .eq('auth_user_id', userId)
    .not('vendor_id', 'is', null)
    .maybeSingle()
  return { driver: data as DriverRow | null, error }
}

function numberOrNull(value: number | string | null | undefined) {
  if (value === null || value === undefined) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function distanceMeters(
  first: { latitude: number; longitude: number } | null,
  second: { latitude: number; longitude: number } | null,
) {
  if (!first || !second) return null
  const radians = (degrees: number) => degrees * Math.PI / 180
  const latitudeDelta = radians(second.latitude - first.latitude)
  const longitudeDelta = radians(second.longitude - first.longitude)
  const a = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude)) *
      Math.sin(longitudeDelta / 2) ** 2
  const boundedA = Math.min(1, Math.max(0, a))
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(boundedA), Math.sqrt(1 - boundedA))
}

function distanceKm(
  first: { latitude: number; longitude: number } | null,
  second: { latitude: number; longitude: number } | null,
) {
  const meters = distanceMeters(first, second)
  return meters === null ? null : Math.round(meters / 1000 * 100) / 100
}

router.post('/register', async (request, response) => {
  const parsed = z.object({
    challengeId: z.string().uuid(),
    phone: phoneSchema,
    email: z.string().trim().email().max(160),
    password: z.string().min(8).refine(
      (password) => Buffer.byteLength(password, 'utf8') <= 72,
      'Password must be 72 bytes or fewer.',
    ),
    name: z.string().trim().min(2).max(60),
    licenceNumber: z.string().trim().min(3).max(60).regex(/^[A-Za-z0-9/-]+$/),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter valid delivery partner registration details.' })
  const phoneE164 = toE164IndianMobile(parsed.data.phone)
  if (!phoneE164) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })

  const { data: challenge, error: challengeError } = await supabase
    .from('guest_otp_challenges')
    .select('id,phone_e164,verified_at,expires_at,user_id')
    .eq('id', parsed.data.challengeId)
    .eq('phone_e164', phoneE164)
    .is('user_id', null)
    .not('verified_at', 'is', null)
    .gt('expires_at', new Date().toISOString())
    .maybeSingle()
  if (challengeError) return databaseFailure(response, 'driver.registration_challenge_failed', challengeError, 500)
  if (!challenge) return response.status(400).json({ error: 'Verify your mobile number before registering.' })

  const { data: driver, error: driverError } = await supabase
    .from('drivers')
    .select('id,auth_user_id')
    .eq('mobile_e164', parsed.data.phone)
    .ilike('licence_number', parsed.data.licenceNumber)
    .not('vendor_id', 'is', null)
    .eq('is_active', true)
    .eq('verification', 'approved')
    .maybeSingle()
  if (driverError) return databaseFailure(response, 'driver.registration_profile_failed', driverError, 500)
  if (!driver) {
    return response.status(403).json({
      error: 'Ask your approved vendor to add your driver profile before creating a sign-in.',
    })
  }
  if (driver.auth_user_id) {
    return response.status(409).json({ error: 'This driver profile already has a sign-in. Contact support if you need help.' })
  }

  const email = parsed.data.email.toLowerCase()
  const { data: created, error: accountError } = await authSupabase.auth.admin.createUser({
    email,
    password: parsed.data.password,
    email_confirm: true,
    user_metadata: { full_name: parsed.data.name, role: 'driver' },
    app_metadata: { role: 'driver' },
  })
  if (accountError || !created.user) {
    logger.warn('driver.registration_account_failed', {
      requestId: response.locals.requestId,
      error: accountError?.message,
    })
    return response.status(400).json({ error: 'This email may already be registered. Try signing in.' })
  }

  const userId = created.user.id
  const { error: profileError } = await supabase.from('profiles').insert({
    id: userId,
    full_name: parsed.data.name,
    phone_e164: phoneE164,
    phone_verified: true,
    phone_verified_at: challenge.verified_at,
    role: 'driver',
    approval_status: 'approved',
  })
  if (profileError) {
    const { error: deleteError } = await authSupabase.auth.admin.deleteUser(userId)
    if (deleteError) logger.error('driver.registration_rollback_failed', { userId, error: deleteError.message })
    logger.warn('driver.registration_profile_failed', {
      requestId: response.locals.requestId,
      error: profileError.message,
    })
    return response.status(409).json({ error: 'This mobile number or email is already registered.' })
  }

  const { data: linked, error: linkError } = await supabase
    .from('drivers')
    .update({ auth_user_id: userId })
    .eq('id', driver.id)
    .is('auth_user_id', null)
    .select('id')
    .maybeSingle()
  if (linkError || !linked) {
    const { error: profileDeleteError } = await supabase.from('profiles').delete().eq('id', userId)
    const { error: userDeleteError } = await authSupabase.auth.admin.deleteUser(userId)
    if (profileDeleteError || userDeleteError) {
      logger.error('driver.registration_rollback_failed', {
        userId,
        profileError: profileDeleteError?.message,
        userError: userDeleteError?.message,
      })
    }
    if (linkError) return databaseFailure(response, 'driver.registration_link_failed', linkError, 500)
    return response.status(409).json({ error: 'This driver profile was linked to another account. Try signing in.' })
  }

  await invalidateAuthProfile(userId)
  response.status(201).json({ registered: true })
})

router.use(legacyRouterAuth, requireRole('driver'))

router.get('/dashboard', async (request, response) => {
  const { driver, error: driverError } = await findDriver(request.authUser!.id)
  if (driverError) return databaseFailure(response, 'driver.profile_lookup_failed', driverError, 500)
  if (!driver) return response.status(404).json({ error: 'Delivery partner profile not found.' })
  if (!driver.is_active || driver.verification !== 'approved') {
    return response.status(403).json({ error: 'Your delivery partner account is not active.' })
  }

  const now = new Date().toISOString()
  const [assignedResult, offerResult, documentResult] = await Promise.all([
    supabase
      .from('bookings')
      .select('id,reference,service_code,address_text,latitude,longitude,access_notes,quoted_amount_paise,status,scheduled_for,payment_method,capacity_litres,vehicle_id,customer_id,vendor_id,driver_id')
      .eq('driver_id', driver.id)
      .in('status', ['vendor_assigned', 'accepted', 'en_route', 'arrived', 'delivered'])
      .order('created_at', { ascending: false })
      .limit(50),
    supabase
      .from('driver_order_offers')
      .select('id,booking_id,expires_at')
      .eq('driver_id', driver.id)
      .eq('status', 'offered')
      .gt('expires_at', now)
      .order('expires_at', { ascending: true }),
    supabase
      .from('documents')
      .select('owner_id,document_type,expires_on,verification')
      .eq('owner_type', 'driver')
      .eq('owner_id', driver.id),
  ])
  const queryError = assignedResult.error ?? offerResult.error ?? documentResult.error
  if (queryError) return databaseFailure(response, 'driver.dashboard_lookup_failed', queryError, 500)

  const offers = (offerResult.data ?? []) as Array<{
    id: string
    booking_id: string
    expires_at: string
  }>
  const offerIds = new Set(offers.map((offer) => offer.booking_id))
  const assigned = (assignedResult.data ?? []) as BookingRow[]
  const requestedIds = [...offerIds].filter((id) => !assigned.some((booking) => booking.id === id))
  const { data: offerBookings, error: offerBookingsError } = requestedIds.length
    ? await supabase
        .from('bookings')
        .select('id,reference,service_code,address_text,latitude,longitude,access_notes,quoted_amount_paise,status,scheduled_for,payment_method,capacity_litres,vehicle_id,customer_id,vendor_id,driver_id')
        .in('id', requestedIds)
    : { data: [], error: null }
  if (offerBookingsError) return databaseFailure(response, 'driver.offers_lookup_failed', offerBookingsError, 500)

  const allBookings = [
    ...assigned,
    ...((offerBookings ?? []) as BookingRow[]).filter(
      (booking) => booking.status === 'vendor_assigned' && !booking.driver_id,
    ),
  ]
  const vendorIds = [...new Set(allBookings.map((booking) => booking.vendor_id))]
  const vehicleIds = [...new Set(allBookings.map((booking) => booking.vehicle_id).filter((id): id is string => Boolean(id)))]
  const customerIds = [...new Set(allBookings.map((booking) => booking.customer_id).filter((id): id is string => Boolean(id)))]
  const serviceCodes = [...new Set(allBookings.map((booking) => booking.service_code))]
  const [vendorsResult, vehiclesResult, customersResult, servicesResult] = await Promise.all([
    vendorIds.length
      ? supabase.from('vendors').select('id,business_name,service_zone,phone_e164,latitude,longitude').in('id', vendorIds)
      : Promise.resolve({ data: [], error: null }),
    vehicleIds.length
      ? supabase.from('vehicles').select('id,registration_number,capacity_litres').in('id', vehicleIds)
      : Promise.resolve({ data: [], error: null }),
    customerIds.length
      ? supabase.from('profiles').select('id,full_name,phone_e164').in('id', customerIds)
      : Promise.resolve({ data: [], error: null }),
    serviceCodes.length
      ? supabase.from('service_catalog').select('code,name').in('code', serviceCodes)
      : Promise.resolve({ data: [], error: null }),
  ])
  const relatedError = vendorsResult.error ?? vehiclesResult.error ??
    customersResult.error ?? servicesResult.error
  if (relatedError) return databaseFailure(response, 'driver.order_details_lookup_failed', relatedError, 500)
  const vehicleDocumentsResult = vehicleIds.length
    ? await supabase
        .from('documents')
        .select('owner_id,document_type,expires_on,verification')
        .eq('owner_type', 'vehicle')
        .in('owner_id', vehicleIds)
    : { data: [], error: null }
  if (vehicleDocumentsResult.error) {
    return databaseFailure(response, 'driver.vehicle_documents_lookup_failed', vehicleDocumentsResult.error, 500)
  }

  const vendorById = new Map((vendorsResult.data ?? []).map((item) => [item.id, item]))
  const vehicleById = new Map((vehiclesResult.data ?? []).map((item) => [item.id, item]))
  const customerById = new Map((customersResult.data ?? []).map((item) => [item.id, item]))
  const serviceByCode = new Map((servicesResult.data ?? []).map((item) => [item.code, item.name]))
  const offerByBookingId = new Map(offers.map((offer) => [offer.booking_id, offer]))
  const vehicleDocuments = (vehicleDocumentsResult.data ?? []) as DocumentRow[]
  const driverPoint = {
    latitude: numberOrNull(driver.latitude),
    longitude: numberOrNull(driver.longitude),
  }
  const driverDocuments = (documentResult.data ?? []) as DocumentRow[]

  const orders = allBookings.map((booking) => {
    const vendor = vendorById.get(booking.vendor_id)
    const vehicle = booking.vehicle_id ? vehicleById.get(booking.vehicle_id) : null
    const customer = booking.customer_id ? customerById.get(booking.customer_id) : null
    const offer = offerByBookingId.get(booking.id)
    const pickupLatitude = numberOrNull(vendor?.latitude)
    const pickupLongitude = numberOrNull(vendor?.longitude)
    const dropLatitude = numberOrNull(booking.latitude)
    const dropLongitude = numberOrNull(booking.longitude)
    const pickupPoint = pickupLatitude !== null && pickupLongitude !== null
      ? { latitude: pickupLatitude, longitude: pickupLongitude }
      : null
    const dropPoint = dropLatitude !== null && dropLongitude !== null
      ? { latitude: dropLatitude, longitude: dropLongitude }
      : null
    const driverLocation = driverPoint.latitude !== null && driverPoint.longitude !== null
      ? { latitude: driverPoint.latitude, longitude: driverPoint.longitude }
      : null
    const paymentMethod = booking.payment_method === 'cod' ? 'cash_due' : 'prepaid'
    return {
      id: booking.id,
      reference: booking.reference,
      service: serviceByCode.get(booking.service_code) ?? booking.service_code,
      location: booking.address_text,
      status: booking.status,
      amountPaise: booking.quoted_amount_paise,
      isAvailable: Boolean(offer),
      offerId: offer?.id,
      offerExpiresAt: offer?.expires_at,
      scheduledFor: booking.scheduled_for,
      latitude: dropLatitude,
      longitude: dropLongitude,
      capacityLitres: booking.capacity_litres,
      pickupLocation: vendor?.service_zone ?? vendor?.business_name ?? null,
      pickupVendorName: vendor?.business_name ?? null,
      pickupPhone: vendor?.phone_e164 ?? null,
      pickupLatitude,
      pickupLongitude,
      pickupDistanceKm: distanceKm(driverLocation, pickupPoint),
      tripDistanceKm: distanceKm(pickupPoint, dropPoint),
      accessNotes: booking.access_notes,
      paymentMethod,
      customerName: customer?.full_name ?? null,
      customerPhone: customer?.phone_e164 ?? null,
      vehicleRegistration: vehicle?.registration_number ?? null,
      vehicleCapacityLitres: vehicle?.capacity_litres ?? null,
      vehicleDocuments: vehicleDocuments
        .filter((document) => document.owner_id === booking.vehicle_id)
        .map((document) => ({
          type: document.document_type,
          expiresOn: document.expires_on,
          verification: document.verification,
        })),
      driverDocuments: driverDocuments.map((document) => ({
        type: document.document_type,
        expiresOn: document.expires_on,
        verification: document.verification,
      })),
    }
  })

  response.json({
    driver: {
      id: driver.id,
      name: driver.name,
      isActive: driver.is_active,
      isOnline: driver.is_online,
      verification: driver.verification,
      latitude: driverPoint.latitude,
      longitude: driverPoint.longitude,
      documents: driverDocuments.map((document) => ({
        type: document.document_type,
        expiresOn: document.expires_on,
        verification: document.verification,
      })),
    },
    orders,
  })
})

router.patch('/availability', async (request, response) => {
  const parsed = z.object({ isOnline: z.boolean() }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Choose online or offline availability.' })
  const { driver, error: driverError } = await findDriver(request.authUser!.id)
  if (driverError) return databaseFailure(response, 'driver.profile_lookup_failed', driverError, 500)
  if (!driver) return response.status(404).json({ error: 'Delivery partner profile not found.' })
  if (!driver.is_active || driver.verification !== 'approved') {
    return response.status(403).json({ error: 'Your delivery partner account is not active.' })
  }

  const { error } = await supabase
    .from('drivers')
    .update({ is_online: parsed.data.isOnline })
    .eq('id', driver.id)
  if (error) return databaseFailure(response, 'driver.availability_update_failed', error, 400)
  if (parsed.data.isOnline) {
    const { data: bookings, error: bookingsError } = await supabase
      .from('bookings')
      .select('id')
      .eq('vendor_id', driver.vendor_id)
      .eq('status', 'vendor_assigned')
      .is('driver_id', null)
      .order('created_at', { ascending: true })
      .limit(100)
    if (bookingsError) return databaseFailure(response, 'driver.available_orders_lookup_failed', bookingsError, 500)
    try {
      for (const booking of bookings ?? []) await dispatchDriverOffers(booking.id)
    } catch (dispatchError) {
      logger.error('driver.offer_dispatch_failed', {
        driverId: driver.id,
        error: dispatchError instanceof Error ? dispatchError.message : 'Unknown error',
      })
      return response.status(500).json({ error: 'You are online, but new requests could not be loaded. Refresh to retry.' })
    }
  }
  response.json({ isOnline: parsed.data.isOnline })
})

router.post('/orders/:id/accept', async (request, response) => {
  const { driver, error: driverError } = await findDriver(request.authUser!.id)
  if (driverError) return databaseFailure(response, 'driver.profile_lookup_failed', driverError, 500)
  if (!driver) return response.status(404).json({ error: 'Delivery partner profile not found.' })

  const offerId = z.string().uuid().safeParse(request.body?.offerId)
  if (!offerId.success) return response.status(400).json({ error: 'This delivery request is invalid.' })
  const { data, error } = await supabase.rpc('accept_driver_order_offer', {
    p_offer_id: offerId.data,
    p_driver_id: driver.id,
    p_actor_id: request.authUser!.id,
  })
  if (error) return databaseFailure(response, 'driver.offer_accept_failed', error, 409)
  const outcome = data as {
    accepted?: boolean
    idempotent?: boolean
    reason?: string
    bookingId?: string
    reference?: string
    customerId?: string | null
  } | null
  if (!outcome?.accepted || !outcome.bookingId) {
    const reason = outcome?.reason
    const message = reason === 'expired'
      ? 'This request has expired.'
      : reason === 'taken'
        ? 'This request was already accepted by another driver.'
        : reason === 'driver_unavailable'
          ? 'Go online to accept a delivery request.'
          : 'This delivery request is no longer available.'
    return response.status(reason === 'not_found' ? 404 : 409).json({ error: message, code: reason })
  }

  emitRealtime('booking.updated', {
    bookingId: outcome.bookingId,
    status: 'accepted',
  }, outcome.customerId ?? undefined)
  void notifyCustomerOfBookingStatus(outcome.bookingId, 'accepted')

  const { data: takenOffers, error: takenError } = await supabase
    .from('driver_order_offers')
    .select('driver_id')
    .eq('booking_id', outcome.bookingId)
    .eq('status', 'taken')
  if (takenError) {
    logger.warn('driver.offer_taken_lookup_failed', {
      bookingId: outcome.bookingId,
      error: takenError.message,
    })
  } else {
    for (const offer of takenOffers ?? []) {
      emitRealtimeToDriver(offer.driver_id, 'driver.order.taken', {
        bookingId: outcome.bookingId,
        reference: outcome.reference,
      })
    }
  }

  response.json({
    accepted: true,
    idempotent: Boolean(outcome.idempotent),
    bookingId: outcome.bookingId,
  })
})

router.post('/orders/:id/reject', async (request, response) => {
  const parsed = z.object({
    reason: z.enum(offerRejectionReasons),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Choose a reason before rejecting this request.' })
  const { driver, error: driverError } = await findDriver(request.authUser!.id)
  if (driverError) return databaseFailure(response, 'driver.profile_lookup_failed', driverError, 500)
  if (!driver) return response.status(404).json({ error: 'Delivery partner profile not found.' })

  const now = new Date().toISOString()
  const { data, error } = await supabase
    .from('driver_order_offers')
    .update({
      status: 'declined',
      rejection_reason: parsed.data.reason,
      updated_at: now,
    })
    .eq('booking_id', request.params.id)
    .eq('driver_id', driver.id)
    .eq('status', 'offered')
    .gt('expires_at', now)
    .select('id')
    .maybeSingle()
  if (error) return databaseFailure(response, 'driver.offer_reject_failed', error, 409)
  if (!data) return response.status(409).json({ error: 'This delivery request is no longer available.' })
  response.json({ rejected: true })
})

router.patch('/orders/:id/status', async (request, response) => {
  const parsed = z.object({ status: z.enum(['en_route', 'arrived']) }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Choose a valid delivery status.' })
  const { driver, error: driverError } = await findDriver(request.authUser!.id)
  if (driverError) return databaseFailure(response, 'driver.profile_lookup_failed', driverError, 500)
  if (!driver) return response.status(404).json({ error: 'Delivery partner profile not found.' })

  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id,status,customer_id,vendor_id,driver_id,reference')
    .eq('id', request.params.id)
    .eq('driver_id', driver.id)
    .maybeSingle()
  if (bookingError) return databaseFailure(response, 'driver.order_lookup_failed', bookingError, 500)
  if (!booking) return response.status(404).json({ error: 'Assigned delivery not found.' })

  let expectedStatus: BookingStatus
  if (parsed.data.status === 'en_route' && booking.status === 'vendor_assigned') {
    const accepted = await transitionBooking({
      bookingId: booking.id,
      actorId: request.authUser!.id,
      status: 'accepted',
      expectedStatus: 'vendor_assigned',
      driverId: driver.id,
    })
    if (accepted.error || !accepted.data) {
      return failure(response, 409, 'The assigned order changed. Refresh and try again.', 'driver.order_transition_failed', accepted.error)
    }
    expectedStatus = 'accepted'
  } else {
    expectedStatus = parsed.data.status === 'en_route' ? 'accepted' : 'en_route'
  }

  const { data, error } = await transitionBooking({
    bookingId: booking.id,
    actorId: request.authUser!.id,
    status: parsed.data.status,
    expectedStatus,
  })
  if (error || !data) {
    return failure(response, 409, 'The delivery status changed. Refresh before trying again.', 'driver.order_transition_failed', error)
  }
  emitRealtime('booking.updated', {
    bookingId: booking.id,
    status: parsed.data.status,
  }, booking.customer_id ?? undefined)
  void notifyCustomerOfBookingStatus(booking.id, parsed.data.status)
  response.json({ bookingId: booking.id, status: parsed.data.status })
})

router.post('/orders/:id/delivery/verify', async (request, response) => {
  const parsed = z.object({ otp: z.string().regex(/^\d{4}$/) }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter the four-digit customer delivery code.' })
  const { driver, error: driverError } = await findDriver(request.authUser!.id)
  if (driverError) return databaseFailure(response, 'driver.profile_lookup_failed', driverError, 500)
  if (!driver) return response.status(404).json({ error: 'Delivery partner profile not found.' })

  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id,status,customer_id,reference,delivery_otp_hash,delivery_otp_expires_at,delivery_otp_attempts')
    .eq('id', request.params.id)
    .eq('driver_id', driver.id)
    .maybeSingle()
  if (bookingError) return databaseFailure(response, 'driver.delivery_lookup_failed', bookingError, 500)
  if (!booking) return response.status(404).json({ error: 'Assigned delivery not found.' })
  if (booking.status !== 'arrived') {
    return response.status(409).json({ error: 'Verify the customer code after unloading.' })
  }
  if (
    !booking.delivery_otp_hash ||
    !booking.delivery_otp_expires_at ||
    Date.parse(booking.delivery_otp_expires_at) <= Date.now()
  ) {
    return response.status(400).json({ error: 'The delivery code is missing or expired. Ask the customer to request a new code.' })
  }

  const attempts = Number(booking.delivery_otp_attempts ?? 0)
  if (attempts >= maxDeliveryOtpAttempts) {
    return response.status(429).json({ error: 'Too many incorrect attempts. Ask the customer to request a new code.' })
  }
  const { data: claimed, error: claimError } = await supabase
    .from('bookings')
    .update({ delivery_otp_attempts: attempts + 1 })
    .eq('id', booking.id)
    .eq('driver_id', driver.id)
    .eq('delivery_otp_attempts', attempts)
    .select('id')
    .maybeSingle()
  if (claimError) return databaseFailure(response, 'driver.delivery_attempt_failed', claimError, 500)
  if (!claimed) return response.status(409).json({ error: 'The delivery code changed. Submit it again.' })
  if (!otpMatches(booking.delivery_otp_hash, parsed.data.otp)) {
    return response.status(attempts + 1 >= maxDeliveryOtpAttempts ? 429 : 400).json({
      error: attempts + 1 >= maxDeliveryOtpAttempts
        ? 'Too many incorrect attempts. Ask the customer to request a new code.'
        : 'The delivery code is incorrect.',
    })
  }

  const { data, error } = await transitionBooking({
    bookingId: booking.id,
    actorId: request.authUser!.id,
    status: 'delivered',
    expectedStatus: 'arrived',
  })
  if (error || !data) {
    return failure(response, 409, 'The order could not be completed. Refresh and try again.', 'driver.delivery_transition_failed', error)
  }
  const { error: clearError } = await supabase
    .from('bookings')
    .update({
      delivery_otp_hash: null,
      delivery_otp_expires_at: null,
      delivery_otp_sms_sent: null,
    })
    .eq('id', booking.id)
    .eq('status', 'delivered')
  if (clearError) return databaseFailure(response, 'driver.delivery_otp_cleanup_failed', clearError, 500)

  try {
    await createInvoiceIfEligible(booking.id)
  } catch (invoiceError) {
    logger.error('invoice.generation_failed', {
      bookingId: booking.id,
      error: invoiceError instanceof Error ? invoiceError.message : 'Unknown error',
    })
  }
  emitRealtime('booking.updated', { bookingId: booking.id, status: 'delivered' }, booking.customer_id ?? undefined)
  emitBookingLifecycleEvent('booking.delivered', {
    bookingId: booking.id,
    reference: booking.reference,
    deliveredAt: new Date().toISOString(),
  }, booking.customer_id ?? undefined)
  void notifyCustomerOfBookingStatus(booking.id, 'delivered')
  response.json({ bookingId: booking.id, status: 'delivered' })
})

router.post('/orders/:id/issues', async (request, response) => {
  const parsed = z.object({
    category: z.enum(driverIssueCategories),
    details: z.string().trim().min(2).max(500),
  }).safeParse(request.body)
  if (!parsed.success) {
    return response.status(400).json({ error: 'Choose an issue type and add a short description.' })
  }
  const { driver, error: driverError } = await findDriver(request.authUser!.id)
  if (driverError) return databaseFailure(response, 'driver.profile_lookup_failed', driverError, 500)
  if (!driver) return response.status(404).json({ error: 'Delivery partner profile not found.' })

  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id,reference,status')
    .eq('id', request.params.id)
    .eq('driver_id', driver.id)
    .maybeSingle()
  if (bookingError) return databaseFailure(response, 'driver.issue_booking_lookup_failed', bookingError, 500)
  if (!booking) return response.status(404).json({ error: 'Assigned delivery not found.' })
  if (!['vendor_assigned', 'accepted', 'en_route', 'arrived'].includes(booking.status)) {
    return response.status(409).json({ error: 'Issues can only be reported for an active delivery.' })
  }

  const { data: issue, error: issueError } = await supabase
    .from('driver_order_issues')
    .insert({
      booking_id: booking.id,
      driver_id: driver.id,
      category: parsed.data.category,
      details: parsed.data.details,
    })
    .select('id,category,details,status,created_at')
    .single()
  if (issueError) return databaseFailure(response, 'driver.issue_report_failed', issueError, 400)

  const payload = {
    issueId: issue.id,
    bookingId: booking.id,
    reference: booking.reference,
    driverId: driver.id,
    category: issue.category,
    status: issue.status,
  }
  emitRealtimeToVendor(driver.vendor_id, 'driver.access_issue.created', payload)
  emitRealtimeToAdmins('driver.access_issue.created', payload)
  void createAdminNotifications({
    eventType: 'driver.access_issue.created',
    title: 'Driver reported an access issue',
    payload,
    push: {
      body: 'A driver needs help with an active delivery.',
      data: {
        bookingId: booking.id,
        reference: booking.reference,
        issueId: issue.id,
      },
    },
  }).catch((notificationError: unknown) => {
    logger.warn('driver.access_issue.admin_notification_failed', {
      bookingId: booking.id,
      error: notificationError instanceof Error
        ? notificationError.message
        : 'Unknown error',
    })
  })
  response.status(201).json({ issue })
})

router.post('/location', async (request, response) => {
  const parsed = z.object({
    bookingId: z.string().uuid().optional(),
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
    accuracy: z.number().finite().nonnegative().optional(),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Provide a valid current location.' })
  const { driver, error: driverError } = await findDriver(request.authUser!.id)
  if (driverError) return databaseFailure(response, 'driver.profile_lookup_failed', driverError, 500)
  if (!driver) return response.status(404).json({ error: 'Delivery partner profile not found.' })

  let booking: {
    id: string
    status: string
    customer_id: string | null
    vendor_id: string
    reference: string
    latitude: number | string | null
    longitude: number | string | null
  } | null = null
  if (parsed.data.bookingId) {
    const { data, error: bookingError } = await supabase
      .from('bookings')
      .select('id,status,customer_id,vendor_id,reference,latitude,longitude')
      .eq('id', parsed.data.bookingId)
      .eq('driver_id', driver.id)
      .maybeSingle()
    if (bookingError) return databaseFailure(response, 'driver.location_booking_lookup_failed', bookingError, 500)
    if (!data) return response.status(404).json({ error: 'Assigned delivery not found.' })
    if (!['en_route', 'arrived'].includes(data.status)) {
      return response.status(409).json({ error: 'Live location is only recorded during an active trip.' })
    }
    booking = data
  }

  const { error: updateError } = await supabase
    .from('drivers')
    .update({
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
    })
    .eq('id', driver.id)
  if (updateError) return databaseFailure(response, 'driver.location_update_failed', updateError, 400)

  emitRealtimeToAdmins('driver.location.updated', {
    driverId: driver.id,
    bookingId: booking?.id ?? null,
    latitude: parsed.data.latitude,
    longitude: parsed.data.longitude,
    recorded_at: new Date().toISOString(),
  })

  if (booking) {
    const { error: locationError } = await supabase.from('vendor_location_updates').insert({
      booking_id: booking.id,
      vendor_id: driver.vendor_id,
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
      accuracy_metres: parsed.data.accuracy,
    })
    if (locationError) return databaseFailure(response, 'driver.trip_location_failed', locationError, 400)
    emitRealtimeToBooking(booking.id, 'booking.location.updated', {
      bookingId: booking.id,
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
      accuracy: parsed.data.accuracy,
      recorded_at: new Date().toISOString(),
    })

    const customerLatitude = numberOrNull(booking.latitude)
    const customerLongitude = numberOrNull(booking.longitude)
    const proximityMeters = customerLatitude === null || customerLongitude === null
      ? null
      : distanceMeters(
        { latitude: parsed.data.latitude, longitude: parsed.data.longitude },
        { latitude: customerLatitude, longitude: customerLongitude },
      )
    if (booking.customer_id && proximityMeters !== null && proximityMeters <= 500) {
      const claimedAt = new Date().toISOString()
      const { data: claimedBooking, error: claimError } = await supabase
        .from('bookings')
        .update({ driver_nearby_notified_at: claimedAt })
        .eq('id', booking.id)
        .is('driver_nearby_notified_at', null)
        .select('id')
        .maybeSingle()
      if (claimError) {
        return databaseFailure(response, 'driver.nearby_notification_claim_failed', claimError, 500)
      }

      if (claimedBooking) {
        try {
          await notifyCustomer({
            customerId: booking.customer_id,
            eventType: 'booking_driver_nearby',
            title: 'Your delivery partner is nearby',
            detail: 'Your delivery partner is within 500 meters of your delivery location.',
            bookingId: booking.id,
            payload: {
              reference: booking.reference,
              distanceMeters: Math.round(proximityMeters),
            },
          })
        } catch (notificationError) {
          const { error: resetError } = await supabase
            .from('bookings')
            .update({ driver_nearby_notified_at: null })
            .eq('id', booking.id)
            .eq('driver_nearby_notified_at', claimedAt)
          if (resetError) {
            logger.error('driver.nearby_notification_claim_reset_failed', {
              bookingId: booking.id,
              error: resetError.message,
            })
          }
          logger.warn('driver.nearby_notification_failed', {
            bookingId: booking.id,
            error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
          })
        }
      }
    }
  }
  response.status(201).json({ updated: true })
})

router.get('/notifications', async (request, response) => {
  const range = listWindow(request.query)
  const { data, error, count } = await supabase
    .from('notifications')
    .select('*', exactNotificationCount(range))
    .eq('recipient_id', request.authUser!.id)
    .order('created_at', { ascending: false })
    .range(range.from, range.to)
  if (error) return databaseFailure(response, 'driver.notifications_failed', error, 500)
  sendList(response, range, data ?? [], count)
})

router.patch('/notifications/:id/read', async (request, response) => {
  const { data, error } = await supabase
    .from('notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('id', request.params.id)
    .eq('recipient_id', request.authUser!.id)
    .select()
    .maybeSingle()
  if (error) return databaseFailure(response, 'driver.notification_read_failed', error, 400)
  if (!data) return response.status(404).json({ error: 'Notification not found.' })
  response.json(data)
})

export default router
