import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { authSupabase, supabase } from '../supabase.js'
import { config } from '../config.js'
import { logger } from '../lib/logger.js'
import { toE164IndianMobile } from '../lib/phone.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { limiterStore } from '../services/scaling.js'
import { otpMatches } from '../services/otp.js'
import { emitRealtimeToBooking } from '../services/realtime.js'
import { notifyCustomerOfBookingStatus } from '../services/bookingNotifications.js'

const router = Router()
const registrationLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: limiterStore('rl:driver-registration:', 'memory'),
  message: { error: 'Too many registration attempts. Try again later.' },
})
const phoneSchema = z.string().regex(/^\d{10}$/)

router.post('/register', registrationLimit, async (request, response) => {
  const parsed = z.object({
    challengeId: z.string().uuid(),
    phone: phoneSchema,
    email: z.string().trim().email().max(160),
    password: z.string().min(8),
    name: z.string().trim().min(2).max(80),
    licenceNumber: z.string().trim().min(3).max(60),
  }).safeParse(request.body)
  if (!parsed.success || Buffer.byteLength(parsed.data?.password ?? '', 'utf8') > 72) {
    return response.status(400).json({ error: 'Enter valid delivery partner details.' })
  }
  const phone = toE164IndianMobile(parsed.data.phone)
  if (!phone) return response.status(400).json({ error: 'Enter a valid mobile number.' })

  const { data: existingPhone, error: phoneLookupError } = await supabase
    .from('profiles')
    .select('id')
    .eq('phone_e164', phone)
    .maybeSingle()
  if (phoneLookupError) {
    logger.error('driver.registration_phone_lookup_failed', {
      requestId: response.locals.requestId,
      error: phoneLookupError.message,
    })
    return response.status(500).json({ error: 'Registration could not be completed.' })
  }
  if (existingPhone) {
    return response.status(409).json({
      error: 'This mobile number cannot be registered. Sign in or contact support.',
    })
  }

  const now = new Date().toISOString()
  const verificationCutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString()
  const { data: challenge, error: challengeError } = await supabase
    .from('guest_otp_challenges')
    .select('id')
    .eq('id', parsed.data.challengeId)
    .eq('phone_e164', phone)
    .eq('template_key', 'user_registration_otp')
    .is('user_id', null)
    .is('consumed_at', null)
    .not('verified_at', 'is', null)
    .gt('verified_at', verificationCutoff)
    .gt('expires_at', now)
    .maybeSingle()
  if (challengeError) {
    logger.error('driver.registration_challenge_lookup_failed', {
      requestId: response.locals.requestId,
      error: challengeError.message,
    })
    return response.status(500).json({ error: 'Phone verification could not be checked.' })
  }
  if (!challenge) {
    return response.status(400).json({ error: 'Verify this mobile number before registering.' })
  }

  const { data: claimedChallenge, error: claimError } = await supabase
    .from('guest_otp_challenges')
    .update({ consumed_at: now })
    .eq('id', parsed.data.challengeId)
    .eq('phone_e164', phone)
    .is('user_id', null)
    .is('consumed_at', null)
    .not('verified_at', 'is', null)
    .gt('verified_at', verificationCutoff)
    .gt('expires_at', now)
    .select('id')
    .maybeSingle()
  if (claimError) {
    logger.error('driver.registration_challenge_claim_failed', {
      requestId: response.locals.requestId,
      error: claimError.message,
    })
    return response.status(500).json({ error: 'Phone verification could not be completed.' })
  }
  if (!claimedChallenge) {
    return response.status(409).json({ error: 'Verify your mobile number again to continue.' })
  }

  const email = parsed.data.email.toLowerCase()
  const username = `driver_${phone.slice(-10)}`
  const { data: created, error: createError } =
    await authSupabase.auth.admin.createUser({
      email,
      password: parsed.data.password,
      email_confirm: true,
      user_metadata: {
        full_name: parsed.data.name,
        role: 'driver',
        username,
      },
      app_metadata: { role: 'driver' },
    })
  if (createError || !created.user) {
    logger.warn('driver.registration_user_create_failed', {
      requestId: response.locals.requestId,
      error: createError?.message,
    })
    return response.status(409).json({
      error: 'Registration could not be completed. Check your details or sign in.',
    })
  }

  const profileId = created.user.id
  const { error: profileError } = await supabase.from('profiles').insert({
    id: profileId,
    full_name: parsed.data.name,
    username,
    phone_e164: phone,
    phone_verified: true,
    phone_verified_at: now,
    role: 'driver',
    approval_status: 'pending',
  })
  if (profileError) {
    logger.error('driver.registration_profile_create_failed', {
      requestId: response.locals.requestId,
      error: profileError.message,
    })
    const { error: rollbackError } = await authSupabase.auth.admin.deleteUser(profileId)
    if (rollbackError) {
      logger.error('driver.registration_user_rollback_failed', {
        requestId: response.locals.requestId,
        error: rollbackError.message,
      })
    }
    return response.status(500).json({ error: 'Registration could not be completed.' })
  }

  const { error: driverError } = await supabase.from('drivers').insert({
    profile_id: profileId,
    vendor_id: null,
    name: parsed.data.name,
    mobile_e164: phone,
    licence_number: parsed.data.licenceNumber,
    is_active: false,
    is_online: false,
    verification: 'pending',
  })
  if (driverError) {
    logger.error('driver.registration_record_create_failed', {
      requestId: response.locals.requestId,
      error: driverError.message,
    })
    const { error: profileRollbackError } = await supabase
      .from('profiles')
      .delete()
      .eq('id', profileId)
    if (profileRollbackError) {
      logger.error('driver.registration_profile_rollback_failed', {
        requestId: response.locals.requestId,
        error: profileRollbackError.message,
      })
    }
    const { error: userRollbackError } = await authSupabase.auth.admin.deleteUser(profileId)
    if (userRollbackError) {
      logger.error('driver.registration_user_rollback_failed', {
        requestId: response.locals.requestId,
        error: userRollbackError.message,
      })
    }
    return response.status(500).json({ error: 'Registration could not be completed.' })
  }

  return response.status(202).json({ status: 'pending_review' })
})

router.use(requireAuth, requireRole('driver'))

async function loadDriver(profileId: string) {
  const { data, error } = await supabase
    .from('drivers')
    .select('id,name,is_active,is_online,verification,latitude,longitude')
    .eq('profile_id', profileId)
    .is('vendor_id', null)
    .maybeSingle()
  return { driver: data, error }
}

function isApproved(driver: { is_active: boolean; verification: string } | null) {
  return driver?.is_active === true && driver.verification === 'approved'
}

function areaOnly(address: string) {
  const parts = address.split(',').map((part) => part.trim()).filter(Boolean)
  return parts.length >= 2 ? parts.slice(-2).join(', ') : 'Nearby delivery area'
}

function orderSummary(booking: Record<string, unknown>, available: boolean) {
  return {
    id: booking.id,
    reference: booking.reference,
    service: booking.service_code,
    status: booking.status,
    amountPaise: booking.quoted_amount_paise,
    location: available
      ? areaOnly(String(booking.address_text ?? ''))
      : booking.address_text,
    scheduledFor: booking.scheduled_for,
    isAvailable: available,
    latitude: available ? null : booking.latitude,
    longitude: available ? null : booking.longitude,
  }
}

router.get('/dashboard', async (request, response) => {
  const { driver, error: driverError } = await loadDriver(request.authUser!.id)
  if (driverError) return response.status(500).json({ error: 'Driver profile could not be loaded.' })
  if (!driver) return response.status(404).json({ error: 'Driver profile not found.' })
  if (!isApproved(driver)) {
    return response.status(403).json({ error: 'Your driver account is awaiting approval.' })
  }

  const assignedQuery = supabase
    .from('bookings')
    .select('id,reference,service_code,address_text,latitude,longitude,quoted_amount_paise,status,scheduled_for,created_at')
    .eq('driver_id', driver.id)
    .is('vendor_id', null)
    .in('status', ['accepted', 'en_route', 'arrived'])
    .order('created_at', { ascending: false })
    .limit(10)
  const openQuery = driver.is_online && isApproved(driver)
    ? supabase
        .from('bookings')
        .select('id,reference,service_code,address_text,quoted_amount_paise,status,scheduled_for,created_at')
        .eq('status', 'pending_vendor')
        .is('vendor_id', null)
        .is('driver_id', null)
        .gte('created_at', new Date(Date.now() - 15_000).toISOString())
        .order('created_at', { ascending: false })
        .limit(20)
    : Promise.resolve({ data: [], error: null })
  const [assigned, open] = await Promise.all([assignedQuery, openQuery])
  const queryError = assigned.error ?? open.error
  if (queryError) {
    logger.error('driver.dashboard_orders_failed', {
      requestId: response.locals.requestId,
      error: queryError.message,
    })
    return response.status(500).json({ error: 'Delivery requests could not be loaded.' })
  }
  response.json({
    driver: {
      id: driver.id,
      name: driver.name,
      isActive: driver.is_active,
      isOnline: driver.is_online,
      verification: driver.verification,
      latitude: driver.latitude,
      longitude: driver.longitude,
    },
    orders: [
      ...(assigned.data ?? []).map((booking) => orderSummary(booking, false)),
      ...(open.data ?? []).map((booking) => orderSummary(booking, true)),
    ],
  })
})

router.patch('/availability', async (request, response) => {
  const parsed = z.object({ isOnline: z.boolean() }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid availability update.' })
  const { driver, error: driverError } = await loadDriver(request.authUser!.id)
  if (driverError) return response.status(500).json({ error: 'Driver profile could not be loaded.' })
  if (!driver) return response.status(404).json({ error: 'Driver profile not found.' })
  if (!isApproved(driver)) {
    return response.status(403).json({ error: 'Your driver account is awaiting approval.' })
  }
  const { data, error } = await supabase
    .from('drivers')
    .update({ is_online: parsed.data.isOnline })
    .eq('id', driver.id)
    .eq('profile_id', request.authUser!.id)
    .is('vendor_id', null)
    .select('is_online')
    .single()
  if (error || !data) {
    logger.error('driver.availability_update_failed', {
      requestId: response.locals.requestId,
      error: error?.message,
    })
    return response.status(500).json({ error: 'Availability could not be updated.' })
  }
  response.json(data)
})

router.post('/orders/:id/accept', async (request, response) => {
  if (!z.string().uuid().safeParse(request.params.id).success) {
    return response.status(400).json({ error: 'Invalid delivery request.' })
  }
  const { driver, error: driverError } = await loadDriver(request.authUser!.id)
  if (driverError) return response.status(500).json({ error: 'Driver profile could not be loaded.' })
  if (!driver || !isApproved(driver) || !driver.is_online) {
    return response.status(403).json({ error: 'Go online with an approved account to accept requests.' })
  }
  const { data, error } = await supabase.rpc('accept_independent_driver_booking', {
    p_booking_id: request.params.id,
    p_actor_id: request.authUser!.id,
    p_driver_id: driver.id,
  })
  if (error || !data) {
    const reason = error?.message ?? ''
    if (reason.includes('BOOKING_NOT_FOUND')) {
      return response.status(404).json({ error: 'Delivery request not found.' })
    }
    if (reason.includes('DRIVER_NOT_AVAILABLE')) {
      return response.status(403).json({ error: 'Your driver account is no longer available.' })
    }
    if (reason.includes('DRIVER_OFFER_UNAVAILABLE') || reason.includes('DRIVER_HAS_ACTIVE_BOOKING')) {
      return response.status(409).json({ error: 'This delivery request is no longer available.' })
    }
    logger.error('driver.order_accept_failed', {
      requestId: response.locals.requestId,
      error: reason,
    })
    return response.status(500).json({ error: 'Delivery request could not be accepted.' })
  }
  emitRealtimeToBooking(request.params.id, 'booking.updated', {
    bookingId: request.params.id,
    status: 'accepted',
  })
  void notifyCustomerOfBookingStatus(request.params.id, 'accepted').catch((notifyError: unknown) => {
    logger.warn('driver.order_accept_notification_failed', {
      bookingId: request.params.id,
      error: notifyError instanceof Error ? notifyError.message : String(notifyError),
    })
  })
  response.json(orderSummary(data as Record<string, unknown>, false))
})

router.patch('/orders/:id/status', async (request, response) => {
  const parsed = z.object({ status: z.enum(['en_route', 'arrived']) }).safeParse(request.body)
  if (!z.string().uuid().safeParse(request.params.id).success || !parsed.success) {
    return response.status(400).json({ error: 'Invalid order status update.' })
  }
  const { driver, error: driverError } = await loadDriver(request.authUser!.id)
  if (driverError) return response.status(500).json({ error: 'Driver profile could not be loaded.' })
  if (!driver || !isApproved(driver)) {
    return response.status(403).json({ error: 'Your driver account is no longer available.' })
  }
  const { data, error } = await supabase.rpc('transition_independent_driver_booking', {
    p_booking_id: request.params.id,
    p_actor_id: request.authUser!.id,
    p_driver_id: driver.id,
    p_next_status: parsed.data.status,
  })
  if (error || !data) {
    const reason = error?.message ?? ''
    if (reason.includes('BOOKING_NOT_FOUND')) {
      return response.status(404).json({ error: 'Delivery request not found.' })
    }
    if (reason.includes('INVALID_DRIVER_TRANSITION')) {
      return response.status(409).json({ error: 'This delivery status has changed. Refresh and try again.' })
    }
    logger.error('driver.order_status_update_failed', {
      requestId: response.locals.requestId,
      error: reason,
    })
    return response.status(500).json({ error: 'Delivery status could not be updated.' })
  }
  emitRealtimeToBooking(request.params.id, 'booking.updated', {
    bookingId: request.params.id,
    status: parsed.data.status,
  })
  void notifyCustomerOfBookingStatus(request.params.id, parsed.data.status).catch((notifyError: unknown) => {
    logger.warn('driver.order_status_notification_failed', {
      bookingId: request.params.id,
      error: notifyError instanceof Error ? notifyError.message : String(notifyError),
    })
  })
  response.json(orderSummary(data as Record<string, unknown>, false))
})

router.post('/orders/:id/delivery/verify', async (request, response) => {
  const parsed = z.object({ otp: z.string().regex(/^\d{6}$/) }).safeParse(request.body)
  if (!z.string().uuid().safeParse(request.params.id).success || !parsed.success) {
    return response.status(400).json({ error: 'Enter the six-digit customer delivery code.' })
  }
  const { driver, error: driverError } = await loadDriver(request.authUser!.id)
  if (driverError) return response.status(500).json({ error: 'Driver profile could not be loaded.' })
  if (!driver || !isApproved(driver)) {
    return response.status(403).json({ error: 'Your driver account is no longer available.' })
  }
  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id,status,delivery_otp_hash,delivery_otp_expires_at,delivery_otp_attempts')
    .eq('id', request.params.id)
    .eq('driver_id', driver.id)
    .is('vendor_id', null)
    .maybeSingle()
  if (bookingError) {
    logger.error('driver.delivery_booking_lookup_failed', {
      requestId: response.locals.requestId,
      error: bookingError.message,
    })
    return response.status(500).json({ error: 'Delivery could not be verified.' })
  }
  if (!booking) return response.status(404).json({ error: 'Delivery request not found.' })
  if (booking.status !== 'arrived') {
    return response.status(409).json({ error: 'This delivery is not ready for verification.' })
  }
  if (Number(booking.delivery_otp_attempts ?? 0) >= 5) {
    return response.status(429).json({ error: 'Too many incorrect codes. Ask the customer to request a new code.' })
  }
  if (
    !booking.delivery_otp_hash ||
    !booking.delivery_otp_expires_at ||
    Date.parse(booking.delivery_otp_expires_at) < Date.now()
  ) {
    return response.status(400).json({ error: 'The delivery code is missing or expired.' })
  }

  const attempts = Number(booking.delivery_otp_attempts ?? 0)
  const { data: claimed, error: claimError } = await supabase
    .from('bookings')
    .update({ delivery_otp_attempts: attempts + 1 })
    .eq('id', booking.id)
    .eq('driver_id', driver.id)
    .eq('status', 'arrived')
    .eq('delivery_otp_attempts', attempts)
    .select('id')
    .maybeSingle()
  if (claimError) {
    logger.error('driver.delivery_attempt_claim_failed', {
      requestId: response.locals.requestId,
      error: claimError.message,
    })
    return response.status(500).json({ error: 'Delivery could not be verified.' })
  }
  if (!claimed) {
    return response.status(409).json({ error: 'Please enter the delivery code again.' })
  }
  if (!otpMatches(booking.delivery_otp_hash, parsed.data.otp)) {
    return response.status(400).json({ error: 'The delivery code is incorrect.' })
  }

  const { data, error } = await supabase.rpc('complete_independent_driver_booking', {
    p_booking_id: booking.id,
    p_actor_id: request.authUser!.id,
    p_driver_id: driver.id,
  })
  if (error || !data) {
    logger.error('driver.delivery_complete_failed', {
      requestId: response.locals.requestId,
      error: error?.message,
    })
    return response.status(409).json({ error: 'Delivery could not be completed. Refresh and try again.' })
  }
  emitRealtimeToBooking(booking.id, 'booking.delivered', {
    bookingId: booking.id,
    status: 'delivered',
    deliveredAt: new Date().toISOString(),
  })
  void notifyCustomerOfBookingStatus(booking.id, 'delivered').catch((notifyError: unknown) => {
    logger.warn('driver.delivery_notification_failed', {
      bookingId: booking.id,
      error: notifyError instanceof Error ? notifyError.message : String(notifyError),
    })
  })
  response.json({ verified: true, bookingId: booking.id, status: 'delivered' })
})

router.post('/location', async (request, response) => {
  const parsed = z.object({
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
    accuracy: z.number().finite().nonnegative().optional(),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid driver location.' })
  const { driver, error: driverError } = await loadDriver(request.authUser!.id)
  if (driverError) return response.status(500).json({ error: 'Driver profile could not be loaded.' })
  if (!driver || !isApproved(driver) || !driver.is_online) {
    return response.status(403).json({ error: 'Go online with an approved account to share location.' })
  }
  const { error } = await supabase
    .from('drivers')
    .update({
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
      location_updated_at: new Date().toISOString(),
    })
    .eq('id', driver.id)
    .eq('profile_id', request.authUser!.id)
    .is('vendor_id', null)
  if (error) {
    logger.error('driver.location_update_failed', {
      requestId: response.locals.requestId,
      error: error.message,
    })
    return response.status(500).json({ error: 'Driver location could not be updated.' })
  }
  const { data: activeBooking, error: bookingError } = await supabase
    .from('bookings')
    .select('id')
    .eq('driver_id', driver.id)
    .is('vendor_id', null)
    .in('status', ['en_route', 'arrived'])
    .maybeSingle()
  if (bookingError) {
    logger.error('driver.location_booking_lookup_failed', {
      requestId: response.locals.requestId,
      error: bookingError.message,
    })
    return response.status(500).json({ error: 'Driver location could not be associated with a delivery.' })
  }
  if (activeBooking) {
    emitRealtimeToBooking(activeBooking.id, 'booking.location.updated', {
      bookingId: activeBooking.id,
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
      accuracy: parsed.data.accuracy,
      recorded_at: new Date().toISOString(),
    })
  }
  response.status(204).send()
})

export default router
