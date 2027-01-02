import nodemailer, { type Transporter } from 'nodemailer'
import { config } from '../config.js'
import { escapeHtml } from '../lib/html.js'

export function isEmailConfigured(fromAddress = config.MAIL_FROM) {
  return Boolean(fromAddress && (
    config.EMAIL_PROVIDER === 'resend'
      ? config.RESEND_API_KEY
      : config.SMTP_USER && config.SMTP_PASSWORD
  ))
}

let smtpTransporter: Transporter | null = null
function emailTransporter() {
  smtpTransporter ??= nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
    auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD },
    connectionTimeout: 8_000,
    socketTimeout: 8_000,
  })
  return smtpTransporter
}

export async function sendEmail(to: string | string[], subject: string, html: string, text?: string, fromOverride?: string) {
  const from = fromOverride ?? config.MAIL_FROM
  if (!isEmailConfigured(from)) {
    return { queued: false, reason: 'RESEND_API_KEY and MAIL_FROM, or SMTP_USER, SMTP_PASSWORD, and MAIL_FROM are not configured' }
  }
  if (config.EMAIL_PROVIDER === 'resend') {
    if (!config.RESEND_API_KEY) {
      return { queued: false, reason: 'RESEND_API_KEY is not configured' }
    }
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: Array.isArray(to) ? to : [to],
        subject,
        html,
        ...(text ? { text } : {}),
      }),
      signal: AbortSignal.timeout(config.EXTERNAL_FETCH_TIMEOUT_MS ?? 8000),
    })
    if (!response.ok) {
      throw Object.assign(new Error(`Resend email API failed: ${response.status}`), {
        code: 'RESEND_API_ERROR',
        responseCode: response.status,
      })
    }
    const providerResult = await response.json() as { id?: string }
    return { queued: true, providerMessageId: providerResult.id }
  }
  const info = await emailTransporter().sendMail({
    from,
    to,
    subject,
    html,
    ...(text ? { text } : {}),
  })
  return { queued: true, providerMessageId: info.messageId }
}

export async function sendSms(to: string, body: string) {
  const sid = config.TWILIO_ACCOUNT_SID
  const token = config.TWILIO_AUTH_TOKEN
  if (!sid || !token || !config.TWILIO_FROM_NUMBER) return { queued: false, reason: 'Twilio SMS is not configured' }
  const encoded = new URLSearchParams({ To: to, From: config.TWILIO_FROM_NUMBER, Body: body })
  const auth = Buffer.from(`${sid}:${token}`).toString('base64')
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: encoded,
    signal: AbortSignal.timeout(config.EXTERNAL_FETCH_TIMEOUT_MS ?? 8000),
  })
  if (!response.ok) throw new Error(`SMS provider failed: ${response.status}`)
  return { queued: true }
}

export async function sendWhatsApp(to: string, body: string) {
  return sendSms(`whatsapp:${to}`, body)
}

export async function notifyUser(to: { email?: string; phone?: string; whatsapp?: string }, subject: string, message: string) {
  return Promise.all([
    to.email ? sendEmail(to.email, subject, `<p>${escapeHtml(message)}</p>`) : Promise.resolve({ queued: false, reason: 'No email' }),
    to.phone ? sendSms(to.phone, message) : Promise.resolve({ queued: false, reason: 'No phone' }),
    to.whatsapp ? sendWhatsApp(to.whatsapp, message) : Promise.resolve({ queued: false, reason: 'No WhatsApp' }),
  ])
}
