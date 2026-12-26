import crypto from 'node:crypto'
import express, { Router } from 'express'
import { z } from 'zod'
import { databasePool } from '../database.js'
import { config } from '../config.js'
import { supabase } from '../supabase.js'
import { requireAuth, requireRole } from '../middleware/auth.js'

const router = Router()
const legacyRouterAuth = (
  request: express.Request,
  response: express.Response,
  next: express.NextFunction,
) => config.featureFlags.AUTH_MOUNT_ONCE
  ? next()
  : requireAuth(request, response, next)

router.use(legacyRouterAuth, requireRole('admin'))

router.get('/orders/:id/notifications', async (request, response) => {
  if (!z.string().uuid().safeParse(request.params.id).success) {
    return response.status(400).json({ error: 'Invalid booking ID.' })
  }
  const { data, error } = await supabase
    .from('admin_notification_outbox')
    .select('id,booking_id,event_type,channel,status,attempts,next_attempt_at,provider_message_id,provider_status,last_error,sent_at,delivered_at,failed_at,created_at,updated_at')
    .eq('booking_id', request.params.id)
    .order('created_at', { ascending: true })
  if (error) {
    return response.status(500).json({ error: 'Notification status could not be loaded.' })
  }
  response.json({ rows: data ?? [] })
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
