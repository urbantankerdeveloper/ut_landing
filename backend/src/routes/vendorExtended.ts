import { databaseFailure } from '../lib/httpErrors.js'
import express, { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { authSupabase, supabase } from '../supabase.js'
import { emitBookingLifecycleEvent, emitRealtime, emitRealtimeToAdmins, emitRealtimeToBooking, emitRealtimeToUser, emitRealtimeToVendor } from '../services/realtime.js'
import { notifyCustomer } from '../services/customerNotifications.js'
import { notifyCustomerOfAssignment, notifyCustomerOfBookingPushStatus, notifyCustomerOfBookingStatus, notifyCustomerOfBookingWhatsApp } from '../services/bookingNotifications.js'
import { transitionBooking, type BookingStatus } from '../services/bookingLifecycle.js'
import { analyticsEventNames, recordAnalyticsEvent } from '../lib/analytics.js'
import { failure } from '../lib/httpErrors.js'
import { logger } from '../lib/logger.js'
import { otpMatches } from '../services/otp.js'
import { deliveryVerificationMethod } from '../services/deliveryVerification.js'
import { listWindow, sendList, type ListWindow } from '../lib/listParams.js'
import { config } from '../config.js'
import { createInvoiceIfEligible } from '../services/invoices.js'
import { getCachedVendorId } from '../services/authCache.js'
import { toE164IndianMobile } from '../lib/phone.js'
import { emitParentOrderUpdate } from '../services/multiServiceOrderUpdates.js'
import { notifyAssignedDriver } from '../services/driverDispatch.js'
const exactCount = (range: ListWindow) => (range.mode === 'paged' ? { count: 'exact' as const } : undefined)
const optionalCoordinateFields = {
  latitude: z.number().finite().min(-90).max(90).optional(),
  longitude: z.number().finite().min(-180).max(180).optional(),
}
function requireCoordinatePair(value: { latitude?: number; longitude?: number }, context: z.RefinementCtx) {
  if ((value.latitude === undefined) !== (value.longitude === undefined)) {
    context.addIssue({ code: 'custom', message: 'Latitude and longitude must be provided together.' })
  }
}
const legacyRouterAuth = (request: express.Request, response: express.Response, next: express.NextFunction) => config.featureFlags.AUTH_MOUNT_ONCE ? next() : requireAuth(request, response, next)
const router = Router(); router.use(legacyRouterAuth, requireRole('vendor'))
async function vendorId(userId: string) {
  if (config.featureFlags.AUTH_PROFILE_CACHE) return getCachedVendorId(userId)
  const { data } = await supabase.from('vendors').select('id').eq('owner_profile_id', userId).single()
  return data?.id
}
function ownedStoragePath(path: string, userId: string) { return path.startsWith(`${userId}/`) && !path.includes('..') }
const maxDeliveryOtpAttempts = 5
router.get('/profile', async (request, response) => {
  const { data, error } = await supabase.from('vendors').select('id,business_name,service_zone,latitude,longitude,verification,is_online').eq('owner_profile_id', request.authUser!.id).maybeSingle()
  if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 500)
  if (!data) return response.status(404).json({ error: 'Vendor profile not found' })
  response.json(data)
})
router.patch('/profile/location', async (_request, response) => response.status(403).json({ error: 'Vendor coordinates are managed by Urban Tanker operations.' }))
const statusMap: Record<string, string> = { Accepted: 'accepted', accepted: 'accepted', 'En route': 'en_route', en_route: 'en_route', Arrived: 'arrived', arrived: 'arrived', Delivered: 'delivered', delivered: 'delivered', Rejected: 'cancelled', rejected: 'cancelled', cancelled: 'cancelled' }
const vendorOrderMutationSchema = z.object({
  action: z.enum(['accept', 'reject', 'status', 'assign']),
  status: z.string().optional(),
  reason: z.string().trim().min(2).max(500).optional(),
  vehicleId: z.string().uuid().optional(),
  driverId: z.string().uuid().optional(),
  expectedStatus: z.enum(['pending_vendor', 'vendor_assigned', 'accepted', 'en_route', 'arrived', 'delivered', 'cancelled']).optional(),
  offlineMutationId: z.string().uuid().optional(),
}).superRefine((value, context) => {
  const requestedStatus = value.action === 'reject' ? 'cancelled' : value.action === 'status' && value.status ? statusMap[value.status] : undefined
  if (requestedStatus === 'cancelled' && !value.reason) context.addIssue({ code: 'custom', path: ['reason'], message: 'Cancellation reason is required' })
  if (value.offlineMutationId && (value.action !== 'status' || !value.expectedStatus)) {
    context.addIssue({ code: 'custom', path: ['expectedStatus'], message: 'Offline updates require a status transition and its original status.' })
  }
  if (value.offlineMutationId &&
      ((value.expectedStatus === 'accepted' && value.status !== 'en_route') ||
       (value.expectedStatus === 'en_route' && value.status !== 'arrived'))) {
    context.addIssue({ code: 'custom', path: ['status'], message: 'Offline transition does not match the saved status.' })
  }
})
async function ensureAssignmentForAcceptance(bookingId: string, vendor: string, vehicleId?: string, driverId?: string) {
  const { data, error } = await supabase.from('bookings').select('vendor_id,vehicle_id,driver_id').eq('id', bookingId).maybeSingle()
  if (error) return { assigned: false, conflict: false, error: error.message, vehicleId, driverId }
  if (!data || (data.vendor_id && data.vendor_id !== vendor)) return { assigned: false, conflict: true, vehicleId, driverId }
  const selectedVehicleId = vehicleId ?? data.vehicle_id ?? undefined
  const selectedDriverId = driverId ?? data.driver_id ?? undefined
  return { assigned: Boolean(selectedVehicleId && selectedDriverId), conflict: false, vehicleId: selectedVehicleId, driverId: selectedDriverId }
}
async function vendorOffer(ownerProfileId: string, bookingId: string) {
  const { data, error } = await supabase.from('notifications').select('id,event_type,payload').eq('recipient_id', ownerProfileId).in('event_type', ['vendor_order_created', 'vendor_order_taken']).order('created_at', { ascending: false }).limit(200)
  if (error) return { offer: null, error: error.message }
  const offer = (data ?? []).find((item) => (item.payload as { bookingId?: string } | null)?.bookingId === bookingId)
  return { offer: offer ?? null, error: null }
}
async function markOtherVendorOffersTaken(bookingId: string, winnerVendorId: string, reference: string) {
  const { data: winner } = await supabase.from('vendors').select('owner_profile_id').eq('id', winnerVendorId).maybeSingle()
  const { data: offers, error } = await supabase.from('notifications').select('id,recipient_id,payload').eq('event_type', 'vendor_order_created').limit(500)
  if (error) { logger.warn('vendor_order.offers_lookup_failed', { bookingId, error: error.message }); return }
  const matching = (offers ?? []).filter((offer) => (offer.payload as { bookingId?: string } | null)?.bookingId === bookingId)
  const losers = matching.filter((offer) => offer.recipient_id && offer.recipient_id !== winner?.owner_profile_id)
  for (const offer of losers) {
    const payload = { ...((offer.payload ?? {}) as Record<string, unknown>), outcome: 'accepted_elsewhere', winningVendorId: winnerVendorId }
    const { error: updateError } = await supabase.from('notifications').update({ event_type: 'vendor_order_taken', title: 'Order already accepted by another vendor', payload }).eq('id', offer.id)
    if (updateError) { logger.warn('vendor_order.offer_update_failed', { bookingId, error: updateError.message }); continue }
    const { data: vendor } = await supabase.from('vendors').select('id').eq('owner_profile_id', offer.recipient_id).maybeSingle()
    if (vendor) emitRealtimeToVendor(vendor.id, 'vendor.order.taken', { bookingId, reference, status: 'unavailable', message: 'Already accepted by another vendor.' })
  }
}
async function handleVendorOrderTransition(request: Request, response: Response) {
  const vendor = await vendorId(request.authUser!.id)
  if (!vendor) return response.status(404).json({ error: 'Vendor profile not found' })
  const parsed = vendorOrderMutationSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid order mutation' })
  const { data: current, error: currentError } = await supabase.from('bookings').select('*').eq('id', request.params.id).maybeSingle()
  if (currentError) return databaseFailure(response, 'vendorExtended.database_error', currentError, 500)
  if (!current) return response.status(404).json({ error: 'Booking not found' })
  let offlineMutation: Record<string, unknown> | null = null
  if (parsed.data.offlineMutationId) {
    const { data, error } = await supabase.from('offline_mutations')
      .select('*')
      .eq('id', parsed.data.offlineMutationId)
      .eq('actor_id', request.authUser!.id)
      .maybeSingle()
    if (error) return databaseFailure(response, 'vendor.offline_mutation_lookup_failed', error, 500)
    if (!data || data.mutation_type !== 'order_transition' || data.entity_type !== 'booking' || data.entity_id !== current.id) {
      return response.status(404).json({ error: 'Offline status update not found.' })
    }
    const savedPayload = data.payload as Record<string, unknown>
    if (
      savedPayload.action !== parsed.data.action ||
      savedPayload.status !== parsed.data.status ||
      savedPayload.expectedStatus !== parsed.data.expectedStatus
    ) {
      return response.status(409).json({ error: 'Offline update payload does not match the saved command.' })
    }
    if (data.conflict_status === 'applied') return response.json(data)
    if (data.conflict_status === 'discarded') return response.status(409).json({ error: 'Offline update was discarded.' })
    if (data.conflict_status === 'conflict') {
      return response.status(409).json({ error: data.last_error ?? 'Order status changed; review this update manually.' })
    }
    if (current.status === parsed.data.status && current.vendor_id === vendor) {
      const { data: appliedMutation, error: appliedError } = await supabase.from('offline_mutations')
        .update({ conflict_status: 'applied', server_version: 1, last_error: null, updated_at: new Date().toISOString() })
        .eq('id', data.id)
        .eq('actor_id', request.authUser!.id)
        .select()
        .single()
      if (appliedError) return databaseFailure(response, 'vendor.offline_mutation_update_failed', appliedError, 500)
      return response.json(appliedMutation)
    }
    const { data: claimed, error: claimError } = await supabase.from('offline_mutations')
      .update({ conflict_status: 'processing', last_error: null, updated_at: new Date().toISOString() })
      .eq('id', data.id)
      .eq('actor_id', request.authUser!.id)
      .eq('conflict_status', 'queued')
      .select()
      .maybeSingle()
    if (claimError) return databaseFailure(response, 'vendor.offline_mutation_claim_failed', claimError, 500)
    if (!claimed) {
      const { data: latest, error: latestError } = await supabase.from('offline_mutations')
        .select('*')
        .eq('id', data.id)
        .eq('actor_id', request.authUser!.id)
        .maybeSingle()
      if (latestError) return databaseFailure(response, 'vendor.offline_mutation_lookup_failed', latestError, 500)
      if (latest?.conflict_status === 'applied') return response.json(latest)
      if (latest?.conflict_status === 'processing') return response.status(202).json(latest)
      return response.status(409).json({ error: latest?.last_error ?? 'Offline update needs manual review.' })
    }
    offlineMutation = data
  }
  if (parsed.data.action === 'reject' && current.status === 'pending_vendor' && !current.vendor_id) {
    const { data: vendorProfile } = await supabase.from('vendors').select('owner_profile_id').eq('id', vendor).maybeSingle()
    if (!vendorProfile?.owner_profile_id) return response.status(404).json({ error: 'Vendor profile not found' })
    const { offer, error: offerError } = await vendorOffer(vendorProfile.owner_profile_id, current.id)
    if (offerError) return failure(response, 500, 'Order offer could not be checked.', 'vendor.offer_lookup_failed', offerError)
    if (!offer || offer.event_type !== 'vendor_order_created') return response.status(404).json({ error: 'Order offer not found' })
    const payload = { ...((offer.payload ?? {}) as Record<string, unknown>), outcome: 'declined', declineReason: parsed.data.reason }
    const { error } = await supabase.from('notifications').update({ event_type: 'vendor_order_declined', title: 'You declined this delivery request', payload }).eq('id', offer.id)
    if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 500)
    emitRealtimeToVendor(vendor, 'vendor.order.declined', { bookingId: current.id, reference: current.reference })
    return response.json({ id: current.id, status: 'Rejected' })
  }
  const requestedStatus = parsed.data.action === 'accept' ? 'accepted' : parsed.data.action === 'reject' ? 'cancelled' : parsed.data.status ? statusMap[parsed.data.status] : parsed.data.action === 'assign' ? 'vendor_assigned' : undefined
  if (parsed.data.action === 'status' && requestedStatus === 'accepted') return response.status(409).json({ error: 'Use accept to take this order.' })
  if (parsed.data.action === 'status' && requestedStatus === 'cancelled' && !current.vendor_id) return response.status(409).json({ error: 'Use reject to decline this order.' })
  if (!requestedStatus) return response.status(400).json({ error: 'Invalid order transition' })
  if (parsed.data.action === 'assign' && current.status === 'pending_vendor' && !current.vendor_id) return response.status(409).json({ error: 'Choose a vehicle and driver when accepting the shared order.' })
  let vehicleId = parsed.data.vehicleId ?? undefined
  let driverId = parsed.data.driverId ?? undefined
  if (parsed.data.action === 'accept') {
    const { data: vendorProfile } = await supabase.from('vendors').select('owner_profile_id').eq('id', vendor).maybeSingle()
    if (!vendorProfile?.owner_profile_id) return response.status(404).json({ error: 'Vendor profile not found' })
    if (!current.vendor_id) {
      const { offer, error: offerError } = await vendorOffer(vendorProfile.owner_profile_id, current.id)
      if (offerError) return failure(response, 500, 'Order offer could not be checked.', 'vendor.offer_lookup_failed', offerError)
      if (!offer || offer.event_type !== 'vendor_order_created') return response.status(404).json({ error: 'Order offer not found' })
    }
    const assignment = await ensureAssignmentForAcceptance(current.id, vendor, vehicleId, driverId)
    if (assignment.error) return response.status(500).json({ error: 'Booking assignment could not be verified' })
    if (assignment.conflict) {
      if (current.vendor_id && current.vendor_id !== vendor) return response.status(409).json({ error: 'Order already accepted by another vendor.' })
      return response.status(404).json({ error: 'Booking not found' })
    }
    if (!assignment.assigned) return response.status(409).json({ error: 'Select an approved fleet vehicle and driver before accepting the booking' })
    vehicleId = assignment.vehicleId
    driverId = assignment.driverId
  }
  const { data, error } = await transitionBooking({
    bookingId: current.id,
    actorId: request.authUser!.id,
    status: requestedStatus as BookingStatus,
    expectedStatus: parsed.data.expectedStatus as BookingStatus | undefined,
    cancellationReason: parsed.data.reason,
    vendorId: vendor,
    vehicleId,
    driverId,
  })
  if (error || !data) {
    const message = error?.message ?? 'Booking transition failed'
    let offlineConflictMessage: string | null = null
    if (offlineMutation) {
      offlineConflictMessage = /OFFLINE_STATUS_CONFLICT/.test(message)
        ? 'Order status changed since this update was saved. Review it before retrying.'
        : 'The saved order update could not be applied. Review it before retrying.'
      const { error: updateError } = await supabase.from('offline_mutations')
        .update({ conflict_status: 'conflict', last_error: offlineConflictMessage, updated_at: new Date().toISOString() })
        .eq('id', offlineMutation.id)
        .eq('actor_id', request.authUser!.id)
      if (updateError) return databaseFailure(response, 'vendor.offline_mutation_update_failed', updateError, 500)
    }
    if (offlineConflictMessage) return response.status(409).json({ error: offlineConflictMessage, code: 'OFFLINE_STATUS_CONFLICT' })
    if (parsed.data.action === 'accept' && /BOOKING_VENDOR_MISMATCH|INVALID_BOOKING_TRANSITION/.test(message)) return response.status(409).json({ error: 'Order already accepted by another vendor.' })
    return failure(response, message.includes('NOT_FOUND') ? 404 : 409, message.includes('NOT_FOUND') ? 'Booking not found.' : 'The booking cannot be updated in its current state.', 'vendor.transition_failed', error)
  }
  if (offlineMutation) {
    const { data: appliedMutation, error: updateError } = await supabase.from('offline_mutations')
      .update({ conflict_status: 'applied', server_version: 1, last_error: null, updated_at: new Date().toISOString() })
      .eq('id', offlineMutation.id)
      .eq('actor_id', request.authUser!.id)
      .select()
      .single()
    if (updateError) return databaseFailure(response, 'vendor.offline_mutation_update_failed', updateError, 500)
    offlineMutation = appliedMutation
  }
  const customerId = (data as { customer_id?: string }).customer_id
  if (requestedStatus === 'delivered') {
    try {
      await createInvoiceIfEligible(current.id)
    } catch (error) {
      logger.error('invoice.generation_failed', { bookingId: current.id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (requestedStatus === 'accepted') {
    void recordAnalyticsEvent(analyticsEventNames.vendorAccepted, { bookingId: current.id })
  }
  if (requestedStatus === 'cancelled') { const { data: vendorRecord } = await supabase.from('vendors').select('business_name').eq('id', vendor).maybeSingle(); void recordAnalyticsEvent(analyticsEventNames.rejected, { bookingId: current.id, vendorId: vendor, vendorName: vendorRecord?.business_name ?? 'Unknown vendor', reason: parsed.data.reason ?? 'Vendor rejected booking' }) }
  if (requestedStatus === 'delivered') void recordAnalyticsEvent(analyticsEventNames.delivered, { bookingId: current.id })
  emitRealtime('booking.updated', { bookingId: current.id, status: requestedStatus }, customerId)
  if (requestedStatus === 'delivered' && config.featureFlags.vendor_earnings_realtime_enabled) emitRealtimeToVendor(vendor, 'booking.updated', { bookingId: current.id, status: requestedStatus })
  if (requestedStatus === 'accepted') emitBookingLifecycleEvent('booking.vendor_accepted', { bookingId: current.id, vendorId: vendor, reference: current.reference }, customerId)
  if (requestedStatus === 'delivered') emitBookingLifecycleEvent('booking.delivered', { bookingId: current.id, reference: current.reference, deliveredAt: new Date().toISOString() }, customerId)
  if (customerId) emitRealtimeToUser(customerId, 'notification.created', { bookingId: current.id, status: requestedStatus })
  if (requestedStatus === 'accepted') {
    await markOtherVendorOffersTaken(current.id, vendor, current.reference)
    await shareAssignment(data as Record<string, unknown>)
    if (typeof (data as { driver_id?: unknown }).driver_id === 'string') {
      try {
        await notifyAssignedDriver(
          (data as { driver_id: string }).driver_id,
          current.id,
          current.reference,
        )
      } catch (notificationError) {
        logger.error('vendor.driver_assignment_notification_failed', {
          bookingId: current.id,
          error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
        })
      }
    }
  } else if (requestedStatus === 'delivered') {
    void notifyCustomerOfBookingPushStatus(current.id, 'delivered')
    void notifyCustomerOfBookingWhatsApp(current.id, 'delivery_confirmation', {
      reference: current.reference ?? current.id,
    })
  } else if (requestedStatus === 'vendor_assigned' || requestedStatus === 'en_route' || requestedStatus === 'arrived' || requestedStatus === 'cancelled') {
    void notifyCustomerOfBookingStatus(current.id, requestedStatus)
  }
  return response.json(offlineMutation ?? data)
}
async function shareAssignment(data: Record<string, unknown>) { try { await notifyCustomerOfAssignment(data as Parameters<typeof notifyCustomerOfAssignment>[0]) } catch (error) { logger.warn('booking.assignment_notification_failed', { bookingId: data.id, error: error instanceof Error ? error.message : 'Unknown error' }) } }
router.post('/offline-mutations', async (request, response) => {
  const parsed = z.object({
    id: z.string().uuid().optional(),
    mutationType: z.string().min(2),
    entityType: z.string().min(2),
    entityId: z.string().uuid().optional(),
    payload: z.record(z.string(), z.unknown()).default({}),
    clientVersion: z.number().int().positive().default(1),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid offline mutation' })
  if (parsed.data.mutationType === 'order_transition' || parsed.data.mutationType === 'fulfilment_transition') {
    const payload = z.object({
      action: z.literal('status'),
      status: z.enum(['en_route', 'arrived']),
      expectedStatus: z.enum(['accepted', 'en_route']),
    }).strict().superRefine((value, context) => {
      if ((value.expectedStatus === 'accepted' && value.status !== 'en_route') ||
          (value.expectedStatus === 'en_route' && value.status !== 'arrived')) {
        context.addIssue({ code: 'custom', message: 'Status transition precondition does not match.' })
      }
    }).safeParse(parsed.data.payload)
    const expectedEntityType = parsed.data.mutationType === 'order_transition' ? 'booking' : 'fulfilment'
    if (!parsed.data.id || parsed.data.entityType !== expectedEntityType || !parsed.data.entityId || !payload.success) {
      return response.status(400).json({ error: 'Only status transitions with an original status can be queued.' })
    }
    const { data: existing, error: lookupError } = await supabase.from('offline_mutations')
      .select('*')
      .eq('id', parsed.data.id)
      .maybeSingle()
    if (lookupError) return databaseFailure(response, 'vendorExtended.database_error', lookupError, 500)
    if (existing) {
      const savedPayload = existing.payload as Record<string, unknown>
      if (
        existing.actor_id !== request.authUser!.id ||
        existing.mutation_type !== parsed.data.mutationType ||
        existing.entity_type !== parsed.data.entityType ||
        existing.entity_id !== parsed.data.entityId ||
        savedPayload.action !== payload.data.action ||
        savedPayload.status !== payload.data.status ||
        savedPayload.expectedStatus !== payload.data.expectedStatus
      ) return response.status(409).json({ error: 'Mutation ID is already bound to another command.' })
      return response.json(existing)
    }
    const { data, error } = await supabase.from('offline_mutations').insert({
      id: parsed.data.id,
      actor_id: request.authUser!.id,
      mutation_type: parsed.data.mutationType,
      entity_type: parsed.data.entityType,
      entity_id: parsed.data.entityId,
      payload: parsed.data.payload,
      client_version: parsed.data.clientVersion,
    }).select().single()
    if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 400)
    return response.status(200).json(data)
  }
  const { data, error } = await supabase.from('offline_mutations').insert({
    actor_id: request.authUser!.id,
    mutation_type: parsed.data.mutationType,
    entity_type: parsed.data.entityType,
    entity_id: parsed.data.entityId,
    payload: parsed.data.payload,
    client_version: parsed.data.clientVersion,
  }).select().single()
  if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 400)
  response.status(201).json(data)
})
router.get('/offline-mutations', async (request, response) => { const { data, error } = await supabase.from('offline_mutations').select('*').eq('actor_id', request.authUser!.id).order('created_at', { ascending: false }).limit(100); if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 500); response.json(data ?? []) })

async function replayOfflineFulfilmentMutation(
  request: Request,
  response: Response,
  mutation: Record<string, unknown>,
) {
  const vendor = await vendorId(request.authUser!.id)
  if (!vendor) return response.status(404).json({ error: 'Vendor profile not found.' })
  const payload = z.object({
    action: z.literal('status'),
    status: z.enum(['en_route', 'arrived']),
    expectedStatus: z.enum(['accepted', 'en_route']),
  }).superRefine((value, context) => {
    if ((value.expectedStatus === 'accepted' && value.status !== 'en_route') ||
        (value.expectedStatus === 'en_route' && value.status !== 'arrived')) {
      context.addIssue({ code: 'custom', message: 'Status transition precondition does not match.' })
    }
  }).safeParse(mutation.payload)
  if (!payload.success || typeof mutation.id !== 'string' || typeof mutation.entity_id !== 'string') {
    return response.status(400).json({ error: 'Saved fulfilment update is invalid.' })
  }
  const { data: currentFulfilment, error: currentError } = await supabase.from('order_fulfilments')
    .select('status')
    .eq('id', mutation.entity_id)
    .eq('vendor_id', vendor)
    .maybeSingle()
  if (currentError) return databaseFailure(response, 'vendor.offline_fulfilment_lookup_failed', currentError, 500)
  if (currentFulfilment?.status === payload.data.status) {
    const { data: appliedMutation, error: appliedError } = await supabase.from('offline_mutations')
      .update({ conflict_status: 'applied', server_version: 1, last_error: null, updated_at: new Date().toISOString() })
      .eq('id', mutation.id)
      .eq('actor_id', request.authUser!.id)
      .select()
      .single()
    if (appliedError) return databaseFailure(response, 'vendor.offline_mutation_update_failed', appliedError, 500)
    return response.json(appliedMutation)
  }
  const { data: claimed, error: claimError } = await supabase.from('offline_mutations')
    .update({ conflict_status: 'processing', last_error: null, updated_at: new Date().toISOString() })
    .eq('id', mutation.id)
    .eq('actor_id', request.authUser!.id)
    .eq('conflict_status', 'queued')
    .select()
    .maybeSingle()
  if (claimError) return databaseFailure(response, 'vendor.offline_mutation_claim_failed', claimError, 500)
  if (!claimed) {
    const { data: latest, error: latestError } = await supabase.from('offline_mutations')
      .select('*')
      .eq('id', mutation.id)
      .eq('actor_id', request.authUser!.id)
      .maybeSingle()
    if (latestError) return databaseFailure(response, 'vendor.offline_mutation_lookup_failed', latestError, 500)
    if (latest?.conflict_status === 'applied') return response.json(latest)
    if (latest?.conflict_status === 'processing') return response.status(202).json(latest)
    return response.status(409).json({ error: latest?.last_error ?? 'Offline update needs manual review.' })
  }

  const { data: outcome, error } = await supabase.rpc('transition_multi_service_fulfilment_if_status', {
    p_fulfilment_id: mutation.entity_id,
    p_vendor_id: vendor,
    p_expected_status: payload.data.expectedStatus,
    p_next_status: payload.data.status,
  })
  if (error || !(outcome as { updated?: boolean } | null)?.updated) {
    const reason = (outcome as { reason?: string } | null)?.reason
    const message = reason === 'status_conflict'
      ? 'Fulfilment status changed since this update was saved. Review it before retrying.'
      : 'The saved fulfilment update could not be applied. Review it before retrying.'
    const { error: updateError } = await supabase.from('offline_mutations')
      .update({ conflict_status: 'conflict', last_error: message, updated_at: new Date().toISOString() })
      .eq('id', mutation.id)
      .eq('actor_id', request.authUser!.id)
    if (updateError) return databaseFailure(response, 'vendor.offline_mutation_update_failed', updateError, 500)
    return response.status(409).json({ error: message })
  }
  const appliedOutcome = outcome as { updated: true; orderId?: string }
  const { data: appliedMutation, error: updateError } = await supabase.from('offline_mutations')
    .update({ conflict_status: 'applied', server_version: 1, last_error: null, updated_at: new Date().toISOString() })
    .eq('id', mutation.id)
    .eq('actor_id', request.authUser!.id)
    .select()
    .single()
  if (updateError) return databaseFailure(response, 'vendor.offline_mutation_update_failed', updateError, 500)
  if (appliedOutcome.orderId) await emitParentOrderUpdate(appliedOutcome.orderId)
  return response.json(appliedMutation)
}

async function replayOfflineMutation(request: Request, response: Response, allowConflict: boolean) {
  const { data, error } = await supabase.from('offline_mutations')
    .select('*')
    .eq('id', request.params.id)
    .eq('actor_id', request.authUser!.id)
    .maybeSingle()
  if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 500)
  if (!data) return response.status(404).json({ error: 'Offline update not found.' })
  const isBookingTransition = data.mutation_type === 'order_transition' && data.entity_type === 'booking'
  const isFulfilmentTransition = data.mutation_type === 'fulfilment_transition' && data.entity_type === 'fulfilment'
  if ((!isBookingTransition && !isFulfilmentTransition) || !data.entity_id) {
    return response.status(409).json({ error: 'This saved update type cannot be replayed.' })
  }
  if (data.conflict_status === 'applied') return response.json(data)
  if (data.conflict_status === 'discarded') return response.status(409).json({ error: 'Offline update was discarded.' })
  if (data.conflict_status === 'conflict' && !allowConflict) {
    return response.status(409).json({ error: data.last_error ?? 'Review this update manually before retrying.' })
  }
  if (data.conflict_status === 'processing') {
    const staleBefore = new Date(Date.now() - 5 * 60_000).toISOString()
    const { data: released, error: releaseError } = await supabase.from('offline_mutations')
      .update({ conflict_status: 'queued', updated_at: new Date().toISOString() })
      .eq('id', data.id)
      .eq('actor_id', request.authUser!.id)
      .eq('conflict_status', 'processing')
      .lt('updated_at', staleBefore)
      .select()
      .maybeSingle()
    if (releaseError) return databaseFailure(response, 'vendor.offline_mutation_release_failed', releaseError, 500)
    if (!released) return response.status(202).json(data)
  }
  if (data.conflict_status === 'conflict' && allowConflict) {
    const { error: resetError } = await supabase.from('offline_mutations')
      .update({ conflict_status: 'queued', last_error: null, updated_at: new Date().toISOString() })
      .eq('id', data.id)
      .eq('actor_id', request.authUser!.id)
      .eq('conflict_status', 'conflict')
    if (resetError) return databaseFailure(response, 'vendor.offline_mutation_retry_failed', resetError, 500)
  }
  if (isFulfilmentTransition) return replayOfflineFulfilmentMutation(request, response, data)
  request.params.id = data.entity_id
  request.body = { ...(data.payload as Record<string, unknown>), offlineMutationId: data.id }
  return handleVendorOrderTransition(request, response)
}
router.post('/offline-mutations/:id/replay', async (request, response) => replayOfflineMutation(request, response, false))
router.post('/offline-mutations/:id/retry', async (request, response) => replayOfflineMutation(request, response, true))
router.delete('/offline-mutations/:id', async (request, response) => {
  const { data: mutation, error: lookupError } = await supabase.from('offline_mutations')
    .select('conflict_status')
    .eq('id', request.params.id)
    .eq('actor_id', request.authUser!.id)
    .maybeSingle()
  if (lookupError) return databaseFailure(response, 'vendorExtended.database_error', lookupError, 500)
  if (!mutation) return response.status(404).json({ error: 'Offline update not found.' })
  if (mutation.conflict_status === 'applied') return response.status(409).json({ error: 'An applied update cannot be discarded.' })
  if (mutation.conflict_status === 'processing') return response.status(409).json({ error: 'An update being processed cannot be discarded.' })
  const { error } = await supabase.from('offline_mutations')
    .update({ conflict_status: 'discarded', updated_at: new Date().toISOString() })
    .eq('id', request.params.id)
    .eq('actor_id', request.authUser!.id)
  if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 400)
  response.status(204).send()
})
router.patch('/orders/:id/transition', handleVendorOrderTransition)
router.patch('/orders/:id', handleVendorOrderTransition)
router.post('/location', async (request, response) => { const vendor = await vendorId(request.authUser!.id); const parsed = z.object({ bookingId: z.string().uuid(), latitude: z.number().finite().min(-90).max(90), longitude: z.number().finite().min(-180).max(180), accuracy: z.number().finite().nonnegative().optional() }).safeParse(request.body); if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid location' }); const { data: booking, error: bookingError } = await supabase.from('bookings').select('id,status').eq('id', parsed.data.bookingId).eq('vendor_id', vendor).single(); if (bookingError || !booking) return response.status(404).json({ error: 'Vendor booking not found' }); if (!['en_route', 'arrived'].includes(booking.status)) return response.status(409).json({ error: 'Location updates are only allowed while a booking is en route or arrived' }); const { data, error } = await supabase.from('vendor_location_updates').insert({ booking_id: parsed.data.bookingId, vendor_id: vendor, latitude: parsed.data.latitude, longitude: parsed.data.longitude, accuracy_metres: parsed.data.accuracy }).select().single(); if (error) return databaseFailure(response, 'vendor.location_failed', error, 400); const locationPayload = { bookingId: parsed.data.bookingId, latitude: parsed.data.latitude, longitude: parsed.data.longitude, accuracy: parsed.data.accuracy, recorded_at: data.recorded_at }; emitRealtimeToBooking(parsed.data.bookingId, 'booking.location.updated', locationPayload); emitRealtimeToAdmins('booking.location.updated', locationPayload); response.status(201).json(data) })
router.patch('/vehicles/:id', async (request, response) => { const vendor = await vendorId(request.authUser!.id); const parsed = z.object({ registrationNumber: z.string().min(3).optional(), capacityLitres: z.number().int().positive().optional(), isActive: z.boolean().optional() }).safeParse(request.body); if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid vehicle update' }); const { data, error } = await supabase.from('vehicles').update(Object.fromEntries(Object.entries({ registration_number: parsed.data.registrationNumber, capacity_litres: parsed.data.capacityLitres, is_active: parsed.data.isActive }).filter(([, value]) => value !== undefined))).eq('id', request.params.id).eq('vendor_id', vendor).select().single(); if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 400); response.json(data) })
router.post('/vehicles', async (request, response) => { const vendor = await vendorId(request.authUser!.id); const parsed = z.object({ registrationNumber: z.string().min(3).max(40), capacityLitres: z.number().int().positive(), isActive: z.boolean().default(true) }).safeParse(request.body); if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid vehicle' }); const { data, error } = await supabase.from('vehicles').insert({ vendor_id: vendor, registration_number: parsed.data.registrationNumber, capacity_litres: parsed.data.capacityLitres, is_active: parsed.data.isActive }).select().single(); if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 400); response.status(201).json(data) })
router.patch('/drivers/:id', async (request, response) => { const vendor = await vendorId(request.authUser!.id); const parsed = z.object({ name: z.string().min(2).optional(), mobileE164: z.string().regex(/^\d{10}$/).optional(), licenceNumber: z.string().min(3).optional(), isActive: z.boolean().optional(), ...optionalCoordinateFields }).superRefine(requireCoordinatePair).safeParse(request.body); if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid driver update' }); const { data, error } = await supabase.from('drivers').update(Object.fromEntries(Object.entries({ name: parsed.data.name, mobile_e164: parsed.data.mobileE164, licence_number: parsed.data.licenceNumber, is_active: parsed.data.isActive, latitude: parsed.data.latitude, longitude: parsed.data.longitude }).filter(([, value]) => value !== undefined))).eq('id', request.params.id).eq('vendor_id', vendor).select().single(); if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 400); response.json(data) })
router.post('/drivers', async (request, response) => {
  const vendor = await vendorId(request.authUser!.id)
  const parsed = z.object({
    name: z.string().min(2).max(80),
    mobileE164: z.string().regex(/^\d{10}$/),
    licenceNumber: z.string().min(3).max(60),
    email: z.string().trim().email().optional(),
    isActive: z.boolean().default(false),
    ...optionalCoordinateFields,
  }).superRefine(requireCoordinatePair).safeParse(request.body)
  if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid driver' })

  const phoneE164 = toE164IndianMobile(parsed.data.mobileE164)
  let driverProfile: { id: string; full_name: string | null } | null = null
  if (parsed.data.email) {
    const { data: identities, error: identityLookupError } = await supabase.rpc('auth_user_by_email', {
      p_email: parsed.data.email.trim().toLowerCase(),
    })
    if (identityLookupError) return databaseFailure(response, 'vendorExtended.driver_identity_lookup_failed', identityLookupError, 500)
    const identity = (identities as Array<{ id: string; email_confirmed: boolean }> | null)?.[0]
    if (!identity?.email_confirmed) return response.status(409).json({ error: 'No email-verified Driver Partner account was found for that email.' })
    const { data, error: profileError } = await supabase
      .from('profiles')
      .select('id,full_name')
      .eq('id', identity.id)
      .eq('role', 'driver')
      .eq('approval_status', 'approved')
      .maybeSingle()
    if (profileError) return databaseFailure(response, 'vendorExtended.driver_profile_lookup_failed', profileError, 500)
    driverProfile = data
  } else {
    const { data, error: profileError } = await supabase
      .from('profiles')
      .select('id,full_name')
      .eq('phone_e164', phoneE164)
      .eq('phone_verified', true)
      .eq('role', 'driver')
      .eq('approval_status', 'approved')
      .maybeSingle()
    if (profileError) return databaseFailure(response, 'vendorExtended.driver_profile_lookup_failed', profileError, 500)
    driverProfile = data
  }

  let authUserId: string | null = null
  if (driverProfile) {
    const { data: identity, error: identityError } = await authSupabase.auth.admin.getUserById(driverProfile.id)
    if (identityError) return databaseFailure(response, 'vendorExtended.driver_identity_lookup_failed', identityError, 500)
    const requestedLicence = identity.user?.user_metadata?.driver_licence_number
    if (
      typeof requestedLicence === 'string' &&
      requestedLicence.trim().toLowerCase() !== parsed.data.licenceNumber.trim().toLowerCase()
    ) {
      return response.status(409).json({ error: 'The driving licence number does not match the approved driver request.' })
    }
    authUserId = driverProfile.id
  }

  const { data, error } = await supabase.from('drivers').insert({
    vendor_id: vendor,
    ...(authUserId ? { auth_user_id: authUserId } : {}),
    name: parsed.data.name,
    mobile_e164: parsed.data.mobileE164,
    licence_number: parsed.data.licenceNumber,
    latitude: parsed.data.latitude,
    longitude: parsed.data.longitude,
    is_active: parsed.data.isActive,
  }).select().single()
  if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 400)
  response.status(201).json(data)
})
router.post('/orders/:id/delivery/verify', async (request, response) => {
  const vendor = await vendorId(request.authUser!.id)
  const parsed = z.object({
    otp: z.string().regex(/^\d{6}$/).optional(),
    proofPath: z.string().trim().min(1).max(250).optional(),
  }).safeParse(request.body)
  if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid delivery verification' })
  if (parsed.data.proofPath && !ownedStoragePath(parsed.data.proofPath, request.authUser!.id)) {
    return response.status(400).json({ error: 'Delivery proof must be uploaded from your account.' })
  }

  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id,status,customer_id,reference,driver_id,delivery_otp_hash,delivery_otp_expires_at,delivery_otp_attempts,delivery_otp_sms_sent')
    .eq('id', request.params.id)
    .eq('vendor_id', vendor)
    .single()
  if (bookingError || !booking) return response.status(404).json({ error: 'Vendor booking not found' })
  if (booking.status !== 'arrived') return response.status(409).json({ error: 'Booking is not ready for delivery verification' })
  if (booking.driver_id) {
    const { data: linkedDriver, error: linkedDriverError } = await supabase
      .from('drivers')
      .select('auth_user_id')
      .eq('id', booking.driver_id)
      .maybeSingle()
    if (linkedDriverError) {
      return databaseFailure(response, 'vendor.delivery_driver_lookup_failed', linkedDriverError, 500)
    }
    if (linkedDriver?.auth_user_id) {
      return response.status(409).json({
        error: 'The assigned delivery partner must verify this order in their app.',
      })
    }
  }

  const verificationMethod = deliveryVerificationMethod({
    otp: parsed.data.otp,
    smsSent: booking.delivery_otp_sms_sent,
    proofPath: parsed.data.proofPath,
  })
  if (!verificationMethod) {
    return response.status(400).json({
      error: 'Enter the customer OTP. A delivery photo can replace it only when the OTP SMS was not sent.',
    })
  }

  if (parsed.data.proofPath) {
    const inspection = await inspectStoredUpload(parsed.data.proofPath)
    if (!inspection.valid && inspection.reason === 'unavailable') {
      logger.error('vendor.delivery_proof_verification_unavailable', { requestId: response.locals.requestId })
      return response.status(503).json({ error: 'The delivery proof could not be verified. Please try again.' })
    }
    if (!inspection.valid || !inspection.contentType.startsWith('image/')) {
      return response.status(400).json({ error: 'Delivery proof must be a valid image up to 5 MB.' })
    }
  }

  if (verificationMethod === 'otp') {
    if (!parsed.data.otp) return response.status(400).json({ error: 'Enter the customer OTP.' })
    if (!booking.delivery_otp_hash || !booking.delivery_otp_expires_at || new Date(booking.delivery_otp_expires_at).getTime() < Date.now()) {
      return response.status(400).json({ error: 'Delivery OTP is missing or expired' })
    }

    const attempts = Number(booking.delivery_otp_attempts ?? 0)
    if (attempts >= maxDeliveryOtpAttempts) {
      return response.status(429).json({ error: 'Too many incorrect attempts. Ask the customer for a new delivery code.' })
    }
    const { data: claimed, error: claimError } = await supabase
      .from('bookings')
      .update({ delivery_otp_attempts: attempts + 1 })
      .eq('id', booking.id)
      .eq('delivery_otp_attempts', attempts)
      .select('id')
      .maybeSingle()
    if (claimError) return databaseFailure(response, 'vendor.delivery_attempt_failed', claimError, 500)
    if (!claimed) return response.status(409).json({ error: 'Please submit the delivery code again.' })
    if (!otpMatches(booking.delivery_otp_hash, parsed.data.otp)) {
      return response.status(400).json({ error: 'Invalid delivery OTP' })
    }
  }

  if (parsed.data.proofPath) {
    const { error: proofError } = await supabase.from('documents').insert({
      owner_type: 'booking',
      owner_id: booking.id,
      document_type: 'delivery_proof',
      object_key: parsed.data.proofPath,
      verification: 'submitted',
    })
    if (proofError) return response.status(400).json({ error: 'Delivery proof could not be registered' })
  }

  const { data, error } = await transitionBooking({
    bookingId: booking.id,
    actorId: request.authUser!.id,
    status: 'delivered',
    vendorId: vendor,
  })
  if (error || !data) {
    return failure(response, 409, 'Delivery could not be completed.', 'vendor.delivery_transition_failed', error)
  }
  try {
    await createInvoiceIfEligible(booking.id)
  } catch (invoiceError) {
    logger.error('invoice.generation_failed', { bookingId: booking.id, error: invoiceError instanceof Error ? invoiceError.message : String(invoiceError) })
  }
  emitRealtime('booking.updated', { bookingId: booking.id, status: 'delivered' }, booking.customer_id ?? undefined)
  if (config.featureFlags.vendor_earnings_realtime_enabled) emitRealtimeToVendor(vendor, 'booking.updated', { bookingId: booking.id, status: 'delivered' })
  emitBookingLifecycleEvent('booking.delivered', { bookingId: booking.id, reference: booking.reference, deliveredAt: new Date().toISOString() }, booking.customer_id ?? undefined)
  const { error: clearError } = await supabase
    .from('bookings')
    .update({
      delivery_otp_hash: null,
      delivery_otp_expires_at: null,
      delivery_otp_sms_sent: null,
    })
    .eq('id', booking.id)
    .eq('status', 'delivered')
  if (clearError) return response.status(500).json({ error: 'Delivery completed but OTP cleanup failed' })

  if (booking.customer_id) {
    await notifyCustomer({
      customerId: booking.customer_id,
      eventType: 'booking_delivered',
      title: 'Delivery completed',
      detail: 'Your Urban Tanker delivery is complete.',
      bookingId: booking.id,
    })
    void notifyCustomerOfBookingWhatsApp(booking.id, 'delivery_confirmation', {
      reference: booking.reference ?? booking.id,
    })
  }
  response.json(data)
})
router.post('/attendance', async (request, response) => { const vendor = await vendorId(request.authUser!.id); const parsed = z.object({ driverId: z.string().uuid(), status: z.enum(['present','absent','on_leave']), date: z.string() }).safeParse(request.body); if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid attendance' }); const { data: driver, error: driverError } = await supabase.from('drivers').select('id').eq('id', parsed.data.driverId).eq('vendor_id', vendor).maybeSingle(); if (driverError) return databaseFailure(response, 'vendor.attendance_driver_failed', driverError, 500); if (!driver) return response.status(404).json({ error: 'Driver not found' }); const { data, error } = await supabase.from('driver_attendance').upsert({ vendor_id: vendor, driver_id: parsed.data.driverId, status: parsed.data.status, attendance_date: parsed.data.date }, { onConflict: 'driver_id,attendance_date' }).select().single(); if (error) return databaseFailure(response, 'vendor.attendance_failed', error, 400); response.status(201).json(data) })
router.get('/attendance', async (request, response) => { const vendor = await vendorId(request.authUser!.id); if (!vendor) return response.status(404).json({ error: 'Vendor profile not found' }); const parsed = z.object({ driverId: z.string().uuid().optional(), date: z.string().optional() }).safeParse(request.query); if (!parsed.success) return response.status(400).json({ error: 'Invalid attendance filter' }); let query = supabase.from('driver_attendance').select('*').eq('vendor_id', vendor).order('attendance_date', { ascending: false }).limit(200); if (parsed.data.driverId) query = query.eq('driver_id', parsed.data.driverId); if (parsed.data.date) query = query.eq('attendance_date', parsed.data.date); const { data, error } = await query; if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 500); response.json(data ?? []) })
router.get('/complaints', async (request, response) => { const vendor = await vendorId(request.authUser!.id); if (!vendor) return response.status(404).json({ error: 'Vendor profile not found' }); const listRange = listWindow(request.query); const { data, error, count } = await supabase.from('complaints').select('*', exactCount(listRange)).eq('vendor_id', vendor).order('created_at', { ascending: false }).range(listRange.from, listRange.to); if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 500); sendList(response, listRange, data ?? [], count) })
router.post('/complaints', async (request, response) => { const vendor = await vendorId(request.authUser!.id); const parsed = z.object({ subject: z.string().min(2).max(120), bookingId: z.string().uuid(), message: z.string().min(2).max(2000) }).safeParse(request.body); if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid complaint' }); const { data: owned, error: ownedError } = await supabase.from('bookings').select('id').eq('id', parsed.data.bookingId).eq('vendor_id', vendor).maybeSingle(); if (ownedError) return databaseFailure(response, 'vendor.complaint_booking_failed', ownedError, 500); if (!owned) return response.status(404).json({ error: 'Vendor booking not found' }); const { data, error } = await supabase.from('complaints').insert({ vendor_id: vendor, booking_id: parsed.data.bookingId, subject: parsed.data.subject, message: parsed.data.message, status: 'open' }).select().single(); if (error) return databaseFailure(response, 'vendor.complaint_failed', error, 400); response.status(201).json(data) })
router.patch('/complaints/:id', async (request, response) => { const vendor = await vendorId(request.authUser!.id); const parsed = z.object({ status: z.enum(['open', 'in_progress', 'resolved']), resolution: z.string().min(2).max(2000) }).safeParse(request.body); if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid complaint update' }); const { data, error } = await supabase.from('complaints').update({ status: parsed.data.status, response: parsed.data.resolution }).eq('id', request.params.id).eq('vendor_id', vendor).select().single(); if (error) return databaseFailure(response, 'vendor.complaint_update_failed', error, 400); response.json(data) })
router.get('/documents', async (request, response) => { const vendor = await vendorId(request.authUser!.id); if (!vendor) return response.status(404).json({ error: 'Vendor profile not found' }); const listRange = listWindow(request.query); const { data, error, count } = await supabase.from('documents').select('*', exactCount(listRange)).eq('owner_type', 'vendor').eq('owner_id', vendor).order('created_at', { ascending: false }).range(listRange.from, listRange.to); if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 500); sendList(response, listRange, data ?? [], count) })
router.post('/documents', async (request, response) => {
  const vendor = await vendorId(request.authUser!.id)
  const parsed = z.object({ documentType: z.string().min(2).max(60), objectKey: z.string().min(3).max(250), expiresOn: z.string().date().optional() }).safeParse(request.body)
  if (!vendor || !parsed.success || !ownedStoragePath(parsed.data.objectKey, request.authUser!.id)) return response.status(400).json({ error: 'Invalid document' })
  const inspection = await inspectStoredUpload(parsed.data.objectKey)
  if (!inspection.valid && inspection.reason === 'unavailable') {
    logger.error('vendor.document_verification_unavailable', { requestId: response.locals.requestId })
    return response.status(503).json({ error: 'The document could not be verified. Please try again.' })
  }
  if (!inspection.valid) return response.status(400).json({ error: 'The document must be a valid supported file within its size limit.' })
  const { data, error } = await supabase.from('documents').insert({ owner_type: 'vendor', owner_id: vendor, document_type: parsed.data.documentType, object_key: parsed.data.objectKey, expires_on: parsed.data.expiresOn, verification: 'pending' }).select().single()
  if (error) return databaseFailure(response, 'vendor.document_failed', error, 400)
  response.status(201).json(data)
})
router.patch('/documents/:id', async (request, response) => { const vendor = await vendorId(request.authUser!.id); const parsed = z.object({ expiresOn: z.string().date().optional() }).safeParse(request.body); if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid document update' }); const { data, error } = await supabase.from('documents').update(Object.fromEntries(Object.entries({ expires_on: parsed.data.expiresOn }).filter(([, value]) => value !== undefined))).eq('id', request.params.id).eq('owner_type', 'vendor').eq('owner_id', vendor).select().single(); if (error) return databaseFailure(response, 'vendor.document_update_failed', error, 400); response.json(data) })
router.post('/payouts/request', async (request, response) => { const vendor = await vendorId(request.authUser!.id); const parsed = z.object({ amount: z.number().positive().max(10_000_000) }).safeParse(request.body); if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid payout request' }); const amountPaise = Math.round(parsed.data.amount * 100); if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || Math.abs(parsed.data.amount * 100 - amountPaise) > 1e-6) return response.status(400).json({ error: 'Enter an amount with at most two decimal places.' }); const { data: rows, error: rowsError } = await supabase.from('vendor_payouts').select('amount,status,period_start').eq('vendor_id', vendor).neq('status', 'failed'); if (rowsError) return databaseFailure(response, 'vendor.payout_lookup_failed', rowsError, 500); const toPaise = (value: unknown) => Math.round(Number(value ?? 0) * 100); const settledPaise = (rows ?? []).filter((row) => row.period_start).reduce((sum, row) => sum + toPaise(row.amount), 0); const requestedPaise = (rows ?? []).filter((row) => !row.period_start).reduce((sum, row) => sum + toPaise(row.amount), 0); if ((rows ?? []).some((row) => !row.period_start && ['pending', 'processing'].includes(row.status))) return response.status(409).json({ error: 'You already have a payout request awaiting review.' }); if (amountPaise > settledPaise - requestedPaise) return response.status(400).json({ error: 'The requested amount is more than your settled earnings.' }); const { data, error } = await supabase.from('vendor_payouts').insert({ vendor_id: vendor, amount: amountPaise / 100, status: 'pending' }).select().single(); if (error) return databaseFailure(response, 'vendor.payout_request_failed', error, 400); response.status(201).json(data) })
router.post('/orders/:id/delivery/realtime', async (request, response) => { const vendor = await vendorId(request.authUser!.id); if (!vendor) return response.status(404).json({ error: 'Vendor profile not found' }); const { data: booking } = await supabase.from('bookings').select('id,customer_id,status').eq('id', request.params.id).eq('vendor_id', vendor).single(); if (!booking) return response.status(404).json({ error: 'Booking not found' }); if (booking.status === 'delivered' && booking.customer_id) { try { await notifyCustomer({ customerId: booking.customer_id, eventType: 'delivery_completed', title: 'Delivery completed', detail: 'Your delivery has been verified and completed.', bookingId: booking.id }) } catch { /* Delivery is complete even if notification persistence is temporarily unavailable. */ } } response.status(204).send() })
router.patch('/services/:code/availability', async (request, response) => { const vendor = await vendorId(request.authUser!.id); const parsed = z.object({ enabled: z.boolean() }).safeParse(request.body); if (!vendor || !parsed.success) return response.status(400).json({ error: 'Invalid service availability' }); const { data, error } = await supabase.from('vendor_service_availability').upsert({ vendor_id: vendor, service_code: request.params.code, is_enabled: parsed.data.enabled, updated_at: new Date().toISOString() }, { onConflict: 'vendor_id,service_code' }).select().single(); if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 400); response.json(data) })
router.post('/services', async (_request, response) => response.status(403).json({ error: 'Only Urban Tanker operations can add services.' }))
router.get('/notifications', async (request, response) => { const listRange = listWindow(request.query); const { data, error, count } = await supabase.from('notifications').select('*', exactCount(listRange)).eq('recipient_id', request.authUser!.id).order('created_at', { ascending: false }).range(listRange.from, listRange.to); if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 500); sendList(response, listRange, data ?? [], count) })
router.patch('/notifications/:id/read', async (request, response) => { const { data, error } = await supabase.from('notifications').update({ read_at: new Date().toISOString() }).eq('id', request.params.id).eq('recipient_id', request.authUser!.id).select().single(); if (error) return databaseFailure(response, 'vendorExtended.database_error', error, 400); response.json(data) })
export default router
