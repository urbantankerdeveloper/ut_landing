import { createHmac, timingSafeEqual } from 'node:crypto'
import { config } from '../config.js'
import type { AdminNotificationEvent } from './adminNotificationContent.js'

const templateNames: Record<AdminNotificationEvent, string> = {
  'booking.confirmed': config.WHATSAPP_TEMPLATE_BOOKING_CONFIRMED,
  'booking.partner_assigned': config.WHATSAPP_TEMPLATE_BOOKING_PARTNER_ASSIGNED,
  'booking.dispatched': config.WHATSAPP_TEMPLATE_BOOKING_DISPATCHED,
  'booking.cancelled': config.WHATSAPP_TEMPLATE_BOOKING_CANCELLED,
  'booking.reassigned': config.WHATSAPP_TEMPLATE_BOOKING_REASSIGNED,
  'booking.rescheduled': config.WHATSAPP_TEMPLATE_BOOKING_RESCHEDULED,
  'partner.rejected': config.WHATSAPP_TEMPLATE_PARTNER_REJECTED,
  'booking.unassigned': config.WHATSAPP_TEMPLATE_BOOKING_UNASSIGNED,
  'trip.breakdown': config.WHATSAPP_TEMPLATE_TRIP_BREAKDOWN,
  'trip.access_issue': config.WHATSAPP_TEMPLATE_TRIP_ACCESS_ISSUE,
  'booking.delivered': config.WHATSAPP_TEMPLATE_BOOKING_DELIVERED,
  'payment.failed': config.WHATSAPP_TEMPLATE_PAYMENT_FAILED,
  'refund.updated': config.WHATSAPP_TEMPLATE_REFUND_UPDATED,
}

type MetaErrorResponse = {
  error?: { code?: number; error_subcode?: number }
}

type MetaMessageResponse = {
  messages?: Array<{ id?: string }>
} & MetaErrorResponse

export function isTemporaryMetaErrorCode(code?: number) {
  return [4, 17, 130429, 131056, 80007].includes(code ?? -1)
}

function temporaryHttpError(status: number, code?: number) {
  return status === 408
    || status === 429
    || status >= 500
    || isTemporaryMetaErrorCode(code)
}

export async function sendAdminWhatsAppTemplate(
  event: AdminNotificationEvent,
  recipient: string,
  parameters: string[],
  bookingUuid: string,
) {
  if (!config.WHATSAPP_ACCESS_TOKEN || !config.WHATSAPP_PHONE_NUMBER_ID) {
    return {
      queued: false as const,
      permanent: true,
      reason: 'Meta WhatsApp Cloud API is not configured',
    }
  }

  let response: Response
  try {
    response = await fetch(
      `https://graph.facebook.com/${config.WHATSAPP_GRAPH_API_VERSION}/${encodeURIComponent(config.WHATSAPP_PHONE_NUMBER_ID)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.WHATSAPP_ACCESS_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: recipient.replace(/^\+/, ''),
          type: 'template',
          template: {
            name: templateNames[event],
            language: { code: 'en' },
            components: [
              {
                type: 'body',
                parameters: parameters.map((text) => ({ type: 'text', text })),
              },
              {
                type: 'button',
                sub_type: 'url',
                index: '0',
                parameters: [{ type: 'text', text: bookingUuid }],
              },
            ],
          },
        }),
        signal: AbortSignal.timeout(config.EXTERNAL_FETCH_TIMEOUT_MS ?? 8000),
      },
    )
  } catch (error) {
    return {
      queued: false as const,
      permanent: false,
      reason: error instanceof Error ? `Meta WhatsApp request failed (${error.name})` : 'Meta WhatsApp request failed',
    }
  }

  let result: MetaMessageResponse = {}
  try {
    result = await response.json() as MetaMessageResponse
  } catch {
    if (!response.ok) {
      return {
        queued: false as const,
        permanent: !temporaryHttpError(response.status, result.error?.code),
        reason: `Meta WhatsApp API returned HTTP ${response.status}`,
      }
    }
  }

  if (!response.ok) {
    const code = typeof result.error?.code === 'number' ? `, code ${result.error.code}` : ''
    return {
      queued: false as const,
      permanent: !temporaryHttpError(response.status, result.error?.code),
      reason: `Meta WhatsApp API returned HTTP ${response.status}${code}`,
    }
  }

  return {
    queued: true as const,
    providerMessageId: result.messages?.[0]?.id,
    providerResponse: { httpStatus: response.status },
  }
}

export function verifyMetaWebhookSignature(rawBody: Buffer, signature: string | undefined) {
  if (!config.WHATSAPP_APP_SECRET || !signature?.startsWith('sha256=')) return false
  const receivedHex = signature.slice('sha256='.length)
  if (!/^[a-f0-9]{64}$/i.test(receivedHex)) return false
  const expected = createHmac('sha256', config.WHATSAPP_APP_SECRET)
    .update(rawBody)
    .digest()
  const received = Buffer.from(receivedHex, 'hex')
  return expected.length === received.length && timingSafeEqual(expected, received)
}

