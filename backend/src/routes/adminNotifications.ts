import express, { Router } from 'express'
import { z } from 'zod'
import { databasePool } from '../database.js'
import { config } from '../config.js'
import { supabase } from '../supabase.js'
import { requireAdminScope, requireAuth, requireRole } from '../middleware/auth.js'
import { databaseFailure } from '../lib/httpErrors.js'

const router = Router()
const legacyRouterAuth = (
  request: express.Request,
  response: express.Response,
  next: express.NextFunction,
) => config.featureFlags.AUTH_MOUNT_ONCE
  ? next()
  : requireAuth(request, response, next)

function maskRecipient(recipient: string) {
  if (recipient.includes('@')) {
    const [name, domain] = recipient.split('@')
    return `${name?.slice(0, 1) ?? ''}***@${domain ?? ''}`
  }
  const digits = recipient.replace(/\D/g, '')
  return digits.length >= 4 ? `+${digits.slice(0, 2)}******${digits.slice(-2)}` : '****'
}

router.use(legacyRouterAuth, requireRole('admin'), requireAdminScope('operations'))

router.get('/notification-outbox', async (request, response) => {
  const page = Number(request.query.page ?? 1)
  const pageSize = Number(request.query.pageSize ?? 25)
  const parsed = z.object({
    page: z.number().int().positive().max(100000),
    pageSize: z.number().int().positive().max(100),
    status: z.enum(['pending', 'sending', 'sent', 'failed', 'permanent_failed', 'cancelled']).optional(),
    channel: z.enum(['email', 'whatsapp']).optional(),
    eventType: z.string().trim().min(2).max(80).optional(),
  }).safeParse({
    page,
    pageSize,
    status: request.query.status,
    channel: request.query.channel,
    eventType: request.query.eventType,
  })
  if (!parsed.success) return response.status(400).json({ error: 'Invalid notification filters.' })
  let query = supabase.from('admin_notification_outbox')
    .select('id,booking_id,event_type,channel,status,attempts,next_attempt_at,provider_status,last_error,sent_at,delivered_at,failed_at,created_at,updated_at,recipient,bookings(reference)', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range((page - 1) * pageSize, page * pageSize - 1)
  if (parsed.data.status) query = query.eq('status', parsed.data.status)
  if (parsed.data.channel) query = query.eq('channel', parsed.data.channel)
  if (parsed.data.eventType) query = query.eq('event_type', parsed.data.eventType)
  const { data, error, count } = await query
  if (error) return databaseFailure(response, 'admin.notification_outbox_failed', error, 500)
  response.json({
    rows: (data ?? []).map(({ recipient, ...notification }) => ({
      ...notification,
      recipient_label: maskRecipient(recipient),
    })),
    page,
    pageSize,
    total: count ?? 0,
  })
})

router.post('/notification-outbox/:outboxId/resend', async (request, response) => {
  const outboxId = z.string().uuid().safeParse(request.params.outboxId)
  if (!outboxId.success) return response.status(400).json({ error: 'Invalid notification ID.' })
  if (!databasePool) {
    return response.status(503).json({ error: 'Notification resend is unavailable.' })
  }
  const client = await databasePool.connect()
  try {
    await client.query('begin')
    const result = await client.query<{
      id: string
      booking_id: string
      status: string
      attempts: number
    }>(`
      update public.admin_notification_outbox
      set status = 'pending',
          attempts = 0,
          next_attempt_at = now(),
          provider_message_id = null,
          provider_status = null,
          provider_response = null,
          last_error = null,
          failed_at = null,
          sent_at = null,
          delivered_at = null,
          updated_at = now()
      where id = $1
        and status in ('failed', 'permanent_failed')
      returning id,booking_id,status,attempts
    `, [outboxId.data])
    const notification = result.rows[0]
    if (!notification) {
      await client.query('rollback')
      return response.status(409).json({ error: 'Only failed notifications can be resent.' })
    }
    await client.query(`
      insert into public.audit_logs(actor_id,action,entity_type,entity_id,metadata)
      values ($1,'notification.resent','admin_notification_outbox',$2,
        jsonb_build_object('status','pending','bookingId',$3))
    `, [request.authUser!.id, notification.id, notification.booking_id])
    await client.query('commit')
    response.status(202).json({
      notification: {
        id: notification.id,
        status: notification.status,
        attempts: notification.attempts,
      },
      resendQueued: true,
    })
  } catch (error) {
    await client.query('rollback')
    return databaseFailure(response, 'admin.notification_resend_failed', error, 500)
  } finally {
    client.release()
  }
})

router.get('/orders/:id/notifications', async (request, response) => {
  if (!z.string().uuid().safeParse(request.params.id).success) {
    return response.status(400).json({ error: 'Invalid booking ID.' })
  }
  const { data, error } = await supabase
    .from('admin_notification_outbox')
    .select('id,booking_id,event_type,channel,status,attempts,next_attempt_at,provider_message_id,provider_status,last_error,sent_at,delivered_at,failed_at,created_at,updated_at,recipient')
    .eq('booking_id', request.params.id)
    .order('created_at', { ascending: true })
  if (error) {
    return response.status(500).json({ error: 'Notification status could not be loaded.' })
  }
  response.json({
    rows: (data ?? []).map(({ recipient, ...notification }) => ({
      ...notification,
      recipient_label: maskRecipient(recipient),
    })),
  })
})

router.post('/orders/:id/notifications/:outboxId/resend', async (request, response) => {
  const params = z.object({
    id: z.string().uuid(),
    outboxId: z.string().uuid(),
  }).safeParse(request.params)
  if (!params.success) {
    return response.status(400).json({ error: 'Invalid notification request.' })
  }
  if (!databasePool) {
    return response.status(503).json({ error: 'Notification resend is unavailable.' })
  }
  const client = await databasePool.connect()
  try {
    const result = await client.query<{
      id: string
      status: string
      attempts: number
    }>(`
      update public.admin_notification_outbox
      set status = 'pending',
          attempts = 0,
          next_attempt_at = now(),
          provider_message_id = null,
          provider_status = null,
          provider_response = null,
          last_error = null,
          failed_at = null,
          sent_at = null,
          delivered_at = null,
          updated_at = now()
      where id = $1
        and booking_id = $2
        and status in ('failed', 'permanent_failed')
      returning id,status,attempts
    `, [params.data.outboxId, params.data.id])
    if (!result.rows[0]) {
      return response.status(409).json({
        error: 'Only failed notifications can be resent.',
      })
    }
    response.status(202).json({ notification: result.rows[0], resendQueued: true })
  } finally {
    client.release()
  }
})

export default router
