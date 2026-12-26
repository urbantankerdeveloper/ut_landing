import crypto from 'node:crypto'
import { config } from '../config.js'
import { databasePool } from '../database.js'
import { logger } from '../lib/logger.js'
import { sendEmail } from './providers.js'
import { sendTemplateWhatsApp } from './whatsapp.js'

type AdminNotificationEvent =
  | 'booking.confirmed'
  | 'booking.partner_assigned'
  | 'booking.dispatched'

type OutboxRow = {
  id: string
  booking_id: string
  event_type: AdminNotificationEvent
  channel: 'email' | 'whatsapp'
  payload: Record<string, unknown>
  attempts: number
  recipient_results: Record<string, unknown>
}

function listFrom(value: string, fallback: string[]) {
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return items.length ? items : fallback
}

export function adminEmailRecipients() {
  return listFrom(config.ADMIN_NOTIFY_EMAILS, ['maneesh@urbantanker.com'])
    .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
}

export function adminWhatsAppRecipients() {
  return listFrom(config.ADMIN_WHATSAPP_NUMBERS, ['+918220015521'])
    .filter((phone) => /^\+[1-9]\d{7,14}$/.test(phone))
}

function escapeHtml(value: unknown) {
  return String(value ?? '')
    .replace(/[&<>"']/g, (character) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[character]!)
}

function payloadValue(payload: Record<string, unknown>, key: string, fallback = '') {
  const value = payload[key]
  return value === null || value === undefined ? fallback : String(value)
}

function formatIst(value: unknown) {
  if (typeof value !== 'string' || !value) return 'Not provided'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Not provided'
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(date) + ' IST'
}

function formatAmount(payload: Record<string, unknown>) {
  const paise = Number(payload.amountPaise ?? 0)
  if (!Number.isFinite(paise)) return '₹0'
  return `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
}

function formatPayment(payload: Record<string, unknown>) {
  const method = payloadValue(payload, 'paymentMethod')
  if (method === 'cod') return 'Cash on delivery'
  if (method === 'gateway') return 'Online payment'
  if (method === 'wallet') return 'Wallet'
  return method || 'Not provided'
}

function eventLabel(event: AdminNotificationEvent) {
  if (event === 'booking.confirmed') return 'Booking confirmed'
  if (event === 'booking.partner_assigned') return 'Partner assigned'
  return 'Tanker dispatched'
}

function adminBookingLink(bookingId: string) {
  return `${config.FRONTEND_ORIGIN}/workspace/admin?bookingId=${encodeURIComponent(bookingId)}&panel=booking`
}

export function buildAdminNotificationContent(
  event: AdminNotificationEvent,
  payload: Record<string, unknown>,
) {
  const bookingId = payloadValue(payload, 'reference', payloadValue(payload, 'bookingId'))
  const dateTime = formatIst(payload.createdAt ?? payload.scheduledFor)
  const service = payloadValue(payload, 'service', 'Not provided')
  const capacity = payloadValue(payload, 'capacity')
  const quantity = payloadValue(payload, 'quantity')
  const area = payloadValue(payload, 'area')
  const timeSlot = formatIst(payload.scheduledFor)
  const amount = formatAmount(payload)
  const payment = formatPayment(payload)
  const status = payloadValue(payload, 'status', 'Not provided')
  const customer = payloadValue(payload, 'customerName', 'Customer')
  const phone = payloadValue(payload, 'customerPhoneMasked')
  const vendor = payloadValue(payload, 'vendorName')
  const driver = payloadValue(payload, 'driverName')
  const vehicle = payloadValue(payload, 'vehicleRegistration')
  const link = adminBookingLink(payloadValue(payload, 'bookingId'))
  const label = eventLabel(event)

  const lines = [
    `${label}: ${bookingId}`,
    `Booking ID: ${bookingId}`,
    `Event: ${label}`,
    `Date/time (IST): ${dateTime}`,
    `Service: ${service}`,
    `Capacity: ${capacity || 'Not provided'}`,
    `Quantity: ${quantity || 'Not provided'}`,
    `Area: ${area || 'Not provided'}`,
    `Time slot: ${timeSlot}`,
    `Amount: ${amount}`,
    `Payment mode: ${payment}`,
    `Status: ${status}`,
    `Customer: ${customer}`,
    `Mobile: ${phone || 'Not provided'}`,
  ]
  if (event !== 'booking.confirmed') {
    lines.push(`Vendor: ${vendor || 'Not provided'}`)
    lines.push(`Driver: ${driver || 'Not provided'}`)
    lines.push(`Vehicle: ${vehicle || 'Not provided'}`)
  }
  if (event === 'booking.dispatched') {
    lines.push(`Dispatched at (IST): ${formatIst(new Date().toISOString())}`)
  }
  lines.push(`Admin booking link: ${link}`)

  const subject = `Urban Tanker — ${label} — ${bookingId}`
  const text = lines.join('\n')
  const htmlRows = lines.map((line) => {
    const [name, ...rest] = line.split(':')
    const value = rest.join(':').trim()
    return `<tr><td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;color:#64748b;font-size:13px">${escapeHtml(name)}</td><td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;color:#0f172a;font-size:13px;font-weight:600">${escapeHtml(value || line)}</td></tr>`
  }).join('')
  const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#0f172a"><h1 style="font-size:22px">${escapeHtml(subject)}</h1><table style="width:100%;border-collapse:collapse">${htmlRows}</table><p style="margin-top:20px;font-size:13px;color:#64748b">This is an automated administrative notification.</p></div>`

  return {
    subject,
    text,
    html,
    whatsappParameters: [
      bookingId,
      dateTime,
      service,
      capacity || 'Not provided',
      quantity || 'Not provided',
      area || 'Not provided',
      timeSlot,
      amount,
      payment,
      status,
      customer,
      ...(event === 'booking.confirmed'
        ? [phone || 'Not provided', link]
        : [
            vendor || 'Not provided',
            driver || 'Not provided',
            vehicle || 'Not provided',
            ...(event === 'booking.dispatched' ? [formatIst(new Date().toISOString()), link] : [link]),
          ]),
    ],
  }
}

async function sendCombirdsWhatsApp(
  event: AdminNotificationEvent,
  payload: Record<string, unknown>,
) {
  const content = buildAdminNotificationContent(event, payload)
  const templateKey = event === 'booking.confirmed'
    ? 'admin_booking_confirmed'
    : event === 'booking.partner_assigned'
      ? 'admin_partner_assigned'
      : 'admin_dispatched'
  const vars: Record<string, string> = {
    reference: payloadValue(payload, 'reference', payloadValue(payload, 'bookingId')),
    detail: content.text,
    status: payloadValue(payload, 'status', 'Not provided'),
    trackingUrl: adminBookingLink(payloadValue(payload, 'bookingId')),
  }
  const recipients = adminWhatsAppRecipients()
  if (!recipients.length) {
    return { queued: false as const, permanent: true, reason: 'No valid ADMIN_WHATSAPP_NUMBERS configured' }
  }
  const providerIds: string[] = []
  let temporaryError: string | null = null
  for (const recipient of recipients) {
    const result = await sendTemplateWhatsApp(templateKey, recipient, vars)
    if (!result.queued) {
      temporaryError ??= result.reason
      continue
    }
    if (result.requestId) providerIds.push(result.requestId)
  }
  if (temporaryError) {
    return {
      queued: false as const,
      permanent: false,
      reason: temporaryError,
      providerMessageIds: providerIds,
    }
  }
  return {
    queued: true as const,
    providerMessageId: providerIds[0],
    providerResponse: { providerMessageIds: providerIds },
  }
}

function retryDelay(attempt: number) {
  const minutes = [1, 5, 15, 60, 240]
  return minutes[Math.min(Math.max(attempt - 1, 0), minutes.length - 1)]! * 60_000
}

function permanentEmailError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /\b(400|401|403|404|422)\b|invalid|unauthorized|forbidden|not configured/i.test(message)
}

async function processOutboxRow(row: OutboxRow) {
  const payload = row.payload ?? {}
  if (row.channel === 'email') {
    if (!config.ADMIN_NOTIFY_EMAIL_ENABLED) {
      return {
        permanent: true,
        reason: 'Admin email notifications are disabled',
      }
    }
    const recipients = adminEmailRecipients()
    if (!recipients.length) {
      return { permanent: true, reason: 'No valid ADMIN_NOTIFY_EMAILS configured' }
    }
    const content = buildAdminNotificationContent(row.event_type, payload)
    const fromAddress = config.ADMIN_NOTIFY_FROM_EMAIL ?? config.MAIL_FROM
    if (config.ADMIN_NOTIFY_DEV_MODE) {
      logger.info('admin_notification.fake_email', {
        eventType: row.event_type,
        bookingId: row.booking_id,
        recipientCount: recipients.length,
      })
      return {
        permanent: false,
        queued: true,
        providerMessageId: `fake-email-${crypto.randomUUID()}`,
        providerResponse: { fake: true, recipientCount: recipients.length },
      }
    }
    if (!fromAddress) {
      return { permanent: true, reason: 'Admin notification sender email is not configured' }
    }
    try {
      const result = await sendEmail(recipients, content.subject, content.html, content.text)
      if (!result.queued) {
        return { permanent: true, reason: result.reason }
      }
      return {
        permanent: false,
        queued: true,
        providerMessageId: result.providerMessageId,
        providerResponse: { recipientCount: recipients.length },
      }
    } catch (error) {
      return {
        permanent: permanentEmailError(error),
        queued: false,
        reason: error instanceof Error ? error.message : 'Email provider request failed',
      }
    }
  }

  if (!config.ADMIN_NOTIFY_WHATSAPP_ENABLED) {
    return {
      permanent: true,
      reason: 'Admin WhatsApp notifications are disabled',
    }
  }
  if (config.ADMIN_NOTIFY_DEV_MODE) {
    logger.info('admin_notification.fake_whatsapp', {
      eventType: row.event_type,
      bookingId: row.booking_id,
      recipientCount: adminWhatsAppRecipients().length,
    })
    return {
      permanent: false,
      queued: true,
      providerMessageId: `fake-whatsapp-${crypto.randomUUID()}`,
      providerResponse: { fake: true },
    }
  }
  if (config.COMBIRDS_WABA_API_KEY) {
    return sendCombirdsWhatsApp(row.event_type, payload)
  }
  return {
    permanent: true,
    reason: 'WhatsApp provider is not configured',
  }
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
                provider_status = 'sent',
                provider_response = coalesce($3::jsonb, provider_response),
                last_error = null,
                sent_at = now(),
                failed_at = null,
                updated_at = now()
            where id = $1
          `, [row.id, result.providerMessageId ?? null, result.providerResponse ? JSON.stringify(result.providerResponse) : null])
          sent += 1
        } else if (result.permanent) {
          await client.query(`
            update public.admin_notification_outbox
            set status = 'permanent_failed',
                last_error = $2,
                failed_at = now(),
                provider_message_id = coalesce($3, provider_message_id),
                provider_response = coalesce($4::jsonb, provider_response),
                updated_at = now()
            where id = $1
          `, [
            row.id,
            result.reason,
            'providerMessageIds' in result ? result.providerMessageIds?.[0] : null,
            'providerResponse' in result && result.providerResponse ? JSON.stringify(result.providerResponse) : null,
          ])
          failed += 1
        } else {
          if (row.attempts >= 5) {
            await client.query(`
              update public.admin_notification_outbox
              set status = 'failed',
                  last_error = $2,
                  failed_at = now(),
                  provider_message_id = coalesce($3, provider_message_id),
                  updated_at = now()
              where id = $1
            `, [
              row.id,
              result.reason,
              'providerMessageIds' in result ? result.providerMessageIds?.[0] : null,
            ])
          } else {
            await client.query(`
              update public.admin_notification_outbox
              set status = 'pending',
                  last_error = $2,
                  next_attempt_at = now() + ($3::bigint * interval '1 millisecond'),
                  provider_message_id = coalesce($4, provider_message_id),
                  updated_at = now()
              where id = $1
            `, [
              row.id,
              result.reason,
              retryDelay(row.attempts + 1),
              'providerMessageIds' in result ? result.providerMessageIds?.[0] : null,
            ])
          }
          failed += 1
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Notification delivery failed'
        if (row.attempts >= 5) {
          await client.query(`
            update public.admin_notification_outbox
            set status = 'failed', last_error = $2, failed_at = now(), updated_at = now()
            where id = $1
          `, [row.id, message])
        } else {
          await client.query(`
            update public.admin_notification_outbox
            set status = 'pending', last_error = $2,
                next_attempt_at = now() + ($3::bigint * interval '1 millisecond'),
                updated_at = now()
            where id = $1
          `, [row.id, message, retryDelay(row.attempts + 1)])
        }
        failed += 1
      }
    }
    return { scanned: claimed.rows.length, sent, failed }
  } finally {
    client.release()
  }
}
