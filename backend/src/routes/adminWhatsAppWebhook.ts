import { Router } from 'express'
import { timingSafeEqual } from 'node:crypto'
import { config } from '../config.js'
import { databasePool } from '../database.js'
import {
  isTemporaryMetaErrorCode,
  verifyMetaWebhookSignature,
} from '../services/adminWhatsAppCloud.js'

type WhatsAppStatus = {
  id?: unknown
  status?: unknown
  errors?: Array<{ code?: unknown }>
}

type WhatsAppWebhookBody = {
  entry?: Array<{
    changes?: Array<{
      value?: { statuses?: WhatsAppStatus[] }
    }>
  }>
}

const router = Router()

function secureTokenMatch(received: string, expected: string | undefined) {
  if (!expected) return false
  const left = Buffer.from(received)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

router.get('/', (request, response) => {
  const mode = request.query['hub.mode']
  const token = request.query['hub.verify_token']
  const challenge = request.query['hub.challenge']
  if (
    mode !== 'subscribe'
    || typeof token !== 'string'
    || !secureTokenMatch(token, config.WHATSAPP_WEBHOOK_VERIFY_TOKEN)
    || typeof challenge !== 'string'
  ) {
    return response.sendStatus(403)
  }
  response.type('text/plain').send(challenge)
})

router.post('/', async (request, response) => {
  const rawBody = (request as typeof request & { rawBody?: Buffer }).rawBody
  const signature = request.header('x-hub-signature-256')
  if (!rawBody || !verifyMetaWebhookSignature(rawBody, signature)) {
    return response.sendStatus(401)
  }
  if (!databasePool) return response.status(503).json({ error: 'Webhook persistence is unavailable.' })

  const body = request.body as WhatsAppWebhookBody | null
  if (!body || !Array.isArray(body.entry)) {
    return response.status(400).json({ error: 'Invalid WhatsApp webhook payload.' })
  }
  const statuses = (body.entry ?? [])
    .flatMap((entry) => Array.isArray(entry?.changes) ? entry.changes : [])
    .flatMap((change) => Array.isArray(change?.value?.statuses) ? change.value.statuses : [])
    .filter((status) =>
      typeof status?.id === 'string'
      && ['sent', 'delivered', 'read', 'failed'].includes(String(status?.status)),
    )
  if (!statuses.length) return response.sendStatus(200)

  const client = await databasePool.connect()
  try {
    await client.query('begin')
    for (const status of statuses) {
      const messageId = status.id as string
      const statusName = status.status as string
      const errorCode = status.errors?.[0]?.code
      const temporaryFailure = statusName === 'failed'
        && typeof errorCode === 'number'
        && isTemporaryMetaErrorCode(errorCode)
      const lastError = statusName === 'failed'
        ? `WhatsApp delivery failed${typeof errorCode === 'number' ? ` (code ${errorCode})` : ''}`
        : null
      await client.query(`
        update public.admin_notification_outbox
        set provider_status = case
              when provider_status = 'read' then 'read'
              when provider_status = 'delivered' and $2 <> 'read' then 'delivered'
              when provider_status = 'failed' then 'failed'
              else $2
            end,
            status = case
              when $2 = 'failed' and coalesce(provider_status, '') not in ('delivered', 'read', 'failed')
                then case when $4 and attempts < 5 then 'pending' else 'permanent_failed' end
              else status
            end,
            last_error = case
              when $2 = 'failed' and coalesce(provider_status, '') not in ('delivered', 'read', 'failed') then $3
              else last_error
            end,
            failed_at = case
              when $2 = 'failed' and coalesce(provider_status, '') not in ('delivered', 'read', 'failed')
                then case when $4 and attempts < 5 then null else coalesce(failed_at, now()) end
              else failed_at
            end,
            next_attempt_at = case
              when $2 = 'failed'
                and $4
                and attempts < 5
                and coalesce(provider_status, '') not in ('delivered', 'read', 'failed')
                then now() + case attempts
                  when 1 then interval '1 minute'
                  when 2 then interval '2 minutes'
                  when 3 then interval '4 minutes'
                  when 4 then interval '8 minutes'
                  else interval '16 minutes'
                end
              else next_attempt_at
            end,
            delivered_at = case
              when $2 in ('delivered', 'read') and coalesce(provider_status, '') <> 'failed' then coalesce(delivered_at, now())
              else delivered_at
            end,
            updated_at = now()
        where channel = 'whatsapp' and provider_message_id = $1
      `, [messageId, statusName, lastError, temporaryFailure])
    }
    await client.query('commit')
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
  response.sendStatus(200)
})

export default router
