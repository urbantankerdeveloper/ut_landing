import { databaseFailure } from '../lib/httpErrors.js'
import { z } from 'zod'
import express, { Router } from 'express'
import { requireAdminScope, requireAuth, requireRole } from '../middleware/auth.js'
import { supabase } from '../supabase.js'
import { ATTENTION_NOTES } from '../services/paymentReconciliation.js'
import { emitBookingLifecycleEvent, emitRealtime, emitRealtimeToVendor, realtimeHealth } from '../services/realtime.js'
import { dispatchDriverOffers, notifyAssignedDriver } from '../services/driverDispatch.js'
import { notifyCustomer } from '../services/customerNotifications.js'
import { runStorageCleanupSweep } from '../services/jobs.js'
import { transitionBooking, type BookingStatus } from '../services/bookingLifecycle.js'
import { config } from '../config.js'
import { buildVendorPayouts, DEFAULT_VENDOR_SHARE_RATE } from '../services/pricingMath.js'
import { invalidateAuthProfile, invalidateAuthVendor } from '../services/authCache.js'
import { getManualAssignmentModeEnabled, setManualAssignmentModeEnabled } from '../services/manualAssignmentMode.js'
import { failure } from '../lib/httpErrors.js'
import { notifyCustomerOfBookingStatus, notifyCustomerOfBookingWhatsApp } from '../services/bookingNotifications.js'
import { notifyVendorByProfileId } from '../services/vendorNotifications.js'
import { logger } from '../lib/logger.js'
import { toE164IndianMobile } from '../lib/phone.js'
import { listWindow, sendList, type ListWindow } from '../lib/listParams.js'
import { cachedCatalog, invalidateCatalog } from '../services/catalogCache.js'
import { ACTIVE_BOOKING_STATUSES, groupAvailabilityByArea, indiaDayBounds, type VendorAvailabilityRecord } from '../services/adminDashboard.js'
import { createInvoiceIfEligible } from '../services/invoices.js'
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
function maskAdminMobile(value: string | null | undefined) {
  const digits = value?.replace(/\D/g, '') ?? ''
  return digits.length >= 6
    ? `+91 ${digits.slice(-10, -8)}•••••${digits.slice(-3)}`
    : digits ? '••••' : null
}
async function recordAdminAudit(
  actorId: string,
  action: string,
  entityType: string,
  entityId: string,
  metadata: Record<string, unknown>,
) {
  return supabase.from('audit_logs').insert({
    actor_id: actorId,
    action,
    entity_type: entityType,
    entity_id: entityId,
    metadata,
  })
}
const activeFleetBookingStatuses = ['vendor_assigned', 'accepted', 'en_route', 'arrived']
const partnerAssetDocumentType = z.enum([
  'profile_photo',
  'aadhaar_card',
  'driving_licence',
  'vehicle_rc',
  'vehicle_insurance',
])
const partnerAssetDocumentSchema = z.object({
  documentType: partnerAssetDocumentType,
  objectKey: z.string().min(1).max(500),
})
const partnerAssetUploadBatchSchema = z.string().uuid()

function validPartnerAssetDocuments(
  documents: Array<{ documentType: string; objectKey: string }>,
  requiredTypes: readonly string[],
  uploadBatchId: string,
  adminId: string,
) {
  const expectedPrefix = `${adminId}/admin-partners/${uploadBatchId}/`
  return documents.length === requiredTypes.length
    && new Set(documents.map((document) => document.documentType)).size === requiredTypes.length
    && requiredTypes.every((type) => documents.some((document) => document.documentType === type))
    && documents.every((document) => {
      if (!document.objectKey.startsWith(expectedPrefix)) return false
      const fileName = document.objectKey.slice(expectedPrefix.length)
      const extension = fileName.toLowerCase().split('.').pop()
      return /^[A-Za-z0-9._-]+$/.test(fileName)
        && !fileName.includes('..')
        && ['pdf', 'jpg', 'jpeg', 'png', 'webp'].includes(extension ?? '')
        && (document.documentType !== 'profile_photo' || extension !== 'pdf')
    })
}

async function uploadedPartnerAssetDocumentsExist(
  documents: Array<{ documentType: string; objectKey: string }>,
) {
  for (const document of documents) {
    const segments = document.objectKey.split('/')
    const fileName = segments.pop()!
    const folder = segments.slice(1).join('/')
    const { data, error } = await supabase.storage
      .from('urban-tanker-documents')
      .list(folder, { search: fileName, limit: 10 })
    if (error) return { present: false, error }
    const found = (data ?? []).some((file) =>
      file.name === fileName &&
      file.metadata !== null &&
      file.metadata.size > 0 &&
      file.metadata.size <= 10 * 1024 * 1024,
    )
    if (!found) return { present: false, error: null }
  }
  return { present: true, error: null }
}

async function driverProfilePhotoUrls(
  drivers: Array<{ id: string; auth_user_id?: string | null }>,
) {
  const photoPaths = new Map<string, { bucket: string; path: string }>()
  if (drivers.length === 0) return { urls: new Map<string, string>(), error: null }

  const { data: documents, error: documentError } = await supabase.from('documents')
    .select('owner_id,object_key,created_at')
    .eq('owner_type', 'driver')
    .eq('document_type', 'profile_photo')
    .in('owner_id', drivers.map((driver) => driver.id))
    .order('created_at', { ascending: false })
  if (documentError) return { urls: new Map<string, string>(), error: documentError }
  for (const document of documents ?? []) {
    if (!photoPaths.has(document.owner_id)) {
      photoPaths.set(document.owner_id, {
        bucket: 'urban-tanker-documents',
        path: document.object_key,
      })
    }
  }

  const missingDriverProfiles = drivers.filter(
    (driver) => !photoPaths.has(driver.id) && driver.auth_user_id,
  )
  if (missingDriverProfiles.length > 0) {
    const { data: profiles, error: profileError } = await supabase.from('profiles')
      .select('id,avatar_path')
      .in(
        'id',
        missingDriverProfiles.map((driver) => driver.auth_user_id!),
      )
    if (profileError) return { urls: new Map<string, string>(), error: profileError }
    const profilePhotos = new Map(
      (profiles ?? [])
        .filter((profile) => profile.avatar_path)
        .map((profile) => [profile.id, profile.avatar_path!]),
    )
    for (const driver of missingDriverProfiles) {
      const path = profilePhotos.get(driver.auth_user_id!)
      if (path) {
        photoPaths.set(driver.id, { bucket: 'profile-avatars', path })
      }
    }
  }

  const urls = new Map<string, string>()
  for (const [driverId, photo] of photoPaths) {
    const { data, error } = await supabase.storage
      .from(photo.bucket)
      .createSignedUrl(photo.path, 60 * 60)
    if (error || !data) return { urls: new Map<string, string>(), error: error ?? new Error('No signed profile photo URL returned.') }
    urls.set(driverId, data.signedUrl)
  }
  return { urls, error: null }
}

async function getPartnerAssetDocuments(
  ownerType: 'driver' | 'vehicle',
  ownerId: string,
  response: express.Response,
) {
  const { data: documents, error } = await supabase.from('documents')
    .select('id,document_type,verification,expires_on,object_key,created_at')
    .eq('owner_type', ownerType)
    .eq('owner_id', ownerId)
    .order('created_at', { ascending: true })
  if (error) return databaseFailure(response, `adminExtended.${ownerType}_documents_failed`, error, 500)
  const signedDocuments = await Promise.all((documents ?? []).map(async (document) => {
    const { data, error: signError } = await supabase.storage
      .from('urban-tanker-documents')
      .createSignedUrl(document.object_key, 300)
    if (signError || !data) return { error: signError }
    return {
      id: document.id,
      name: document.object_key.split('/').pop() ?? document.object_key,
      documentType: document.document_type,
      verification: document.verification,
      expiresOn: document.expires_on,
      createdAt: document.created_at,
      downloadUrl: data.signedUrl,
      expiresInSeconds: 300,
    }
  }))
  const signError = signedDocuments.find((document) => 'error' in document)?.error
  if (signError) {
    return failure(
      response,
      500,
      'Partner documents could not be prepared for download.',
      `adminExtended.${ownerType}_document_sign_failed`,
      signError,
    )
  }
  return response.json(signedDocuments)
}

async function activeFleetBooking(assetColumn: 'driver_id' | 'vehicle_id', assetId: string) {
  return supabase
    .from('bookings')
    .select('id')
    .eq(assetColumn, assetId)
    .in('status', activeFleetBookingStatuses)
    .limit(1)
    .maybeSingle()
}
const legacyRouterAuth = (request: express.Request, response: express.Response, next: express.NextFunction) => config.featureFlags.AUTH_MOUNT_ONCE ? next() : requireAuth(request, response, next)
const router = Router(); router.use(legacyRouterAuth, (request, response, next) => { const role = request.profile?.role; if (role === 'admin') return next(); if (role === 'dispatcher' && (/^\/alerts(?:\/[^/]+)?$/.test(request.path) || /^\/orders\/[^/]+(?:\/(assignment|status|cancel|reschedule|driver-contact|notify-customer|eligible-vehicles))?$/.test(request.path))) return next(); return response.status(403).json({ error: 'Insufficient permissions' }) }); router.use(['/system/health', '/storage/cleanup', '/services', '/services/:id/pricing', '/payments', '/payouts', '/dispatch-settings'], requireRole('admin'))
router.use(['/dashboard-summary', '/availability-by-area', '/notifications'], requireAdminScope('dashboard'))
router.use(['/vendors', '/vehicles', '/drivers', '/orders', '/alerts'], requireAdminScope('operations'))
router.use(['/payments', '/payouts'], requireAdminScope('finance'))
router.use(['/system/health', '/storage/cleanup', '/services', '/dispatch-settings', '/notification-settings', '/feature-flags', '/admin-accounts', '/subscriptions', '/contracts', '/enquiries', '/complaints', '/audit-logs'], requireAdminScope('super_admin'))
const optionSurchargesPaiseSchema = z.record(z.enum(['capacity', 'waterType', 'serviceType', 'grade', 'pump', 'materialType']), z.record(z.string().min(1).max(100), z.number().int().nonnegative().max(1_000_000_000))).optional()
router.use('/services', async (request, response, next) => {
  if (!['POST', 'PATCH'].includes(request.method)) return next()
  if (request.body?.effectiveFrom === undefined && request.body?.effectiveTo === undefined) return next()
  const serviceId = request.method === 'PATCH' ? request.path.split('/')[1] : undefined
  let code = typeof request.body?.code === 'string' ? request.body.code : ''
  let currentWindow: { effectiveFrom?: string; effectiveTo?: string } = {}
  if (serviceId) {
    const { data: current, error: currentError } = await supabase.from('service_catalog').select('code,config').eq('id', serviceId).maybeSingle()
    if (currentError) return databaseFailure(response, 'adminExtended.pricing_lookup_failed', currentError, 500)
    code = current?.code ?? ''
    currentWindow = (current?.config ?? {}) as { effectiveFrom?: string; effectiveTo?: string }
  }
  const requestedFrom = request.body?.effectiveFrom ?? currentWindow.effectiveFrom ?? '0000-01-01'
  const requestedTo = request.body?.effectiveTo ?? currentWindow.effectiveTo ?? '9999-12-31'
  if (requestedFrom > requestedTo) return response.status(400).json({ error: 'Effective date range is invalid' })
  if (!code) return next()
  let query = supabase.from('service_catalog').select('id,config').eq('code', code)
  if (serviceId) query = query.neq('id', serviceId)
  const { data: others, error: othersError } = await query
  if (othersError) return databaseFailure(response, 'adminExtended.pricing_lookup_failed', othersError, 500)
  const conflict = (others ?? []).some((service) => {
    const config = (service.config ?? {}) as { effectiveFrom?: string; effectiveTo?: string }
    return requestedFrom <= (config.effectiveTo ?? '9999-12-31') && (config.effectiveFrom ?? '0000-01-01') <= requestedTo
  })
  if (conflict) return response.status(409).json({ error: 'Overlapping effective pricing rule exists' })
  next()
})
router.get('/system/health', async (_request, response) => { const tables = ['customer_contracts', 'membership_plans', 'push_subscriptions', 'vendor_service_availability', 'notification_preferences', 'offline_mutations', 'service_pricing_history']; const migrations = await Promise.all(tables.map(async (table) => { const { error } = await supabase.from(table).select('*', { count: 'exact', head: true }); return { table, applied: !error, error: error?.message } })); const { data: bucket } = await supabase.storage.getBucket('urban-tanker-documents'); response.json({ ok: migrations.every((item) => item.applied), migrations, storage: { configured: Boolean(bucket) }, realtime: realtimeHealth(), configuration: { razorpay: Boolean(config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET), vapid: Boolean(config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY), supabase: Boolean(config.SUPABASE_URL && config.SUPABASE_SERVICE_ROLE_KEY) }, checkedAt: new Date().toISOString() }) })
router.get('/dashboard-summary', requireRole('admin'), async (_request, response) => {
  if (!config.featureFlags.admin_dashboard_v2_enabled) return response.status(404).json({ error: 'The admin dashboard is disabled.' })
  const { from, to } = indiaDayBounds()
  const staleBefore = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
  const [statusResults, revenueResult, applicationsResult, vendorsResult, driversResult, alertsResult, failedPaymentsResult, stuckOrdersResult, todayBookingsResult, onlineFleetResult] = await Promise.all([
    Promise.all(ACTIVE_BOOKING_STATUSES.map((status) =>
      supabase.from('bookings').select('id', { count: 'exact', head: true }).eq('status', status))),
    supabase.from('payments').select('amount_paise').eq('status', 'paid').gte('captured_at', from).lt('captured_at', to),
    supabase.from('partner_applications').select('id', { count: 'exact', head: true }).in('status', ['submitted', 'under_review']),
    supabase.from('vendors').select('id', { count: 'exact', head: true }).eq('is_online', true).eq('verification', 'approved'),
    supabase.from('drivers').select('id', { count: 'exact', head: true }).eq('is_active', true).eq('verification', 'approved'),
    supabase.from('dispatcher_alerts').select('id', { count: 'exact', head: true }).eq('status', 'open'),
    supabase.from('payments').select('id', { count: 'exact', head: true }).eq('status', 'failed'),
    supabase.from('bookings').select('id', { count: 'exact', head: true }).in('status', ACTIVE_BOOKING_STATUSES).lt('updated_at', staleBefore),
    supabase.from('bookings').select('id', { count: 'exact', head: true }).gte('created_at', from).lt('created_at', to),
    supabase.from('vendors').select('vehicles(is_active,verification)').eq('is_online', true).eq('verification', 'approved'),
  ])
  const failedResult = [
    ...statusResults,
    revenueResult,
    applicationsResult,
    vendorsResult,
    driversResult,
    alertsResult,
    failedPaymentsResult,
    stuckOrdersResult,
    todayBookingsResult,
    onlineFleetResult,
  ].find((result) => result.error)
  if (failedResult?.error) return databaseFailure(response, 'adminExtended.dashboard_summary_failed', failedResult.error, 500)

  response.json({
    activeOrdersByStatus: Object.fromEntries(ACTIVE_BOOKING_STATUSES.map((status, index) => [status, statusResults[index]?.count ?? 0])),
    todayBookings: todayBookingsResult.count ?? 0,
    todayRevenuePaise: (revenueResult.data ?? []).reduce((total, payment) => total + Number(payment.amount_paise ?? 0), 0),
    onlineVehicles: (onlineFleetResult.data ?? []).reduce((total, vendor) =>
      total + (vendor.vehicles ?? []).filter((vehicle) =>
        vehicle.is_active && vehicle.verification === 'approved').length, 0),
    pendingPartnerApplications: applicationsResult.count ?? 0,
    onlineVendors: vendorsResult.count ?? 0,
    activeDrivers: driversResult.count ?? 0,
    openOrderAlerts: alertsResult.count ?? 0,
    failedPayments: failedPaymentsResult.count ?? 0,
    stuckOrders: stuckOrdersResult.count ?? 0,
    generatedAt: new Date().toISOString(),
  })
})
router.get('/availability-by-area', requireRole('admin'), async (_request, response) => {
  if (!config.featureFlags.area_availability_enabled) return response.status(404).json({ error: 'Area availability is disabled.' })
  const { data, error } = await supabase
    .from('vendors')
    .select('service_zone,is_online,verification,vehicles(is_active,verification),drivers(is_active,verification)')
  if (error) return databaseFailure(response, 'adminExtended.area_availability_failed', error, 500)
  response.json(groupAvailabilityByArea((data ?? []) as VendorAvailabilityRecord[]))
})
router.get('/notifications', async (_request, response) => { const { data: admins, error: adminError } = await supabase.from('profiles').select('id').eq('role', 'admin'); if (adminError) return databaseFailure(response, 'adminExtended.database_error', adminError, 500); const ids = (admins ?? []).map((admin) => admin.id); if (!ids.length) return response.json([]); const { data, error } = await supabase.from('notifications').select('*').in('recipient_id', ids).order('created_at', { ascending: false }).limit(100); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); response.json(data ?? []) })
router.patch('/notifications/:id/read', async (request, response) => { const { data, error } = await supabase.from('notifications').update({ read_at: new Date().toISOString() }).eq('id', request.params.id).eq('recipient_id', request.authUser!.id).select().single(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); if (!data) return response.status(404).json({ error: 'Notification not found.' }); response.json(data) })
router.post('/storage/cleanup', async (_request, response) => { response.json(await runStorageCleanupSweep()) })
router.get('/dispatch-settings', async (_request, response) => {
  try {
    response.json({ manualAssignmentModeEnabled: await getManualAssignmentModeEnabled() })
  } catch (error) {
    databaseFailure(response, 'adminExtended.dispatch_setting_lookup_failed', error, 500)
  }
})
router.get('/notification-settings', async (_request, response) => {
  const [settingsResult, recipientsResult] = await Promise.all([
    supabase.from('admin_notification_settings')
      .select('unassigned_alert_minutes,updated_at')
      .eq('id', 1)
      .maybeSingle(),
    supabase.from('admin_notification_recipients')
      .select('channel,recipient')
      .order('channel', { ascending: true }),
  ])
  const lookupError = settingsResult.error ?? recipientsResult.error
  if (lookupError) return databaseFailure(response, 'adminExtended.notification_settings_failed', lookupError, 500)
  const recipients = recipientsResult.data ?? []
  response.json({
    unassignedAlertMinutes: settingsResult.data?.unassigned_alert_minutes ?? null,
    emailRecipients: recipients
      .filter((recipient) => recipient.channel === 'email')
      .map((recipient) => recipient.recipient),
    whatsappRecipients: recipients
      .filter((recipient) => recipient.channel === 'whatsapp')
      .map((recipient) => recipient.recipient),
    updatedAt: settingsResult.data?.updated_at ?? null,
  })
})
router.patch('/notification-settings', async (request, response) => {
  const parsed = z.object({
    unassignedAlertMinutes: z.number().int().min(1).max(10080),
    emailRecipients: z.array(z.string().trim().email()).min(1).max(50),
    whatsappRecipients: z.array(z.string().trim().regex(/^\+[1-9]\d{7,14}$/)).min(1).max(50),
  }).superRefine((value, context) => {
    if (new Set(value.emailRecipients).size !== value.emailRecipients.length) {
      context.addIssue({ code: 'custom', path: ['emailRecipients'], message: 'Email recipients must be unique.' })
    }
    if (new Set(value.whatsappRecipients).size !== value.whatsappRecipients.length) {
      context.addIssue({ code: 'custom', path: ['whatsappRecipients'], message: 'WhatsApp recipients must be unique.' })
    }
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid notification settings.' })
  const { data, error } = await supabase.rpc('admin_update_notification_settings', {
    p_actor_id: request.authUser!.id,
    p_unassigned_alert_minutes: parsed.data.unassignedAlertMinutes,
    p_email_recipients: parsed.data.emailRecipients,
    p_whatsapp_recipients: parsed.data.whatsappRecipients,
  })
  if (error) return databaseFailure(response, 'adminExtended.notification_settings_update_failed', error, 400)
  response.json(data)
})
router.patch('/dispatch-settings', async (request, response) => {
  const parsed = z.object({ manualAssignmentModeEnabled: z.boolean() }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid dispatch setting' })
  try {
    const manualAssignmentModeEnabled = await setManualAssignmentModeEnabled(parsed.data.manualAssignmentModeEnabled)
    response.json({ manualAssignmentModeEnabled })
  } catch (error) {
    databaseFailure(response, 'adminExtended.dispatch_setting_update_failed', error, 500)
  }
})
router.post('/notifications', async (request, response) => { const parsed = z.object({ customerId: z.string().uuid(), title: z.string().min(2).max(120), detail: z.string().min(1).max(2000), eventType: z.string().min(2).max(80).default('admin_message'), bookingId: z.string().uuid().optional() }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid notification' }); try { const data = await notifyCustomer({ customerId: parsed.data.customerId, title: parsed.data.title, detail: parsed.data.detail, eventType: parsed.data.eventType, bookingId: parsed.data.bookingId }); response.status(201).json(data) } catch (error) { failure(response, 400, 'Notification could not be created.', 'adminExtended.notification_failed', error) } })
router.patch('/vendors/:id/status', async (request, response) => {
  const parsed = z.object({
    status: z.enum(['pending', 'approved', 'rejected', 'suspended']).optional(),
    isOnline: z.boolean().optional(),
    reason: z.string().trim().min(2).max(500).optional(),
  }).refine((value) => value.status !== undefined || value.isOnline !== undefined)
    .refine((value) => !['rejected', 'suspended'].includes(value.status ?? '') || value.reason !== undefined)
    .safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'A valid vendor status and rejection or suspension reason are required.' })
  const { data: current, error: currentError } = await supabase
    .from('vendors')
    .select('verification,is_online,owner_profile_id,business_name')
    .eq('id', request.params.id)
    .single()
  if (currentError || !current) return response.status(404).json({ error: 'Vendor not found' })
  const nextVerification = parsed.data.status ?? current.verification
  if (parsed.data.isOnline === true && nextVerification !== 'approved') return response.status(409).json({ error: 'Approve the vendor before setting them active.' })
  const online = parsed.data.status && parsed.data.status !== 'approved' ? false : parsed.data.isOnline
  const update = Object.fromEntries(Object.entries({ verification: parsed.data.status, is_online: online }).filter(([, value]) => value !== undefined))
  const { data, error } = await supabase.from('vendors').update(update).eq('id', request.params.id).select().single()
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400)
  const { error: auditError } = await recordAdminAudit(
    request.authUser!.id,
    'vendor.status_changed',
    'vendor',
    request.params.id,
    {
      old: { verification: current.verification, isOnline: current.is_online },
      new: { verification: data.verification, isOnline: data.is_online },
      reason: parsed.data.reason ?? null,
    },
  )
  if (auditError) return failure(response, 500, 'Vendor status was saved, but its audit record failed. Contact engineering.', 'adminExtended.vendor_audit_failed', auditError)
  if (current.owner_profile_id) await invalidateAuthVendor(current.owner_profile_id)
  if (current.verification !== nextVerification && (nextVerification === 'approved' || nextVerification === 'rejected')) {
    void notifyVendorByProfileId(
      current.owner_profile_id,
      nextVerification === 'approved' ? 'vendor_profile_approved' : 'vendor_profile_rejected',
      { businessName: current.business_name ?? 'Your business' },
      `vendor_profile_${nextVerification}`,
    )
  }
  response.json(data)
})
router.patch('/vendors/:id', async (request, response) => { const parsed = z.object({ businessName: z.string().min(2).optional(), phone: z.string().regex(/^\d{10}$/).optional(), serviceZone: z.string().min(2).optional(), latitude: z.number().finite().min(-90).max(90).optional(), longitude: z.number().finite().min(-180).max(180).optional() }).superRefine((value, context) => { if ((value.latitude === undefined) !== (value.longitude === undefined)) context.addIssue({ code: 'custom', message: 'Latitude and longitude must be provided together.' }) }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid vendor update' }); const { data, error } = await supabase.from('vendors').update(Object.fromEntries(Object.entries({ business_name: parsed.data.businessName, phone_e164: parsed.data.phone, service_zone: parsed.data.serviceZone, latitude: parsed.data.latitude, longitude: parsed.data.longitude }).filter(([, value]) => value !== undefined))).eq('id', request.params.id).select().single(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); response.json(data) })
router.delete('/vendors/:id', async (request, response) => { const { data: vendor } = await supabase.from('vendors').select('owner_profile_id').eq('id', request.params.id).single(); if (!vendor) return response.status(404).json({ error: 'Vendor not found' }); const { error } = await supabase.from('vendors').delete().eq('id', request.params.id); if (error) return databaseFailure(response, 'adminExtended.vendor_delete_failed', error, 400); if (vendor.owner_profile_id) { await invalidateAuthVendor(vendor.owner_profile_id); await invalidateAuthProfile(vendor.owner_profile_id); const { error: authError } = await supabase.auth.admin.deleteUser(vendor.owner_profile_id); if (authError) return failure(response, 500, 'The vendor profile was removed, but the login could not be deleted. Contact engineering.', 'adminExtended.vendor_auth_delete_failed', authError) } response.status(204).send() })
router.post('/vendors/:profileId/provision', async (request, response) => {
  const parsed = z.object({ businessName: z.string().trim().min(2).max(120), phone: z.string().regex(/^\d{10}$/), serviceZone: z.string().trim().min(2).max(120), latitude: z.number().finite().min(-90).max(90).optional(), longitude: z.number().finite().min(-180).max(180).optional() }).superRefine((value, context) => { if ((value.latitude === undefined) !== (value.longitude === undefined)) context.addIssue({ code: 'custom', message: 'Latitude and longitude must be provided together.' }) }).safeParse(request.body)
  if (!parsed.success || !z.string().uuid().safeParse(request.params.profileId).success) return response.status(400).json({ error: 'Enter a business name, 10-digit phone, and service zone.' })
  const { data: profile, error: profileError } = await supabase.from('profiles').select('id,role').eq('id', request.params.profileId).eq('role', 'vendor').maybeSingle()
  if (profileError) return databaseFailure(response, 'adminExtended.database_error', profileError, 500)
  if (!profile) return response.status(404).json({ error: 'Vendor account not found.' })
  const { data: existing, error: existingError } = await supabase.from('vendors').select('id').eq('owner_profile_id', profile.id).maybeSingle()
  if (existingError) return databaseFailure(response, 'adminExtended.database_error', existingError, 500)
  if (existing) return response.status(409).json({ error: 'This vendor account already has a vendor profile.' })
  const { data, error } = await supabase.from('vendors').insert({ owner_profile_id: profile.id, business_name: parsed.data.businessName, phone_e164: parsed.data.phone, service_zone: parsed.data.serviceZone, latitude: parsed.data.latitude, longitude: parsed.data.longitude, verification: 'pending', is_online: false }).select().single()
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400)
  await supabase.from('profiles').update({ phone_e164: toE164IndianMobile(parsed.data.phone) }).eq('id', profile.id)
  await invalidateAuthProfile(profile.id)
  await invalidateAuthVendor(profile.id)
  response.status(201).json(data)
})
router.post('/vendors', async (request, response) => { const parsed = z.object({ email: z.string().email(), password: z.string().min(8), name: z.string().min(2).max(60), phone: z.string().regex(/^\d{10}$/), businessName: z.string().min(2), serviceZone: z.string().min(2), latitude: z.number().finite().min(-90).max(90).optional(), longitude: z.number().finite().min(-180).max(180).optional() }).superRefine((value, context) => { if ((value.latitude === undefined) !== (value.longitude === undefined)) context.addIssue({ code: 'custom', message: 'Latitude and longitude must be provided together.' }) }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid vendor' }); const { data: auth, error: authError } = await supabase.auth.admin.createUser({ email: parsed.data.email, password: parsed.data.password, email_confirm: true, user_metadata: { full_name: parsed.data.name, phone: parsed.data.phone }, app_metadata: { role: 'vendor' } }); if (authError || !auth.user) return failure(response, 400, 'Vendor user could not be created.', 'adminExtended.vendor_user_failed', authError); const { error: profileError } = await supabase.from('profiles').upsert({ id: auth.user.id, full_name: parsed.data.name, phone_e164: toE164IndianMobile(parsed.data.phone), role: 'vendor' }); if (profileError) return databaseFailure(response, 'adminExtended.database_error', profileError, 400); await invalidateAuthProfile(auth.user.id); const { data, error } = await supabase.from('vendors').insert({ owner_profile_id: auth.user.id, business_name: parsed.data.businessName, phone_e164: parsed.data.phone, service_zone: parsed.data.serviceZone, latitude: parsed.data.latitude, longitude: parsed.data.longitude, verification: 'pending' }).select().single(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); await invalidateAuthVendor(auth.user.id); response.status(201).json(data) })
router.get('/admin-accounts', async (request, response) => { const status = z.enum(['pending', 'approved', 'rejected']).optional().safeParse(request.query.status); if (!status.success) return response.status(400).json({ error: 'Invalid status filter' }); let query = supabase.from('profiles').select('id,full_name,username,role,approval_status,created_at').in('role', ['admin', 'vendor']).order('created_at', { ascending: false }); if (status.data) query = query.eq('approval_status', status.data); const { data, error } = await query; if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); response.json(data ?? []) })
router.patch('/admin-accounts/:id/approval', async (request, response) => {
  const parsed = z.object({ status: z.enum(['approved', 'rejected']) }).safeParse(request.body)
  if (!parsed.success || !z.string().uuid().safeParse(request.params.id).success) return response.status(400).json({ error: 'Invalid approval status' })
  if (request.params.id === request.profile?.id) return response.status(409).json({ error: 'You cannot change your own approval status.' })
  const { data: current, error: currentError } = await supabase
    .from('profiles')
    .select('id,full_name,role,approval_status')
    .eq('id', request.params.id)
    .in('role', ['admin', 'vendor'])
    .maybeSingle()
  if (currentError) return databaseFailure(response, 'adminExtended.database_error', currentError, 400)
  if (!current) return response.status(404).json({ error: 'Account not found' })
  const { data, error } = await supabase
    .from('profiles')
    .update({ approval_status: parsed.data.status })
    .eq('id', request.params.id)
    .in('role', ['admin', 'vendor'])
    .select('id,full_name,username,role,approval_status')
    .maybeSingle()
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400)
  if (!data) return response.status(404).json({ error: 'Account not found' })
  if (current.role === 'vendor' && current.approval_status !== parsed.data.status) {
    void notifyVendorByProfileId(
      current.id,
      parsed.data.status === 'approved' ? 'vendor_account_approved' : 'vendor_account_rejected',
      { name: current.full_name ?? 'Vendor' },
      `vendor_account_${parsed.data.status}`,
    )
  }
  response.json(data)
})
router.patch('/documents/:id/status', requireAdminScope('operations'), async (request, response) => {
  const id = z.string().uuid().safeParse(request.params.id)
  const parsed = z.object({
    verification: z.enum(['approved', 'rejected']),
    reason: z.string().trim().min(2).max(500).optional(),
  }).safeParse(request.body)
  if (!id.success || !parsed.success || (parsed.data.verification === 'rejected' && !parsed.data.reason)) {
    return response.status(400).json({ error: 'A valid document decision and rejection reason are required.' })
  }
  const { data: current, error: lookupError } = await supabase.from('documents')
    .select('id,owner_type,owner_id,document_type,verification')
    .eq('id', id.data)
    .maybeSingle()
  if (lookupError) return databaseFailure(response, 'adminExtended.document_status_lookup_failed', lookupError, 500)
  if (!current) return response.status(404).json({ error: 'Document not found.' })
  const { data, error } = await supabase.from('documents')
    .update({
      verification: parsed.data.verification,
      reviewed_by: request.authUser!.id,
      reviewed_at: new Date().toISOString(),
    })
    .eq('id', id.data)
    .select('id,verification,reviewed_by,reviewed_at')
    .single()
  if (error) return databaseFailure(response, 'adminExtended.document_status_update_failed', error, 400)
  const { error: auditError } = await recordAdminAudit(
    request.authUser!.id,
    'document.status_changed',
    'document',
    id.data,
    {
      ownerType: current.owner_type,
      ownerId: current.owner_id,
      documentType: current.document_type,
      old: current.verification,
      new: parsed.data.verification,
      reason: parsed.data.reason ?? null,
    },
  )
  if (auditError) return failure(response, 500, 'Document status was saved, but its audit record failed. Contact engineering.', 'adminExtended.document_audit_failed', auditError)
  response.json(data)
})
router.get('/vehicles/:id', async (request, response) => {
  const id = z.string().uuid().safeParse(request.params.id)
  if (!id.success) return response.status(400).json({ error: 'Invalid vehicle ID.' })
  const { data, error } = await supabase.from('vehicles')
    .select('id,vendor_id,vendors(business_name),registration_number,capacity_litres,supported_services,is_active,verification')
    .eq('id', id.data)
    .maybeSingle()
  if (error) return databaseFailure(response, 'adminExtended.vehicle_lookup_failed', error, 500)
  if (!data) return response.status(404).json({ error: 'Vehicle not found.' })
  response.json(data)
})
router.get('/vehicles/:id/documents', async (request, response) => {
  const id = z.string().uuid().safeParse(request.params.id)
  if (!id.success) return response.status(400).json({ error: 'Invalid vehicle ID.' })
  const { data: vehicle, error } = await supabase.from('vehicles')
    .select('id')
    .eq('id', id.data)
    .maybeSingle()
  if (error) return databaseFailure(response, 'adminExtended.vehicle_document_lookup_failed', error, 500)
  if (!vehicle) return response.status(404).json({ error: 'Vehicle not found.' })
  return getPartnerAssetDocuments('vehicle', id.data, response)
})
router.patch('/vehicles/:id/documents', async (request, response) => {
  const id = z.string().uuid().safeParse(request.params.id)
  const parsed = z.object({
    uploadBatchId: partnerAssetUploadBatchSchema,
    documents: z.array(partnerAssetDocumentSchema).length(2),
  }).safeParse(request.body)
  if (!id.success || !parsed.success) return response.status(400).json({ error: 'Invalid vehicle documents.' })
  if (!validPartnerAssetDocuments(parsed.data.documents, ['vehicle_rc', 'vehicle_insurance'], parsed.data.uploadBatchId, request.authUser!.id)) {
    return response.status(400).json({ error: 'Upload the vehicle RC and insurance copy before saving.' })
  }
  const uploadedFiles = await uploadedPartnerAssetDocumentsExist(parsed.data.documents)
  if (uploadedFiles.error) return databaseFailure(response, 'adminExtended.vehicle_upload_lookup_failed', uploadedFiles.error, 500)
  if (!uploadedFiles.present) return response.status(400).json({ error: 'The vehicle RC and insurance files must finish uploading before saving.' })
  const { data: vehicle, error: lookupError } = await supabase.from('vehicles')
    .select('id')
    .eq('id', id.data)
    .maybeSingle()
  if (lookupError) return databaseFailure(response, 'adminExtended.vehicle_document_lookup_failed', lookupError, 500)
  if (!vehicle) return response.status(404).json({ error: 'Vehicle not found.' })
  const { data, error } = await supabase.from('documents').insert(
    parsed.data.documents.map((document) => ({
      owner_type: 'vehicle',
      owner_id: vehicle.id,
      document_type: document.documentType,
      object_key: document.objectKey,
      verification: 'pending',
    })),
  ).select('id,document_type,verification,created_at')
  if (error) return databaseFailure(response, 'adminExtended.vehicle_documents_update_failed', error, 500)
  response.status(201).json(data)
})
router.patch('/vehicles/:id/status', async (request, response) => {
  const id = z.string().uuid().safeParse(request.params.id)
  const parsed = z.object({
    verification: z.enum(['pending', 'approved', 'rejected', 'suspended']),
    isActive: z.boolean().optional(),
    reason: z.string().trim().min(2).max(500).optional(),
  }).safeParse(request.body)
  if (!id.success || !parsed.success || (['rejected', 'suspended'].includes(parsed.data.verification) && !parsed.data.reason)) {
    return response.status(400).json({ error: 'A valid vehicle status and rejection or suspension reason are required.' })
  }
  const { data: current, error: lookupError } = await supabase.from('vehicles')
    .select('id,verification,is_active')
    .eq('id', id.data)
    .maybeSingle()
  if (lookupError) return databaseFailure(response, 'adminExtended.vehicle_status_lookup_failed', lookupError, 500)
  if (!current) return response.status(404).json({ error: 'Vehicle not found.' })
  const { data, error } = await supabase.from('vehicles')
    .update({ verification: parsed.data.verification, ...(parsed.data.isActive === undefined ? {} : { is_active: parsed.data.isActive }) })
    .eq('id', id.data)
    .select('id,verification,is_active')
    .single()
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400)
  const { error: auditError } = await recordAdminAudit(
    request.authUser!.id,
    'vehicle.status_changed',
    'vehicle',
    id.data,
    {
      old: { verification: current.verification, isActive: current.is_active },
      new: { verification: data.verification, isActive: data.is_active },
      reason: parsed.data.reason ?? null,
    },
  )
  if (auditError) return failure(response, 500, 'Vehicle status was saved, but its audit record failed. Contact engineering.', 'adminExtended.vehicle_audit_failed', auditError)
  response.json(data)
})
router.patch('/vehicles/:id', async (request, response) => {
  const parsed = z.object({
    vendorId: z.string().uuid().nullable().optional(),
    registrationNumber: z.string().min(3).optional(),
    capacityLitres: z.number().int().positive().optional(),
    supportedServices: z.array(z.string()).optional(),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid vehicle update' })
  const { data: current, error: lookupError } = await supabase
    .from('vehicles')
    .select('id,vendor_id')
    .eq('id', request.params.id)
    .maybeSingle()
  if (lookupError) return databaseFailure(response, 'adminExtended.vehicle_lookup_failed', lookupError, 500)
  if (!current) return response.status(404).json({ error: 'Vehicle not found.' })
  if (parsed.data.vendorId !== undefined && parsed.data.vendorId !== current.vendor_id) {
    const { data: activeBooking, error: bookingError } = await activeFleetBooking('vehicle_id', current.id)
    if (bookingError) return databaseFailure(response, 'adminExtended.vehicle_assignment_lookup_failed', bookingError, 500)
    if (activeBooking) return response.status(409).json({ error: 'A vehicle assigned to an active booking cannot be moved to another vendor.' })
  }
  const update = Object.fromEntries(Object.entries({
    vendor_id: parsed.data.vendorId,
    registration_number: parsed.data.registrationNumber,
    capacity_litres: parsed.data.capacityLitres,
    supported_services: parsed.data.supportedServices,
  }).filter(([, value]) => value !== undefined))
  const { data, error } = await supabase
    .from('vehicles')
    .update(update)
    .eq('id', request.params.id)
    .select()
    .single()
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400)
  if (parsed.data.vendorId !== undefined && parsed.data.vendorId !== current.vendor_id) {
    const { error: auditError } = await recordAdminAudit(
      request.authUser!.id,
      'vehicle.vendor_changed',
      'vehicle',
      request.params.id,
      { oldVendorId: current.vendor_id, newVendorId: parsed.data.vendorId },
    )
    if (auditError) return failure(response, 500, 'Vehicle vendor was changed, but its audit record failed. Contact engineering.', 'adminExtended.vehicle_vendor_audit_failed', auditError)
  }
  response.json(data)
})
router.delete('/vehicles/:id', async (request, response) => { const { error } = await supabase.from('vehicles').delete().eq('id', request.params.id); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); response.status(204).send() })
router.post('/vehicles', async (request, response) => {
  const parsed = z.object({
    vendorId: z.string().uuid().optional(),
    registrationNumber: z.string().min(3),
    capacityLitres: z.number().int().positive(),
    supportedServices: z.array(z.string()).default([]),
    uploadBatchId: partnerAssetUploadBatchSchema,
    documents: z.array(partnerAssetDocumentSchema).length(2),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid vehicle' })
  const requiredDocumentTypes = ['vehicle_rc', 'vehicle_insurance']
  if (!validPartnerAssetDocuments(
    parsed.data.documents,
    requiredDocumentTypes,
    parsed.data.uploadBatchId,
    request.authUser!.id,
  )) {
    return response.status(400).json({ error: 'Upload the vehicle RC and insurance copy before creating the vehicle.' })
  }
  const uploadedFiles = await uploadedPartnerAssetDocumentsExist(parsed.data.documents)
  if (uploadedFiles.error) return databaseFailure(response, 'adminExtended.vehicle_upload_lookup_failed', uploadedFiles.error, 500)
  if (!uploadedFiles.present) return response.status(400).json({ error: 'The vehicle RC and insurance files must finish uploading before creating the vehicle.' })
  const { data, error } = await supabase.from('vehicles').insert({
    vendor_id: parsed.data.vendorId ?? null,
    registration_number: parsed.data.registrationNumber,
    capacity_litres: parsed.data.capacityLitres,
    supported_services: parsed.data.supportedServices,
    verification: 'pending',
  }).select().single()
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400)
  const { error: documentError } = await supabase.from('documents').insert(
    parsed.data.documents.map((document) => ({
      owner_type: 'vehicle',
      owner_id: data.id,
      document_type: document.documentType,
      object_key: document.objectKey,
      verification: 'pending',
    })),
  )
  if (documentError) {
    const { error: rollbackError } = await supabase.from('vehicles').delete().eq('id', data.id)
    if (rollbackError) logger.error('adminExtended.vehicle_document_rollback_failed', { vehicleId: data.id, error: rollbackError.message })
    return databaseFailure(response, 'adminExtended.vehicle_documents_failed', documentError, 500)
  }
  response.status(201).json(data)
})
router.get('/vehicles', async (request, response) => {
  const listRange = listWindow(request.query)
  const { data, error, count } = await supabase
    .from('vehicles')
    .select('id,vendor_id,vendors(business_name),registration_number,capacity_litres,supported_services,is_active,verification', exactCount(listRange))
    .order('registration_number', { ascending: true })
    .range(listRange.from, listRange.to)
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500)
  sendList(response, listRange, data ?? [], count)
})
router.patch('/drivers/:id/status', async (request, response) => {
  const id = z.string().uuid().safeParse(request.params.id)
  const parsed = z.object({
    verification: z.enum(['pending', 'approved', 'rejected', 'suspended']),
    isActive: z.boolean().optional(),
    reason: z.string().trim().min(2).max(500).optional(),
  }).safeParse(request.body)
  if (!id.success || !parsed.success || (['rejected', 'suspended'].includes(parsed.data.verification) && !parsed.data.reason)) {
    return response.status(400).json({ error: 'A valid driver status and rejection or suspension reason are required.' })
  }
  const { data: current, error: lookupError } = await supabase.from('drivers')
    .select('id,verification,is_active')
    .eq('id', id.data)
    .maybeSingle()
  if (lookupError) return databaseFailure(response, 'adminExtended.driver_status_lookup_failed', lookupError, 500)
  if (!current) return response.status(404).json({ error: 'Driver not found.' })
  const { data, error } = await supabase.from('drivers')
    .update({ verification: parsed.data.verification, ...(parsed.data.isActive === undefined ? {} : { is_active: parsed.data.isActive }) })
    .eq('id', id.data)
    .select('id,verification,is_active')
    .single()
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400)
  const { error: auditError } = await recordAdminAudit(
    request.authUser!.id,
    'driver.status_changed',
    'driver',
    id.data,
    {
      old: { verification: current.verification, isActive: current.is_active },
      new: { verification: data.verification, isActive: data.is_active },
      reason: parsed.data.reason ?? null,
    },
  )
  if (auditError) return failure(response, 500, 'Driver status was saved, but its audit record failed. Contact engineering.', 'adminExtended.driver_audit_failed', auditError)
  response.json(data)
})
router.patch('/drivers/:id', async (request, response) => {
  const parsed = z.object({
    vendorId: z.string().uuid().nullable().optional(),
    name: z.string().min(2).optional(),
    mobileE164: z.string().regex(/^\d{10}$/).optional(),
    licenceNumber: z.string().min(3).optional(),
    ...optionalCoordinateFields,
  }).superRefine(requireCoordinatePair).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid driver update' })
  const { data: current, error: lookupError } = await supabase
    .from('drivers')
    .select('id,vendor_id,auth_user_id')
    .eq('id', request.params.id)
    .maybeSingle()
  if (lookupError) return databaseFailure(response, 'adminExtended.driver_lookup_failed', lookupError, 500)
  if (!current) return response.status(404).json({ error: 'Driver not found.' })
  if (parsed.data.vendorId !== undefined && parsed.data.vendorId !== current.vendor_id) {
    if (parsed.data.vendorId === null && current.auth_user_id) {
      return response.status(409).json({ error: 'A driver with a sign-in must remain assigned to a vendor.' })
    }
    const { data: activeBooking, error: bookingError } = await activeFleetBooking('driver_id', current.id)
    if (bookingError) return databaseFailure(response, 'adminExtended.driver_assignment_lookup_failed', bookingError, 500)
    if (activeBooking) return response.status(409).json({ error: 'A driver assigned to an active booking cannot be moved to another vendor.' })
  }
  const update = Object.fromEntries(Object.entries({
    vendor_id: parsed.data.vendorId,
    name: parsed.data.name,
    mobile_e164: parsed.data.mobileE164,
    licence_number: parsed.data.licenceNumber,
    latitude: parsed.data.latitude,
    longitude: parsed.data.longitude,
  }).filter(([, value]) => value !== undefined))
  const { data, error } = await supabase
    .from('drivers')
    .update(update)
    .eq('id', request.params.id)
    .select()
    .single()
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400)
  if (parsed.data.vendorId !== undefined && parsed.data.vendorId !== current.vendor_id) {
    const { error: auditError } = await recordAdminAudit(
      request.authUser!.id,
      'driver.vendor_changed',
      'driver',
      request.params.id,
      { oldVendorId: current.vendor_id, newVendorId: parsed.data.vendorId },
    )
    if (auditError) return failure(response, 500, 'Driver vendor was changed, but its audit record failed. Contact engineering.', 'adminExtended.driver_vendor_audit_failed', auditError)
  }
  response.json(data)
})
router.delete('/drivers/:id', async (request, response) => { const { error } = await supabase.from('drivers').delete().eq('id', request.params.id); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); response.status(204).send() })
router.post('/drivers', async (request, response) => {
  const parsed = z.object({
    vendorId: z.string().uuid().optional(),
    name: z.string().min(2),
    mobileE164: z.string().regex(/^\d{10}$/),
    licenceNumber: z.string().min(3),
    ...optionalCoordinateFields,
    uploadBatchId: partnerAssetUploadBatchSchema,
    documents: z.array(partnerAssetDocumentSchema).length(3),
  }).superRefine(requireCoordinatePair).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid driver' })
  const requiredDocumentTypes = ['profile_photo', 'aadhaar_card', 'driving_licence']
  if (!validPartnerAssetDocuments(
    parsed.data.documents,
    requiredDocumentTypes,
    parsed.data.uploadBatchId,
    request.authUser!.id,
  )) {
    return response.status(400).json({ error: 'Upload the driver photo, Aadhaar card, and driving licence before creating the driver.' })
  }
  const uploadedFiles = await uploadedPartnerAssetDocumentsExist(parsed.data.documents)
  if (uploadedFiles.error) return databaseFailure(response, 'adminExtended.driver_upload_lookup_failed', uploadedFiles.error, 500)
  if (!uploadedFiles.present) return response.status(400).json({ error: 'The driver photo, Aadhaar card, and driving licence must finish uploading before creating the driver.' })
  const { data, error } = await supabase.from('drivers').insert({
    vendor_id: parsed.data.vendorId ?? null,
    name: parsed.data.name,
    mobile_e164: parsed.data.mobileE164,
    licence_number: parsed.data.licenceNumber,
    latitude: parsed.data.latitude,
    longitude: parsed.data.longitude,
    verification: 'pending',
    is_active: false,
  }).select().single()
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400)
  const { error: documentError } = await supabase.from('documents').insert(
    parsed.data.documents.map((document) => ({
      owner_type: 'driver',
      owner_id: data.id,
      document_type: document.documentType,
      object_key: document.objectKey,
      verification: 'pending',
    })),
  )
  if (documentError) {
    const { error: rollbackError } = await supabase.from('drivers').delete().eq('id', data.id)
    if (rollbackError) logger.error('adminExtended.driver_document_rollback_failed', { driverId: data.id, error: rollbackError.message })
    return databaseFailure(response, 'adminExtended.driver_documents_failed', documentError, 500)
  }
  response.status(201).json(data)
})
router.get('/drivers/:id', async (request, response) => {
  const id = z.string().uuid().safeParse(request.params.id)
  if (!id.success) return response.status(400).json({ error: 'Invalid driver ID.' })
  const { data, error } = await supabase.from('drivers')
    .select('id,vendor_id,auth_user_id,vendors(business_name),name,mobile_e164,licence_number,is_online,is_active,verification')
    .eq('id', id.data)
    .maybeSingle()
  if (error) return databaseFailure(response, 'adminExtended.driver_lookup_failed', error, 500)
  if (!data) return response.status(404).json({ error: 'Driver not found.' })
  const photoResult = await driverProfilePhotoUrls([data])
  if (photoResult.error) return databaseFailure(response, 'adminExtended.driver_profile_photo_failed', photoResult.error, 500)
  const { auth_user_id, mobile_e164, ...safeData } = data
  response.json({
    ...safeData,
    mobile_masked: maskAdminMobile(mobile_e164),
    profile_photo_url: photoResult.urls.get(data.id) ?? null,
  })
})
router.get('/drivers/:id/documents', async (request, response) => {
  const id = z.string().uuid().safeParse(request.params.id)
  if (!id.success) return response.status(400).json({ error: 'Invalid driver ID.' })
  const { data: driver, error } = await supabase.from('drivers')
    .select('id')
    .eq('id', id.data)
    .maybeSingle()
  if (error) return databaseFailure(response, 'adminExtended.driver_document_lookup_failed', error, 500)
  if (!driver) return response.status(404).json({ error: 'Driver not found.' })
  return getPartnerAssetDocuments('driver', id.data, response)
})
router.patch('/drivers/:id/documents', async (request, response) => {
  const id = z.string().uuid().safeParse(request.params.id)
  const parsed = z.object({
    uploadBatchId: partnerAssetUploadBatchSchema,
    documents: z.array(partnerAssetDocumentSchema).length(3),
  }).safeParse(request.body)
  if (!id.success || !parsed.success) return response.status(400).json({ error: 'Invalid driver documents.' })
  if (!validPartnerAssetDocuments(parsed.data.documents, ['profile_photo', 'aadhaar_card', 'driving_licence'], parsed.data.uploadBatchId, request.authUser!.id)) {
    return response.status(400).json({ error: 'Upload the driver photo, Aadhaar card, and driving licence before saving.' })
  }
  const uploadedFiles = await uploadedPartnerAssetDocumentsExist(parsed.data.documents)
  if (uploadedFiles.error) return databaseFailure(response, 'adminExtended.driver_upload_lookup_failed', uploadedFiles.error, 500)
  if (!uploadedFiles.present) return response.status(400).json({ error: 'The driver photo, Aadhaar card, and driving licence must finish uploading before saving.' })
  const { data: driver, error: lookupError } = await supabase.from('drivers')
    .select('id')
    .eq('id', id.data)
    .maybeSingle()
  if (lookupError) return databaseFailure(response, 'adminExtended.driver_document_lookup_failed', lookupError, 500)
  if (!driver) return response.status(404).json({ error: 'Driver not found.' })
  const { data, error } = await supabase.from('documents').insert(
    parsed.data.documents.map((document) => ({
      owner_type: 'driver',
      owner_id: driver.id,
      document_type: document.documentType,
      object_key: document.objectKey,
      verification: 'pending',
    })),
  ).select('id,document_type,verification,created_at')
  if (error) return databaseFailure(response, 'adminExtended.driver_documents_update_failed', error, 500)
  response.status(201).json(data)
})
router.get('/drivers', async (request, response) => {
  const listRange = listWindow(request.query)
  const { data, error, count } = await supabase
    .from('drivers')
    .select('id,vendor_id,auth_user_id,vendors(business_name),name,mobile_e164,latitude,longitude,is_online,is_active,verification', exactCount(listRange))
    .order('name', { ascending: true })
    .range(listRange.from, listRange.to)
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500)
  const driverRows = data ?? []
  const photoResult = await driverProfilePhotoUrls(driverRows)
  if (photoResult.error) return databaseFailure(response, 'adminExtended.driver_profile_photo_failed', photoResult.error, 500)
  sendList(response, listRange, driverRows.map(({ mobile_e164, auth_user_id, ...driver }) => ({
    ...driver,
    has_account: Boolean(auth_user_id),
    mobile_masked: maskAdminMobile(mobile_e164),
    profile_photo_url: photoResult.urls.get(driver.id) ?? null,
  })), count)
})
router.get('/orders/:id', async (request, response) => {
  const bookingId = z.string().uuid().safeParse(request.params.id)
  if (!bookingId.success) return response.status(400).json({ error: 'Invalid booking ID.' })
  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id,reference,customer_id,customer_phone_e164,service_code,capacity_litres,scheduled_for,address_text,latitude,longitude,quoted_amount_paise,status,cancellation_reason,created_at,updated_at,vendor_id,vehicle_id,driver_id,payment_method')
    .eq('id', bookingId.data)
    .maybeSingle()
  if (bookingError) return databaseFailure(response, 'adminExtended.booking_detail_failed', bookingError, 500)
  if (!booking) return response.status(404).json({ error: 'Booking not found.' })

  const customerResult = booking.customer_id
    ? await supabase.from('profiles').select('full_name,phone_e164').eq('id', booking.customer_id).maybeSingle()
    : { data: null, error: null }
  if (customerResult.error) return databaseFailure(response, 'adminExtended.booking_customer_failed', customerResult.error, 500)
  const vendorResult = booking.vendor_id
    ? await supabase.from('vendors').select('business_name').eq('id', booking.vendor_id).maybeSingle()
    : { data: null, error: null }
  if (vendorResult.error) return databaseFailure(response, 'adminExtended.booking_vendor_failed', vendorResult.error, 500)
  const vehicleResult = booking.vehicle_id
    ? await supabase.from('vehicles').select('registration_number').eq('id', booking.vehicle_id).maybeSingle()
    : { data: null, error: null }
  if (vehicleResult.error) return databaseFailure(response, 'adminExtended.booking_vehicle_failed', vehicleResult.error, 500)
  const driverResult = booking.driver_id
    ? await supabase.from('drivers').select('name').eq('id', booking.driver_id).maybeSingle()
    : { data: null, error: null }
  if (driverResult.error) return databaseFailure(response, 'adminExtended.booking_driver_failed', driverResult.error, 500)
  const [paymentResult, eventsResult, schedulesResult, notificationsResult] = await Promise.all([
    supabase.from('payments')
      .select('id,amount_paise,currency,status,method,refunded_paise,captured_at')
      .eq('booking_id', booking.id)
      .maybeSingle(),
    supabase.from('booking_events')
      .select('id,from_status,to_status,note,created_at')
      .eq('booking_id', booking.id)
      .order('created_at', { ascending: true })
      .limit(100),
    supabase.from('booking_schedule_changes')
      .select('previous_scheduled_for,scheduled_for,reason,created_at')
      .eq('booking_id', booking.id)
      .order('created_at', { ascending: true })
      .limit(50),
    supabase.from('admin_notification_outbox')
      .select('id,channel,status,sent_at,failed_at')
      .eq('booking_id', booking.id)
      .order('created_at', { ascending: false })
      .limit(20),
  ])
  const relatedError = paymentResult.error ?? eventsResult.error ?? schedulesResult.error ?? notificationsResult.error
  if (relatedError) return databaseFailure(response, 'adminExtended.booking_related_data_failed', relatedError, 500)
  const customerPhone = customerResult.data?.phone_e164 ?? booking.customer_phone_e164
  const digits = typeof customerPhone === 'string' ? customerPhone.replace(/\D/g, '') : ''
  const customerPhoneMasked = digits.length >= 6
    ? `+91 ${digits.slice(-10, -8)}•••••${digits.slice(-3)}`
    : customerPhone ? '••••' : null
  const events = [
    ...(eventsResult.data ?? []),
    ...(schedulesResult.data ?? []).map((change) => ({
      id: `schedule-${change.created_at}`,
      from_status: null,
      to_status: 'rescheduled',
      note: [
        change.previous_scheduled_for
          ? `From ${change.previous_scheduled_for}`
          : null,
        `To ${change.scheduled_for}`,
        change.reason ? `Reason: ${change.reason}` : null,
      ].filter(Boolean).join(' · '),
      created_at: change.created_at,
    })),
  ].sort((left, right) =>
    new Date(left.created_at ?? 0).getTime() - new Date(right.created_at ?? 0).getTime())
  response.json({
    id: booking.id,
    reference: booking.reference,
    customer_id: booking.customer_id,
    service_code: booking.service_code,
    capacity_litres: booking.capacity_litres,
    scheduled_for: booking.scheduled_for,
    address_text: booking.address_text,
    latitude: booking.latitude,
    longitude: booking.longitude,
    quoted_amount_paise: booking.quoted_amount_paise,
    status: booking.status,
    cancellation_reason: booking.cancellation_reason,
    created_at: booking.created_at,
    updated_at: booking.updated_at,
    vendor_id: booking.vendor_id,
    vehicle_id: booking.vehicle_id,
    driver_id: booking.driver_id,
    payment_method: booking.payment_method,
    customer_name: customerResult.data?.full_name ?? 'Customer',
    customer_phone_masked: customerPhoneMasked,
    vendor_name: vendorResult.data?.business_name ?? null,
    vehicle_registration: vehicleResult.data?.registration_number ?? null,
    driver_name: driverResult.data?.name ?? null,
    payment: paymentResult.data
      ? {
          id: paymentResult.data.id,
          amount_paise: paymentResult.data.amount_paise,
          currency: paymentResult.data.currency,
          status: paymentResult.data.status,
          method: paymentResult.data.method,
          refunded_paise: paymentResult.data.refunded_paise,
          captured_at: paymentResult.data.captured_at,
        }
      : null,
    events,
    notifications: notificationsResult.data ?? [],
  })
})
router.get('/orders/:id/eligible-vehicles', async (request, response) => {
  const bookingId = z.string().uuid().safeParse(request.params.id)
  if (!bookingId.success) return response.status(400).json({ error: 'Invalid booking ID.' })
  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id,status,service_code,capacity_litres,latitude,longitude,vehicle_id,driver_id')
    .eq('id', bookingId.data)
    .maybeSingle()
  if (bookingError) return databaseFailure(response, 'adminExtended.assignment_booking_failed', bookingError, 500)
  if (!booking) return response.status(404).json({ error: 'Booking not found.' })
  if (!['pending_vendor', 'cancelled'].includes(booking.status)) {
    return response.status(409).json({ error: 'This booking cannot be assigned in its current state.' })
  }

  const [vendorsResult, vehiclesResult, driversResult, assignmentsResult] = await Promise.all([
    supabase.from('vendors').select('id,business_name,is_online,verification').limit(2000),
    supabase.from('vehicles').select('id,vendor_id,registration_number,capacity_litres,supported_services,is_active,verification').limit(2000),
    supabase.from('drivers').select('id,vendor_id,name,latitude,longitude,is_active,is_online,verification').limit(2000),
    supabase.from('bookings')
      .select('id,vehicle_id,driver_id')
      .in('status', ['vendor_assigned', 'accepted', 'en_route', 'arrived'])
      .limit(2000),
  ])
  const lookupError = vendorsResult.error ?? vehiclesResult.error ?? driversResult.error ?? assignmentsResult.error
  if (lookupError) return databaseFailure(response, 'adminExtended.assignment_candidates_failed', lookupError, 500)
  const vendors = new Map((vendorsResult.data ?? []).map((vendor) => [vendor.id, vendor]))
  const assignedVehicles = new Set((assignmentsResult.data ?? [])
    .filter((item) => item.id !== booking.id && item.vehicle_id)
    .map((item) => item.vehicle_id))
  const assignedDrivers = new Set((assignmentsResult.data ?? [])
    .filter((item) => item.id !== booking.id && item.driver_id)
    .map((item) => item.driver_id))
  const distanceKm = (latitude: number | null, longitude: number | null) => {
    if (latitude == null || longitude == null || booking.latitude == null || booking.longitude == null) return null
    const radians = (degrees: number) => degrees * Math.PI / 180
    const lat1 = radians(Number(booking.latitude))
    const lat2 = radians(Number(latitude))
    const deltaLat = lat2 - lat1
    const deltaLon = radians(Number(longitude)) - radians(Number(booking.longitude))
    const a = Math.sin(deltaLat / 2) ** 2
      + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  }
  const options = (vehiclesResult.data ?? []).flatMap((vehicle) => {
    const vendor = vendors.get(vehicle.vendor_id)
    if (!vendor) return []
    const vendorDrivers = (driversResult.data ?? []).filter((driver) => driver.vendor_id === vendor.id)
    const availableDrivers = vendorDrivers.filter((driver) =>
      driver.is_active
      && driver.is_online
      && driver.verification === 'approved'
      && (!assignedDrivers.has(driver.id) || driver.id === booking.driver_id))
    const drivers = availableDrivers.length ? availableDrivers : [vendorDrivers[0] ?? null]
    return drivers.map((driver) => {
      let reason: string | null = null
      if (vendor.verification !== 'approved') reason = 'Partner documents are not approved'
      else if (!vendor.is_online) reason = 'Partner is offline'
      else if (!vehicle.is_active || vehicle.verification !== 'approved') reason = 'Vehicle documents are not approved'
      else if ((vehicle.capacity_litres ?? 0) < (booking.capacity_litres ?? 0)) reason = 'Vehicle is too small for this booking'
      else if (!(vehicle.supported_services ?? []).includes(booking.service_code)) reason = 'Vehicle does not support this service'
      else if (assignedVehicles.has(vehicle.id) && vehicle.id !== booking.vehicle_id) reason = 'Vehicle is already assigned'
      else if (!driver) reason = 'No approved driver is available'
      else if (!driver.is_active || !driver.is_online || driver.verification !== 'approved') reason = 'Driver is not available or verified'
      else if (assignedDrivers.has(driver.id) && driver.id !== booking.driver_id) reason = 'Driver is already assigned'
      const distance = driver ? distanceKm(driver.latitude, driver.longitude) : null
      return {
        vehicleId: vehicle.id,
        vendorId: vendor.id,
        driverId: driver?.id ?? null,
        registrationNumber: vehicle.registration_number,
        vendorName: vendor.business_name,
        driverName: driver?.name ?? null,
        capacityLitres: vehicle.capacity_litres ?? 0,
        distanceKm: distance == null ? null : Math.round(distance * 10) / 10,
        eligible: reason == null,
        reason,
      }
    })
  }).sort((left, right) => {
    if (left.eligible !== right.eligible) return left.eligible ? -1 : 1
    return (left.distanceKm ?? Number.POSITIVE_INFINITY) - (right.distanceKm ?? Number.POSITIVE_INFINITY)
  })
  response.json({ rows: options })
})
router.patch('/orders/:id/assignment', async (request, response) => {
  const parsed = z.object({
    vendorId: z.string().uuid().optional(),
    vehicleId: z.string().uuid().optional(),
    driverId: z.string().uuid().optional(),
    reason: z.string().trim().max(500).optional(),
  }).refine((value) => value.vendorId || value.vehicleId || value.driverId, {
    message: 'At least one assignment is required',
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid assignment' })
  const { data, error } = await transitionBooking({
    bookingId: request.params.id,
    actorId: request.authUser!.id,
    status: 'vendor_assigned',
    vendorId: parsed.data.vendorId,
    vehicleId: parsed.data.vehicleId,
    driverId: parsed.data.driverId,
    assignmentReason: parsed.data.reason,
  })
  if (error || !data) {
    return failure(
      response,
      error?.message.includes('NOT_FOUND') ? 404 : 409,
      error?.message.includes('NOT_FOUND') ? 'Booking not found.' : 'The booking cannot be updated in its current state.',
      'adminExtended.transition_failed',
      error,
    )
  }

  const assignment = data as {
    id: string
    reference: string
    customer_id?: string
    vendor_id?: string
    driver_id?: string
  }
  emitRealtime('booking.updated', {
    bookingId: request.params.id,
    status: 'vendor_assigned',
  }, assignment.customer_id)
  if (assignment.vendor_id) {
    emitRealtimeToVendor(assignment.vendor_id, 'booking.updated', {
      bookingId: request.params.id,
      status: 'vendor_assigned',
    })
  }
  void notifyCustomerOfBookingStatus(request.params.id, 'vendor_assigned')

  try {
    if (assignment.driver_id) {
      await notifyAssignedDriver(assignment.driver_id, assignment.id, assignment.reference)
    } else {
      await dispatchDriverOffers(assignment.id)
    }
  } catch (dispatchError) {
    logger.error('admin.driver_assignment_notification_failed', {
      bookingId: assignment.id,
      error: dispatchError instanceof Error ? dispatchError.message : 'Unknown error',
    })
    return response.status(500).json({
      error: 'The vendor assignment was saved, but the driver could not be notified. Refresh the order to retry.',
    })
  }
  response.json(data)
})
router.patch('/orders/:id/reschedule', async (request, response) => {
  const bookingId = z.string().uuid().safeParse(request.params.id)
  const parsed = z.object({
    scheduledFor: z.string().datetime(),
    reason: z.string().trim().min(2).max(500),
  }).safeParse(request.body)
  if (!bookingId.success || !parsed.success || new Date(parsed.data.scheduledFor).getTime() <= Date.now()) {
    return response.status(400).json({ error: 'A valid future schedule and reason are required.' })
  }
  const { data, error } = await supabase.rpc('admin_reschedule_booking', {
    p_booking_id: bookingId.data,
    p_actor_id: request.authUser!.id,
    p_scheduled_for: parsed.data.scheduledFor,
    p_reason: parsed.data.reason,
  })
  if (error || !data) {
    const message = error?.message ?? ''
    const missing = message.includes('BOOKING_NOT_FOUND')
    const status = missing
      ? 404
      : message.includes('ADMIN_ACCESS_REQUIRED')
        ? 403
        : /BOOKING_CANNOT_BE_RESCHEDULED|RESCHEDULE_TIME_INVALID|RESCHEDULE_REASON_REQUIRED/.test(message)
          ? 409
          : error ? 500 : 409
    return failure(
      response,
      status,
      missing ? 'Booking not found.' : 'The booking cannot be rescheduled in its current state.',
      'adminExtended.reschedule_failed',
      error,
    )
  }
  emitRealtime('booking.updated', {
    bookingId: data.id,
    status: data.status,
    scheduledFor: data.scheduled_for,
  }, data.customer_id)
  void notifyCustomerOfBookingStatus(data.id, 'rescheduled')
  response.json({
    id: data.id,
    reference: data.reference,
    status: data.status,
    scheduled_for: data.scheduled_for,
  })
})
router.get('/orders/:id/driver-contact', async (request, response) => {
  const parsedId = z.string().uuid().safeParse(request.params.id)
  if (!parsedId.success) return response.status(400).json({ error: 'Invalid booking ID.' })
  const { data: booking, error: bookingError } = await supabase.from('bookings')
    .select('id,driver_id,vendor_id,status')
    .eq('id', parsedId.data)
    .maybeSingle()
  if (bookingError) return databaseFailure(response, 'adminExtended.driver_contact_booking_failed', bookingError, 500)
  if (!booking) return response.status(404).json({ error: 'Booking not found.' })
  if (!booking.driver_id || !booking.vendor_id) {
    return response.status(409).json({ error: 'No driver is assigned to this booking.' })
  }
  const { data: driver, error: driverError } = await supabase.from('drivers')
    .select('id,name,mobile_e164')
    .eq('id', booking.driver_id)
    .eq('vendor_id', booking.vendor_id)
    .maybeSingle()
  if (driverError) return databaseFailure(response, 'adminExtended.driver_contact_lookup_failed', driverError, 500)
  if (!driver) return response.status(404).json({ error: 'Assigned driver not found.' })
  response.json({ driverId: driver.id, name: driver.name, phone: driver.mobile_e164 })
})
router.post('/orders/:id/notify-customer', async (request, response) => {
  const parsedId = z.string().uuid().safeParse(request.params.id)
  const parsedBody = z.object({
    message: z.string().trim().min(2).max(500),
  }).safeParse(request.body)
  if (!parsedId.success || !parsedBody.success) {
    return response.status(400).json({ error: 'A valid booking ID and message are required.' })
  }
  const { data: booking, error: bookingError } = await supabase.from('bookings')
    .select('id,customer_id,status')
    .eq('id', parsedId.data)
    .maybeSingle()
  if (bookingError) return databaseFailure(response, 'adminExtended.dispatch_notification_booking_failed', bookingError, 500)
  if (!booking) return response.status(404).json({ error: 'Booking not found.' })
  if (!['pending_vendor', 'vendor_assigned', 'accepted', 'en_route', 'arrived'].includes(booking.status)) {
    return response.status(409).json({ error: 'Customer updates are only available for active bookings.' })
  }
  if (!booking.customer_id) return response.status(409).json({ error: 'This booking has no registered customer account.' })
  try {
    const notification = await notifyCustomer({
      customerId: booking.customer_id,
      eventType: 'booking_dispatcher_delay',
      title: 'Delivery update',
      detail: parsedBody.data.message,
      bookingId: booking.id,
    })
    response.status(201).json({
      notified: notification !== null,
      reason: notification === null ? 'notifications_disabled' : null,
    })
  } catch (error) {
    return failure(response, 500, 'The customer notification could not be created.', 'adminExtended.dispatch_notification_failed', error)
  }
})
router.patch('/orders/:id/status', async (request, response) => {
  const parsed = z.object({ status: z.enum(['pending_vendor', 'vendor_assigned', 'accepted', 'en_route', 'arrived', 'delivered']) }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid booking status' })
  const { data, error } = await transitionBooking({ bookingId: request.params.id, actorId: request.authUser!.id, status: parsed.data.status as BookingStatus })
  if (error || !data) return failure(response, error?.message.includes('NOT_FOUND') ? 404 : 409, error?.message.includes('NOT_FOUND') ? 'Booking not found.' : 'The booking cannot be updated in its current state.', 'adminExtended.transition_failed', error)
  emitRealtime('booking.updated', { bookingId: request.params.id, status: parsed.data.status }, (data as { customer_id?: string }).customer_id)
  if (parsed.data.status === 'delivered') {
    const row = data as { reference?: string; customer_id?: string; vendor_id?: string }
    try {
      await createInvoiceIfEligible(request.params.id)
    } catch (invoiceError) {
      logger.error('invoice.generation_failed', { bookingId: request.params.id, error: invoiceError instanceof Error ? invoiceError.message : String(invoiceError) })
    }
    if (config.featureFlags.vendor_earnings_realtime_enabled && row.vendor_id) emitRealtimeToVendor(row.vendor_id, 'booking.updated', { bookingId: request.params.id, status: parsed.data.status })
    emitBookingLifecycleEvent('booking.delivered', { bookingId: request.params.id, reference: row.reference, deliveredAt: new Date().toISOString() }, row.customer_id)
    void notifyCustomerOfBookingWhatsApp(request.params.id, 'delivery_confirmation', { reference: row.reference ?? request.params.id })
  } else if (parsed.data.status === 'accepted') {
    void notifyCustomerOfBookingStatus(request.params.id, 'accepted')
  } else if (parsed.data.status === 'pending_vendor' || parsed.data.status === 'vendor_assigned' || parsed.data.status === 'en_route' || parsed.data.status === 'arrived') {
    void notifyCustomerOfBookingStatus(request.params.id, parsed.data.status)
  }
  response.json(data)
})
router.post('/orders/:id/cancel', async (request, response) => { const parsed = z.object({ reason: z.string().trim().min(2).max(500) }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Cancellation reason is required' }); const { data, error } = await transitionBooking({ bookingId: request.params.id, actorId: request.authUser!.id, status: 'cancelled', cancellationReason: parsed.data.reason }); if (error || !data) return failure(response, error?.message.includes('NOT_FOUND') ? 404 : 409, error?.message.includes('NOT_FOUND') ? 'Booking not found.' : 'The booking cannot be updated in its current state.', 'adminExtended.transition_failed', error); emitRealtime('booking.updated', { bookingId: request.params.id, status: 'cancelled' }, (data as { customer_id?: string }).customer_id); void notifyCustomerOfBookingStatus(request.params.id, 'cancelled'); response.json(data) })
router.post('/audit-logs', async (request, response) => { const parsed = z.object({ action: z.string(), entityType: z.string(), entityId: z.string().uuid().optional(), metadata: z.record(z.string(), z.unknown()).optional() }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid audit entry' }); const { data, error } = await supabase.from('audit_logs').insert({ actor_id: request.authUser!.id, action: parsed.data.action, entity_type: parsed.data.entityType, entity_id: parsed.data.entityId, metadata: parsed.data.metadata ?? {} }).select().single(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); response.status(201).json(data) })
router.get('/feature-flags', async (_request, response) => { let flags; try { flags = await cachedCatalog('admin.feature-flags', async () => { const { data, error } = await supabase.from('configs').select('key,value'); if (error) throw error; return data ?? [] }) } catch (error) { return databaseFailure(response, 'adminExtended.database_error', error, 500) } response.json(Object.fromEntries(flags.map((entry) => [entry.key, entry.value]))) })
router.get('/services', async (request, response) => { const listRange = listWindow(request.query); const { data, error, count } = await supabase.from('service_catalog').select('*', exactCount(listRange)).order('name').range(listRange.from, listRange.to); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); sendList(response, listRange, data ?? [], count) })
router.get('/services/:id/pricing-history', async (request, response) => {
  const parsed = z.string().uuid().safeParse(request.params.id)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid service id' })
  const { data, error } = await supabase.from('service_pricing_history')
    .select('id,service_id,service_code,changed_by,action,old_base_price_paise,new_base_price_paise,old_config,new_config,created_at')
    .eq('service_id', parsed.data)
    .order('created_at', { ascending: false })
    .limit(100)
  if (error) return databaseFailure(response, 'adminExtended.pricing_history_failed', error, 500)
  const history = data ?? []
  const actorIds = [...new Set(history.map((entry) => entry.changed_by).filter((id): id is string => Boolean(id)))]
  if (!actorIds.length) return response.json(history.map((entry) => ({ ...entry, changed_by_name: null })))
  const { data: profiles, error: profilesError } = await supabase.from('profiles').select('id,full_name').in('id', actorIds)
  if (profilesError) return databaseFailure(response, 'adminExtended.pricing_history_failed', profilesError, 500)
  const names = new Map((profiles ?? []).map((profile) => [profile.id, profile.full_name]))
  response.json(history.map((entry) => ({ ...entry, changed_by_name: entry.changed_by ? names.get(entry.changed_by) ?? null : null })))
})
router.get('/subscriptions', async (request, response) => { const listRange = listWindow(request.query); const { data, error, count } = await supabase.from('subscriptions').select('*, profiles(full_name)', exactCount(listRange)).order('created_at', { ascending: false }).range(listRange.from, listRange.to); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); sendList(response, listRange, data ?? [], count) })
router.patch('/subscriptions/:id', async (request, response) => { const parsed = z.object({ status: z.enum(['active', 'paused', 'cancelled']) }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid subscription status' }); const { data, error } = await supabase.from('subscriptions').update({ status: parsed.data.status, updated_at: new Date().toISOString() }).eq('id', request.params.id).select().single(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); response.json(data) })
router.get('/contracts', async (request, response) => { const listRange = listWindow(request.query); const { data, error, count } = await supabase.from('customer_contracts').select('*', exactCount(listRange)).order('created_at', { ascending: false }).range(listRange.from, listRange.to); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); sendList(response, listRange, data ?? [], count) })
router.patch('/contracts/:id', async (request, response) => { const parsed = z.object({ status: z.enum(['requested', 'under_review', 'approved', 'rejected', 'active']) }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid contract status' }); const { data, error } = await supabase.from('customer_contracts').update({ status: parsed.data.status }).eq('id', request.params.id).select().single(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); response.json(data) })
router.get('/enquiries', async (request, response) => { const page = Math.max(1, Number(request.query.page ?? 1)); const pageSize = Math.min(100, Math.max(1, Number(request.query.pageSize ?? 50))); const { data, error, count } = await supabase.from('enquiries').select('*', { count: 'exact' }).order('created_at', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); response.json({ rows: data ?? [], page, pageSize, total: count ?? 0 }) })
router.get('/enquiries/:id/history', async (request, response) => {
  const parsed = z.string().uuid().safeParse(request.params.id)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid enquiry ID' })
  const { data, error } = await supabase
    .from('enquiry_history')
    .select('id,enquiry_id,actor_id,actor_type,action,old_status,new_status,response,created_at')
    .eq('enquiry_id', parsed.data)
    .order('created_at', { ascending: true })
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500)
  response.json(data ?? [])
})
router.patch('/enquiries/:id', async (request, response) => {
  const parsed = z.object({
    status: z.enum(['new', 'in_progress', 'resolved', 'closed']),
    response: z.string().max(2000).optional(),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid enquiry update' })
  const update: Record<string, unknown> = {
    status: parsed.data.status,
    updated_by: request.authUser!.id,
    updated_at: new Date().toISOString(),
  }
  if (parsed.data.response !== undefined) update.response = parsed.data.response
  const { data, error } = await supabase
    .from('enquiries')
    .update(update)
    .eq('id', request.params.id)
    .select()
    .maybeSingle()
  if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400)
  if (!data) return response.status(404).json({ error: 'Enquiry not found' })
  response.json(data)
})
router.post('/services', async (request, response) => { const parsed = z.object({ code: z.string().min(2), name: z.string().min(2), description: z.string().optional(), basePricePaise: z.number().int().nonnegative(), isActive: z.boolean().default(true), effectiveFrom: z.string().date().optional(), effectiveTo: z.string().date().optional(), capacityOptions: z.array(z.string().min(1).max(100)).max(50).optional(), detailOptions: z.array(z.string().min(1).max(200)).max(50).optional(), waterTypeOptions: z.array(z.string().min(1).max(100)).max(50).optional(), tankerCountOptions: z.array(z.string().regex(/^[1-5]$/)).max(5).optional(), optionSurchargesPaise: optionSurchargesPaiseSchema }).refine((value) => !value.effectiveFrom || !value.effectiveTo || value.effectiveFrom <= value.effectiveTo, { message: 'Effective date range is invalid' }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid service pricing', details: parsed.error.flatten() }); const { data, error } = await supabase.from('service_catalog').insert({ code: parsed.data.code, name: parsed.data.name, description: parsed.data.description ?? null, base_price_paise: parsed.data.basePricePaise, is_active: parsed.data.isActive, updated_by: request.authUser!.id, config: { effectiveFrom: parsed.data.effectiveFrom, effectiveTo: parsed.data.effectiveTo, capacityOptions: parsed.data.capacityOptions, detailOptions: parsed.data.detailOptions, waterTypeOptions: parsed.data.waterTypeOptions, tankerCountOptions: parsed.data.tankerCountOptions, optionSurchargesPaise: parsed.data.optionSurchargesPaise } }).select().single(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); await invalidateCatalog('customer.services', 'vendor.services.base'); response.status(201).json(data) })
router.patch('/services/:id/pricing', async (request, response) => { const parsed = z.object({ effectiveFrom: z.string().date().optional(), effectiveTo: z.string().date().optional(), basePricePaise: z.number().int().nonnegative().optional(), capacityOptions: z.array(z.string().min(1).max(100)).max(50).optional(), detailOptions: z.array(z.string().min(1).max(200)).max(50).optional(), waterTypeOptions: z.array(z.string().min(1).max(100)).max(50).optional(), tankerCountOptions: z.array(z.string().regex(/^[1-5]$/)).max(5).optional(), optionSurchargesPaise: optionSurchargesPaiseSchema }).refine((value) => !value.effectiveFrom || !value.effectiveTo || value.effectiveFrom <= value.effectiveTo, { message: 'Effective date range is invalid' }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid pricing dates' }); const { data: current, error: currentError } = await supabase.from('service_catalog').select('config').eq('id', request.params.id).maybeSingle(); if (currentError) return databaseFailure(response, 'adminExtended.pricing_lookup_failed', currentError, 500); if (!current) return response.status(404).json({ error: 'Service not found' }); const optionKeys = ['capacityOptions', 'detailOptions', 'waterTypeOptions', 'tankerCountOptions', 'optionSurchargesPaise'] as const; const update: Record<string, unknown> = { updated_by: request.authUser!.id, config: { ...(current.config ?? {}), effectiveFrom: parsed.data.effectiveFrom ?? current.config?.effectiveFrom, effectiveTo: parsed.data.effectiveTo ?? current.config?.effectiveTo, ...Object.fromEntries(optionKeys.filter((key) => parsed.data[key] !== undefined).map((key) => [key, parsed.data[key]])) } }; if (parsed.data.basePricePaise !== undefined) update.base_price_paise = parsed.data.basePricePaise; const { data, error } = await supabase.from('service_catalog').update(update).eq('id', request.params.id).select().maybeSingle(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); if (!data) return response.status(404).json({ error: 'Service not found' }); await invalidateCatalog('customer.services', 'vendor.services.base'); response.json(data) })
router.patch('/services/:id', async (request, response) => { const parsed = z.object({ name: z.string().min(2).optional(), description: z.string().optional(), basePricePaise: z.number().nonnegative().optional(), isActive: z.boolean().optional(), capacityOptions: z.array(z.string().min(1).max(100)).max(50).optional(), detailOptions: z.array(z.string().min(1).max(200)).max(50).optional(), waterTypeOptions: z.array(z.string().min(1).max(100)).max(50).optional(), tankerCountOptions: z.array(z.string().regex(/^[1-5]$/)).max(5).optional(), optionSurchargesPaise: optionSurchargesPaiseSchema }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid service', details: parsed.error.flatten() }); const update: Record<string, unknown> = { updated_by: request.authUser!.id }; if (parsed.data.name) update.name = parsed.data.name; if (parsed.data.description !== undefined) update.description = parsed.data.description; if (parsed.data.basePricePaise !== undefined) update.base_price_paise = parsed.data.basePricePaise; if (parsed.data.isActive !== undefined) update.is_active = parsed.data.isActive; const optionKeys = ['capacityOptions', 'detailOptions', 'waterTypeOptions', 'tankerCountOptions', 'optionSurchargesPaise'] as const; if (optionKeys.some((key) => parsed.data[key] !== undefined)) { const { data: current, error: currentError } = await supabase.from('service_catalog').select('config').eq('id', request.params.id).single(); if (currentError) return databaseFailure(response, 'adminExtended.pricing_lookup_failed', currentError, 500); update.config = { ...(current?.config ?? {}), ...Object.fromEntries(optionKeys.filter((key) => parsed.data[key] !== undefined).map((key) => [key, parsed.data[key]])) }; } const { data, error } = await supabase.from('service_catalog').update(update).eq('id', request.params.id).select().single(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); await invalidateCatalog('customer.services', 'vendor.services.base'); response.json(data) })
  router.get('/payments', async (request, response) => { const page = Math.max(1, Number(request.query.page ?? 1)); const pageSize = Math.min(100, Math.max(1, Number(request.query.pageSize ?? 50))); let query = supabase.from('payments').select('id,booking_id,provider,provider_order_id,provider_payment_id,amount_paise,currency,status,method,refunded_paise,captured_at,reconciliation_note,created_at', { count: 'exact' }); if (request.query.attention === '1' || request.query.attention === 'true') query = query.in('reconciliation_note', [...ATTENTION_NOTES]); const { data, error, count } = await query.order('created_at', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); response.json({ rows: data ?? [], page, pageSize, total: count ?? 0 }) })
 router.get('/payments/:id', async (request, response) => { const { data, error } = await supabase.from('payments').select('id,booking_id,provider,provider_order_id,provider_payment_id,amount_paise,currency,status,method,refunded_paise,captured_at,reconciliation_note,created_at').eq('id', request.params.id).maybeSingle(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); if (!data) return response.status(404).json({ error: 'Payment not found' }); response.json(data) })
 router.get('/payouts', async (request, response) => { const page = Math.max(1, Number(request.query.page ?? 1)); const pageSize = Math.min(100, Math.max(1, Number(request.query.pageSize ?? 50))); const { data, error, count } = await supabase.from('vendor_payouts').select('id,vendor_id,amount,status,period_start,period_end,provider_reference,created_at,updated_at', { count: 'exact' }).order('created_at', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); response.json({ rows: data ?? [], page, pageSize, total: count ?? 0 }) })
router.patch('/payouts/:id/status', async (request, response) => { const parsed = z.object({ status: z.enum(['pending', 'processing', 'paid', 'failed']) }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid payout status' }); const { data, error } = await supabase.from('vendor_payouts').update({ status: parsed.data.status, updated_at: new Date().toISOString() }).eq('id', request.params.id).select('*, vendors(owner_profile_id)').single(); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 400); const ownerId = (data as { vendors?: { owner_profile_id?: string } }).vendors?.owner_profile_id; if (ownerId) await supabase.from('notifications').insert({ recipient_id: ownerId, event_type: 'payout_updated', title: 'Payout status updated', payload: { payoutId: request.params.id, status: parsed.data.status } }); response.json(data) })
router.post('/payouts/settle', async (request, response) => { const parsed = z.object({ from: z.string().date(), to: z.string().date(), vendorShareRate: z.number().positive().max(1).default(DEFAULT_VENDOR_SHARE_RATE) }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid payout period' }); const from = `${parsed.data.from}T00:00:00.000Z`; const to = `${parsed.data.to}T23:59:59.999Z`; const { data: bookings, error: bookingError } = await supabase.from('bookings').select('id,vendor_id,quoted_amount_paise').eq('status', 'delivered').is('settled_payout_id', null).gte('updated_at', from).lte('updated_at', to).not('vendor_id', 'is', null); if (bookingError) return databaseFailure(response, 'adminExtended.settlement_lookup_failed', bookingError, 500); const payouts = buildVendorPayouts(bookings ?? [], parsed.data.vendorShareRate, { from: parsed.data.from, to: parsed.data.to }); if (!payouts.length) return response.status(201).json({ payouts: [], vendorShareRate: parsed.data.vendorShareRate }); const { data, error } = await supabase.rpc('record_vendor_payouts', { p_payouts: payouts }); if (error) return databaseFailure(response, 'adminExtended.settlement_failed', error, 409, 'Payouts could not be recorded. Check the period and try again.'); response.status(201).json({ payouts: data ?? [], vendorShareRate: parsed.data.vendorShareRate }) })
router.get('/complaints', async (request, response) => { const page = Math.max(1, Number(request.query.page ?? 1)); const pageSize = Math.min(100, Math.max(1, Number(request.query.pageSize ?? 50))); const { data, error, count } = await supabase.from('complaints').select('*', { count: 'exact' }).order('created_at', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); response.json({ rows: data ?? [], page, pageSize, total: count ?? 0 }) })
router.patch('/complaints/:id', async (request, response) => { const parsed = z.object({ status: z.string().min(2), resolution: z.string().max(2000).optional() }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid complaint update' }); const { data, error } = await supabase.from('complaints').update({ status: parsed.data.status, response: parsed.data.resolution ?? undefined }).eq('id', request.params.id).select().single(); if (error) return databaseFailure(response, 'adminExtended.complaint_update_failed', error, 400); response.json(data) })
router.get('/alerts', async (request, response) => { const status = typeof request.query.status === 'string' ? request.query.status : undefined; const { data: bookings, error: bookingError } = await supabase.from('bookings').select('id,reference,status,customer_id,vendor_id,service_code,address_text,latitude,longitude,created_at,updated_at').in('status', ['pending_vendor', 'arrived']).order('updated_at', { ascending: false }).limit(100); if (bookingError) return databaseFailure(response, 'adminExtended.database_error', bookingError, 500); const candidates = (bookings ?? []).map((booking) => ({ booking_id: booking.id, alert_type: booking.status === 'pending_vendor' ? 'unassigned' : 'delivery_exception', title: booking.status === 'pending_vendor' ? 'Unassigned order' : 'Delivery exception', detail: `${booking.reference} requires dispatcher attention`, updated_at: booking.updated_at })); if (candidates.length) { const { error } = await supabase.from('dispatcher_alerts').upsert(candidates, { onConflict: 'booking_id,alert_type', ignoreDuplicates: true }); if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500) } let query = supabase.from('dispatcher_alerts').select('*, bookings(reference,status,customer_id,vendor_id,service_code,address_text,latitude,longitude)').order('updated_at', { ascending: false }).limit(100); if (status) query = query.eq('status', status); const { data, error } = await query; if (error) return databaseFailure(response, 'adminExtended.database_error', error, 500); response.json(data ?? []) })
router.patch('/alerts/:id', async (request, response) => { const parsed = z.object({ status: z.enum(['open', 'resolved', 'dismissed']) }).safeParse(request.body); if (!parsed.success) return response.status(400).json({ error: 'Invalid alert status' }); const update = { status: parsed.data.status, updated_at: new Date().toISOString(), resolved_at: parsed.data.status === 'open' ? null : new Date().toISOString(), resolved_by: parsed.data.status === 'open' ? null : request.authUser!.id }; const { data, error } = await supabase.from('dispatcher_alerts').update(update).eq('id', request.params.id).select().single(); if (error || !data) return failure(response, error ? 400 : 404, error ? 'Alert could not be updated.' : 'Alert not found.', 'adminExtended.alert_update_failed', error); response.json(data) })
export default router
