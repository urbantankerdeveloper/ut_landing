import crypto from 'node:crypto'
import { config } from '../config.js'
import { databasePool } from '../database.js'
import { logger } from '../lib/logger.js'
import { sendEmail } from './providers.js'
import {
  buildAdminNotificationContent,
  type AdminNotificationEvent,
} from './adminNotificationContent.js'
import { sendAdminWhatsAppTemplate } from './adminWhatsAppCloud.js'

export {
  buildAdminNotificationContent,
} from './adminNotificationContent.js'

type OutboxRow = {
  id: string
  booking_id: string
  event_type: AdminNotificationEvent
  channel: 'email' | 'whatsapp'
  recipient: string
  payload: Record<string, unknown>
  attempts: number
}

type DeliveryResult = {
  queued: boolean
  permanent: boolean
  reason?: string
  providerMessageId?: string
  providerResponse?: Record<string, unknown>
}

function listFrom(value: string, fallback: string[]) {
  const items = value.split(',').map((item) => item.trim()).filter(Boolean)
  return items.length ? items : fallback
}

export function adminEmailRecipients() {
  const recipients = [...new Set(listFrom(config.ADMIN_NOTIFY_EMAILS, ['maneesh@urbantanker.com']))]
  if (recipients.some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new Error('ADMIN_NOTIFY_EMAILS must contain only valid email addresses')
  }
  return recipients
}

export function adminWhatsAppRecipients() {
  const recipients = [...new Set(listFrom(config.ADMIN_WHATSAPP_NUMBERS, ['+918220015521']))]
  if (recipients.some((phone) => !/^\+[1-9]\d{7,14}$/.test(phone))) {
    throw new Error('ADMIN_WHATSAPP_NUMBERS must contain only E.164 phone numbers')
  }
  return recipients
}

function retryDelay(attempt: number) {
  const minutes = [1, 2, 4, 8, 16]
  return minutes[Math.min(Math.max(attempt - 1, 0), minutes.length - 1)]! * 60_000
}

function errorMetadata(error: unknown) {
  if (!error || typeof error !== 'object') return { permanent: false, reason: 'Email provider request failed' }
  const providerError = error as { code?: unknown; responseCode?: unknown; message?: unknown }
  const responseCode = Number(providerError.responseCode)
  const code = typeof providerError.code === 'string' ? providerError.code : ''
  if (Number.isInteger(responseCode) && responseCode > 0) {
    const permanent = config.EMAIL_PROVIDER === 'smtp'
      ? responseCode >= 500
      : [400, 401, 403, 404, 422].includes(responseCode)
    return { permanent, reason: `${config.EMAIL_PROVIDER === 'smtp' ? 'SMTP' : 'Email provider'} returned status ${responseCode}` }
  }
  if (/invalid|unauthorized|forbidden|not configured/i.test(String(providerError.message ?? ''))) {
    return { permanent: true, reason: 'Email provider rejected the configuration or recipient' }
  }
  return {
    permanent: false,
    reason: code ? `Email provider request failed (${code})` : 'Email provider request failed',
  }
}

async function processOutboxRow(row: OutboxRow): Promise<DeliveryResult> {
  if (row.channel === 'email') {
    if (!config.ADMIN_NOTIFY_EMAIL_ENABLED) {
      return { queued: false, permanent: true, reason: 'Admin email notifications are disabled' }
    }
    const content = buildAdminNotificationContent(row.event_type, row.payload ?? {})
    const senderEmail = config.ADMIN_NOTIFY_FROM_EMAIL ?? config.MAIL_FROM
    const fromAddress = senderEmail
      ? `${config.ADMIN_NOTIFY_FROM_NAME} <${senderEmail}>`
      : undefined
    if (config.ADMIN_NOTIFY_DEV_MODE) {
      logger.info('admin_notification.fake_email', {
        eventType: row.event_type,
        bookingId: row.booking_id,
      })
      return {
        queued: true,
        permanent: false,
        providerMessageId: `fake-email-${crypto.randomUUID()}`,
        providerResponse: { fake: true },
      }
    }
    if (!fromAddress) {
      return { queued: false, permanent: true, reason: 'Admin notification sender email is not configured' }
    }
    try {
      const result = await sendEmail(row.recipient, content.subject, content.html, content.text, fromAddress)
      if (!result.queued) {
        return {
          queued: false,
          permanent: true,
          reason: result.reason ?? 'Email provider is not configured',
        }
      }
      return {
        queued: true,
        permanent: false,
        providerMessageId: result.providerMessageId,
        providerResponse: { accepted: true },
      }
    } catch (error) {
      const metadata = errorMetadata(error)
      return { queued: false, ...metadata }
    }
  }

  if (!config.ADMIN_NOTIFY_WHATSAPP_ENABLED) {
    return { queued: false, permanent: true, reason: 'Admin WhatsApp notifications are disabled' }
  }
  if (config.ADMIN_NOTIFY_DEV_MODE) {
    logger.info('admin_notification.fake_whatsapp', {
      eventType: row.event_type,
      bookingId: row.booking_id,
    })
    return {
      queued: true,
      permanent: false,
      providerMessageId: `fake-whatsapp-${crypto.randomUUID()}`,
      providerResponse: { fake: true },
    }
  }

  const content = buildAdminNotificationContent(row.event_type, row.payload ?? {})
  const result = await sendAdminWhatsAppTemplate(
    row.event_type,
    row.recipient,
    content.whatsappParameters,
    content.whatsappButtonParameter,
  )
  if (result.queued) {
    return {
      queued: true,
      permanent: false,
      providerMessageId: result.providerMessageId,
      providerResponse: result.providerResponse,
    }
  }
  return { queued: false, permanent: result.permanent, reason: result.reason }
}

export async function syncAdminNotificationConfiguration() {
  if (!databasePool) {
    if (config.NODE_ENV === 'production') {
      throw new Error('Admin notifications require SUPABASE_DB_URL in production')
    }
    return
  }

  const client = await databasePool.connect()
  try {
    await client.query('begin')
    const recipientState = await client.query<{ channel: string }>(
      `select distinct channel from public.admin_notification_recipients`,
    )
    if (!recipientState.rows.some((row) => row.channel === 'email')) {
      for (const recipient of adminEmailRecipients()) {
        await client.query(
          `insert into public.admin_notification_recipients (channel, recipient)
           values ('email', $1) on conflict do nothing`,
          [recipient],
        )
      }
    }
    if (!recipientState.rows.some((row) => row.channel === 'whatsapp')) {
      for (const recipient of adminWhatsAppRecipients()) {
        await client.query(
          `insert into public.admin_notification_recipients (channel, recipient)
           values ('whatsapp', $1) on conflict do nothing`,
          [recipient],
        )
      }
    }
    await client.query(
      `insert into public.admin_notification_settings (id, unassigned_alert_minutes, updated_at)
       values (1, $1, now())
       on conflict (id) do nothing`,
      [config.UNASSIGNED_ALERT_MINUTES],
    )
    await client.query('commit')
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
}
export async function runAdminUnassignedNotificationSweep(batchSize = 50) {
  if (!databasePool) return { checked: 0 }
  const result = await databasePool.query<{ queued: number }>(
    'select public.run_admin_unassigned_notification_sweep($1) as queued',
    [batchSize],
  )
  return { checked: Number(result.rows[0]?.queued ?? 0) }
}

export async function runAdminNotificationOutboxSweep(batchSize = 50) {
  if (!databasePool) return { scanned: 0, sent: 0, failed: 0 }
  const client = await databasePool.connect()
  try {
    const claimed = await client.query<OutboxRow>(`
      with candidates as (
        select id
        from public.admin_notification_outbox
        where status in ('pending', 'failed')
          and next_attempt_at <= now()
          and attempts < 5
        order by created_at
        for update skip locked
        limit $1
      )
      update public.admin_notification_outbox outbox
      set status = 'sending',
          attempts = attempts + 1,
          updated_at = now()
      where outbox.id in (select id from candidates)
      returning outbox.*
    `, [batchSize])

    let sent = 0
    let failed = 0
    for (const row of claimed.rows) {
      try {
        const result = await processOutboxRow(row)
        if (result.queued) {
          await client.query(`
            update public.admin_notification_outbox
            set status = 'sent',
                provider_message_id = $2,
                provider_status = 'accepted',
                provider_response = coalesce($3::jsonb, provider_response),
                last_error = null,
                sent_at = now(),
                failed_at = null,
                updated_at = now()
            where id = $1
          `, [
            row.id,
            result.providerMessageId ?? null,
            result.providerResponse ? JSON.stringify(result.providerResponse) : null,
          ])
          sent += 1
        } else if (result.permanent || row.attempts >= 5) {
          await client.query(`
            update public.admin_notification_outbox
            set status = $2,
                last_error = $3,
                failed_at = now(),
                updated_at = now()
            where id = $1
          `, [
            row.id,
            result.permanent ? 'permanent_failed' : 'failed',
            result.reason ?? 'Notification delivery failed',
          ])
          failed += 1
        } else {
          await client.query(`
            update public.admin_notification_outbox
            set status = 'pending',
                last_error = $2,
                next_attempt_at = now() + ($3::bigint * interval '1 millisecond'),
                updated_at = now()
            where id = $1
          `, [row.id, result.reason ?? 'Notification delivery failed', retryDelay(row.attempts)])
          failed += 1
        }
      } catch (error) {
        const reason = error instanceof Error ? error.name : 'Notification delivery failed'
        if (row.attempts >= 5) {
          await client.query(`
            update public.admin_notification_outbox
            set status = 'failed', last_error = $2, failed_at = now(), updated_at = now()
            where id = $1
          `, [row.id, `Notification processing failed (${reason})`])
        } else {
          await client.query(`
            update public.admin_notification_outbox
            set status = 'pending', last_error = $2,
                next_attempt_at = now() + ($3::bigint * interval '1 millisecond'),
                updated_at = now()
            where id = $1
          `, [
            row.id,
            `Notification processing failed (${reason})`,
            retryDelay(row.attempts),
          ])
        }
        failed += 1
      }
    }
    return { scanned: claimed.rows.length, sent, failed }
  } finally {
    client.release()
  }
}
