import { databasePool } from '../database.js'
import { config } from '../config.js'
import { logger } from '../lib/logger.js'
import { supabase } from '../supabase.js'
import { sendTemplateEmail } from './emailTemplates.js'
import { sendTemplateWhatsApp } from './whatsapp.js'

type TrackingOutboxRow = {
  id: string
  booking_id: string
  event_type: 'assigned' | 'reassigned' | 'trip_started' | 'cancelled' | 'delivered'
  channel: 'email' | 'whatsapp'
  attempts: number
}

type BookingMessageContext = {
  booking: {
    id: string
    reference: string
    order_group_reference: string | null
    status: string
    customer_id: string | null
    scheduled_for: string | null
    driver_id: string | null
    vehicle_id: string | null
  }
  vars: Record<string, string>
  email: string | null
  phone: string | null
  whatsappOptIn: boolean
}

const activeStatuses = new Set(['vendor_assigned', 'accepted', 'en_route', 'arrived'])

function retryDelay(attempt: number) {
  return [60_000, 120_000, 240_000, 480_000, 960_000][Math.min(attempt - 1, 4)]!
}

function isPermanentFailure(reason: string) {
  return /not configured|missing or inactive|no customer account|no registered|opt-in is not recorded|no assigned driver|booking is no longer active|booking no longer exists/i.test(reason)
}

function eventStatus(event: TrackingOutboxRow['event_type']) {
  switch (event) {
    case 'assigned': return 'Driver assigned'
    case 'reassigned': return 'Driver reassigned'
    case 'trip_started': return 'En route'
    case 'cancelled': return 'Cancelled'
    case 'delivered': return 'Delivered'
  }
}

function clean(value: string | null | undefined, fallback: string) {
  return value?.trim().replace(/[\r\n]/g, ' ') || fallback
}

async function loadContext(row: TrackingOutboxRow): Promise<BookingMessageContext> {
  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id,reference,order_group_reference,status,customer_id,scheduled_for,driver_id,vehicle_id')
    .eq('id', row.booking_id)
    .maybeSingle()
  if (bookingError) throw new Error(`Booking lookup failed: ${bookingError.message}`)
  if (!booking) throw new Error('Booking no longer exists')
  if (!booking.customer_id) throw new Error('No customer account is registered for this booking')

  const [profileResult, userResult, vehicleResult, driverResult] = await Promise.all([
    supabase.from('profiles').select('phone_e164,whatsapp_tracking_opt_in').eq('id', booking.customer_id).maybeSingle(),
    supabase.auth.admin.getUserById(booking.customer_id),
    booking.vehicle_id
      ? supabase.from('vehicles').select('registration_number').eq('id', booking.vehicle_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    booking.driver_id
      ? supabase.from('drivers').select('name,mobile_e164').eq('id', booking.driver_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ])
  const lookupError = profileResult.error ?? userResult.error ?? vehicleResult.error ?? driverResult.error
  if (lookupError) throw new Error(`Tracking message contact lookup failed: ${lookupError.message}`)

  const rawEmail = userResult.data.user?.email?.trim() ?? ''
  const email = rawEmail && !/@(?:guest|phone)\.urbantanker\.local$/i.test(rawEmail)
    ? rawEmail
    : null
  const phone = profileResult.data?.phone_e164?.trim() || null
  const trackingStatus = eventStatus(row.event_type)
  const trackingUrl = `${config.FRONTEND_ORIGIN}/track/${booking.id}`
  const etaDate = booking.scheduled_for ? new Date(booking.scheduled_for) : null
  const eta = etaDate && Number.isFinite(etaDate.getTime())
    ? new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(etaDate)
    : 'To be confirmed'

  return {
    booking,
    email,
    phone,
    whatsappOptIn: profileResult.data?.whatsapp_tracking_opt_in === true,
    vars: {
      reference: clean(booking.order_group_reference ?? booking.reference, booking.reference),
      status: trackingStatus,
      driver: clean(driverResult.data?.name, 'Delivery partner'),
      phone: clean(driverResult.data?.mobile_e164, 'To be confirmed'),
      vehicle: clean(vehicleResult.data?.registration_number, 'To be confirmed'),
      eta,
      trackingUrl,
    },
  }
}

async function markFailed(row: TrackingOutboxRow, reason: string) {
  const permanent = isPermanentFailure(reason) || row.attempts >= 5
  await databasePool!.query(`
    update public.customer_tracking_message_outbox
    set status = $2,
        last_error = $3,
        next_attempt_at = case when $2 = 'failed' then now() + ($4::bigint * interval '1 millisecond') else next_attempt_at end,
        failed_at = case when $2 = 'permanent_failed' then now() else failed_at end,
        updated_at = now()
    where id = $1
  `, [row.id, permanent ? 'permanent_failed' : 'failed', reason.slice(0, 500), retryDelay(row.attempts)])
  logger.warn('booking_tracking_message.failed', {
    bookingId: row.booking_id,
    event: row.event_type,
    channel: row.channel,
    permanent,
    reason,
  })
}

async function processRow(row: TrackingOutboxRow) {
  const context = await loadContext(row)
  const terminalEvent = row.event_type === 'cancelled' || row.event_type === 'delivered'
  const activeEvent = !terminalEvent
  if (activeEvent && (!activeStatuses.has(context.booking.status) || !context.booking.driver_id)) {
    throw new Error('Booking is no longer active with an assigned driver')
  }

  if (row.channel === 'email' && !context.email) {
    throw new Error('No registered customer email')
  }
  if (row.channel === 'whatsapp' && !context.phone) {
    throw new Error('No registered customer mobile number')
  }
  if (row.channel === 'whatsapp' && !context.whatsappOptIn) {
    throw new Error('WhatsApp opt-in is not recorded')
  }

  const template = terminalEvent ? 'booking_tracking_terminal' : 'booking_tracking_active'
  const vars: Record<string, string> = terminalEvent
    ? {
      reference: clean(context.vars.reference, context.booking.reference),
      status: clean(context.vars.status, eventStatus(row.event_type)),
    }
    : context.vars
  const result = row.channel === 'email'
    ? await sendTemplateEmail(template, context.email!, vars)
    : await sendTemplateWhatsApp(template, context.phone!, vars)

  if (!result.queued) throw new Error(result.reason ?? 'Tracking message was not accepted by the provider')
  await databasePool!.query(`
    update public.customer_tracking_message_outbox
    set status = 'sent',
        provider_message_id = $2,
        provider_response = $3::jsonb,
        last_error = null,
        sent_at = now(),
        failed_at = null,
        updated_at = now()
    where id = $1
  `, [
    row.id,
    'requestId' in result ? result.requestId ?? null : 'providerMessageId' in result ? result.providerMessageId ?? null : null,
    JSON.stringify({ accepted: true }),
  ])
  logger.info('booking_tracking_message.sent', {
    bookingId: row.booking_id,
    event: row.event_type,
    channel: row.channel,
  })
}

export async function runBookingTrackingMessageOutboxSweep(batchSize = 50) {
  if (!databasePool) return { scanned: 0, sent: 0, failed: 0 }
  const client = await databasePool.connect()
  try {
    const recovered = await client.query<{ booking_id: string; channel: string; attempts: number }>(`
      update public.customer_tracking_message_outbox
      set status = case when attempts >= 5 then 'permanent_failed' else 'failed' end,
          last_error = 'A previous delivery attempt was interrupted.',
          next_attempt_at = now(),
          failed_at = case when attempts >= 5 then now() else failed_at end,
          updated_at = now()
      where status = 'sending'
        and updated_at < now() - interval '5 minutes'
      returning booking_id, channel, attempts
    `)
    if (recovered.rowCount) {
      logger.warn('booking_tracking_message.interrupted_attempt_recovered', {
        count: recovered.rowCount,
        exhausted: recovered.rows.filter((row) => row.attempts >= 5).length,
      })
    }
    const claimed = await client.query<TrackingOutboxRow>(`
      with candidates as (
        select id
        from public.customer_tracking_message_outbox
        where status in ('pending', 'failed')
          and next_attempt_at <= now()
          and attempts < 5
        order by created_at
        for update skip locked
        limit $1
      )
      update public.customer_tracking_message_outbox outbox
      set status = 'sending',
          attempts = attempts + 1,
          updated_at = now()
      where outbox.id in (select id from candidates)
      returning outbox.id, outbox.booking_id, outbox.event_type, outbox.channel, outbox.attempts
    `, [batchSize])

    let sent = 0
    let failed = 0
    for (const row of claimed.rows) {
      try {
        await processRow(row)
        sent += 1
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Tracking message failed'
        await markFailed(row, reason)
        failed += 1
      }
    }
    return { scanned: claimed.rows.length, sent, failed }
  } finally {
    client.release()
  }
}
