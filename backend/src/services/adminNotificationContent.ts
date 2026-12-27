import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { config } from '../config.js'

export const adminNotificationEvents = [
  'booking.confirmed',
  'booking.partner_assigned',
  'booking.dispatched',
  'booking.cancelled',
  'booking.reassigned',
  'booking.rescheduled',
  'partner.rejected',
  'booking.unassigned',
  'trip.breakdown',
  'trip.access_issue',
  'booking.delivered',
  'payment.failed',
  'refund.updated',
] as const

export type AdminNotificationEvent = typeof adminNotificationEvents[number]

type RowDefinition = { label: string; key: string; format?: 'ist' | 'amount' | 'payment' }

type EventDefinition = {
  title: string
  message: string
  subject: (bookingId: string) => string
  rows: RowDefinition[]
}

const definitions: Record<AdminNotificationEvent, EventDefinition> = {
  'booking.confirmed': {
    title: 'New booking confirmed',
    message: 'Please assign a service partner.',
    subject: (id) => `New booking ${id} confirmed`,
    rows: [
      { label: 'Service', key: 'service' },
      { label: 'Area', key: 'area' },
      { label: 'Schedule', key: 'scheduledFor', format: 'ist' },
      { label: 'Customer', key: 'customerName' },
      { label: 'Amount', key: 'amountPaise', format: 'amount' },
      { label: 'Payment', key: 'paymentMethod', format: 'payment' },
    ],
  },
  'booking.partner_assigned': {
    title: 'Partner assigned',
    message: 'Please review the assignment.',
    subject: (id) => `Partner assigned: ${id}`,
    rows: [
      { label: 'Vendor', key: 'vendorName' },
      { label: 'Driver', key: 'driverName' },
      { label: 'Vehicle', key: 'vehicleRegistration' },
      { label: 'Schedule', key: 'scheduledFor', format: 'ist' },
    ],
  },
  'booking.dispatched': {
    title: 'Tanker dispatched',
    message: 'The tanker is on the way.',
    subject: (id) => `Tanker dispatched: ${id}`,
    rows: [
      { label: 'Driver', key: 'driverName' },
      { label: 'Vehicle', key: 'vehicleRegistration' },
      { label: 'Destination', key: 'area' },
      { label: 'Dispatched at', key: 'dispatchedAt', format: 'ist' },
      { label: 'Expected arrival', key: 'expectedArrival', format: 'ist' },
    ],
  },
  'booking.cancelled': {
    title: 'Booking cancelled',
    message: 'Please review the cancellation and refund status.',
    subject: (id) => `Booking cancelled: ${id}`,
    rows: [
      { label: 'Cancelled by', key: 'cancelledBy' },
      { label: 'Reason', key: 'reason' },
      { label: 'Schedule', key: 'scheduledFor', format: 'ist' },
      { label: 'Refund status', key: 'refundStatus' },
    ],
  },
  'booking.reassigned': {
    title: 'Booking reassigned',
    message: 'Please review the updated partner assignment.',
    subject: (id) => `Booking reassigned: ${id}`,
    rows: [
      { label: 'Previous partner', key: 'previousPartner' },
      { label: 'New driver', key: 'newDriver' },
      { label: 'New vehicle', key: 'newVehicle' },
      { label: 'Reason', key: 'reason' },
    ],
  },
  'booking.rescheduled': {
    title: 'Booking rescheduled',
    message: 'Please review the updated schedule.',
    subject: (id) => `Booking rescheduled: ${id}`,
    rows: [
      { label: 'Old schedule', key: 'oldSchedule', format: 'ist' },
      { label: 'New schedule', key: 'newSchedule', format: 'ist' },
      { label: 'Changed by', key: 'changedBy' },
    ],
  },
  'partner.rejected': {
    title: 'Partner rejected order',
    message: 'Please assign a new service partner.',
    subject: (id) => `Order rejected: ${id}`,
    rows: [
      { label: 'Rejected by', key: 'rejectedBy' },
      { label: 'Reason', key: 'reason' },
      { label: 'Schedule', key: 'scheduledFor', format: 'ist' },
    ],
  },
  'booking.unassigned': {
    title: 'Action needed: no partner',
    message: 'Please assign a service partner.',
    subject: (id) => `Action needed: no partner: ${id}`,
    rows: [
      { label: 'Service', key: 'service' },
      { label: 'Area', key: 'area' },
      { label: 'Schedule', key: 'scheduledFor', format: 'ist' },
    ],
  },
  'trip.breakdown': {
    title: 'URGENT: vehicle breakdown',
    message: 'Please arrange a replacement vehicle.',
    subject: (id) => `URGENT: vehicle breakdown: ${id}`,
    rows: [
      { label: 'Driver', key: 'driver' },
      { label: 'Vehicle', key: 'vehicle' },
      { label: 'Location', key: 'location' },
      { label: 'Reported at', key: 'reportedAt', format: 'ist' },
    ],
  },
  'trip.access_issue': {
    title: 'Site access issue',
    message: 'Please review the site access issue.',
    subject: (id) => `Site access issue: ${id}`,
    rows: [
      { label: 'Driver', key: 'driver' },
      { label: 'Site', key: 'site' },
      { label: 'Issue', key: 'issue' },
    ],
  },
  'booking.delivered': {
    title: 'Delivery completed',
    message: 'Please review the completed delivery.',
    subject: (id) => `Delivery completed: ${id}`,
    rows: [
      { label: 'Driver', key: 'driverName' },
      { label: 'Vehicle', key: 'vehicleRegistration' },
      { label: 'Delivered at', key: 'deliveredAt', format: 'ist' },
      { label: 'Amount', key: 'amountPaise', format: 'amount' },
    ],
  },
  'payment.failed': {
    title: 'Payment failed',
    message: 'Please review the payment failure.',
    subject: (id) => `Payment failed: ${id}`,
    rows: [
      { label: 'Customer', key: 'customerName' },
      { label: 'Amount', key: 'amountPaise', format: 'amount' },
      { label: 'Reason', key: 'paymentFailureReason' },
    ],
  },
  'refund.updated': {
    title: 'Refund update',
    message: 'Please review the refund update.',
    subject: (id) => `Refund update: ${id}`,
    rows: [
      { label: 'Amount', key: 'refundAmountPaise', format: 'amount' },
      { label: 'Refund status', key: 'refundStatus' },
      { label: 'Reference', key: 'refundReference' },
    ],
  },
}

const commonRows: RowDefinition[] = [
  { label: 'Date/time (IST)', key: 'eventAt', format: 'ist' },
  { label: 'Service', key: 'service' },
  { label: 'Capacity', key: 'capacity' },
  { label: 'Quantity', key: 'quantity' },
  { label: 'Area', key: 'area' },
  { label: 'Time slot', key: 'scheduledFor', format: 'ist' },
  { label: 'Amount', key: 'amountPaise', format: 'amount' },
  { label: 'Payment mode', key: 'paymentMethod', format: 'payment' },
  { label: 'Status', key: 'status' },
  { label: 'Customer', key: 'customerName' },
  { label: 'Mobile (masked)', key: 'customerPhoneMasked' },
  { label: 'Vendor', key: 'vendorName' },
  { label: 'Driver', key: 'driverName' },
  { label: 'Vehicle', key: 'vehicleRegistration' },
]

const emailTemplate = readFileSync(
  fileURLToPath(new URL('../../templates/admin_email_template.html', import.meta.url)),
  'utf8',
)

function value(payload: Record<string, unknown>, key: string): string {
  const item = payload[key]
  if (item === null || item === undefined || String(item).trim() === '') return 'Not available'
  const rawValue = String(item).trim()
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawValue)) {
    return rawValue
  }
  return rawValue
    .replace(/\b((?:(?:credit|debit)\s+)?card(?:\s+(?:number|details))?)\s*(?:is|=|:|#|-)?\s*((?:\d[ -]?){13,19})\b/gi, '$1: [redacted]')
    .replace(/\b((?:delivery\s*)?otp|one[- ]time(?: password)?|verification code|card(?: number| details)?|upi(?: id)?|vpa|cvv|cvc|pin)\b\s*(?:is|=|:|#|-)?\s*[^\s,;]+/gi, '$1: [redacted]')
    .replace(/\b(?:\d[ -]?){13,19}\b/g, '[redacted]')
    .replace(/[\r\n]+/g, ' ')
    .trim()
}

function formatIst(item: string): string {
  if (item === 'Not available') return item
  const date = new Date(item)
  if (Number.isNaN(date.getTime())) return 'Not available'
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(date)} IST`
}

function formatAmount(item: string): string {
  if (item === 'Not available') return item
  const paise = Number(item)
  if (!Number.isFinite(paise)) return 'Not available'
  return `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
}

function formatPayment(item: string): string {
  if (item === 'cod') return 'Cash on delivery'
  if (item === 'gateway') return 'Online payment'
  if (item === 'wallet') return 'Wallet'
  return item
}

function renderRowValue(definition: RowDefinition, payload: Record<string, unknown>) {
  const item = definition.key === 'eventAt' && value(payload, 'eventAt') === 'Not available'
    ? value(payload, 'createdAt')
    : value(payload, definition.key)
  if (definition.format === 'ist') return formatIst(item)
  if (definition.format === 'amount') return formatAmount(item)
  if (definition.format === 'payment') return formatPayment(item)
  return item
}

function escapeHtml(item: string) {
  return item.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!)
}

function adminBookingLink(bookingUuid: string) {
  const url = new URL('/workspace/admin', config.FRONTEND_ORIGIN)
  url.searchParams.set('bookingId', bookingUuid)
  url.searchParams.set('panel', 'booking')
  return url.toString()
}

function eventRows(event: AdminNotificationEvent, payload: Record<string, unknown>) {
  const details = definitions[event].rows.map((item) => ({
    label: item.label,
    value: renderRowValue(item, payload),
  }))
  const labels = new Set(details.map((item) => item.label))
  const common = commonRows
    .filter((item) => !labels.has(item.label))
    .map((item) => ({ label: item.label, value: renderRowValue(item, payload) }))
  return {
    rows: [
      { label: 'Booking ID', value: value(payload, 'reference') },
      ...details,
      ...common,
    ],
    common,
  }
}

export function buildAdminNotificationContent(
  event: AdminNotificationEvent,
  payload: Record<string, unknown>,
) {
  const bookingId = value(payload, 'reference')
  const bookingUuid = value(payload, 'bookingId')
  const definition = definitions[event]
  const { rows, common } = eventRows(event, payload)
  const link = adminBookingLink(bookingUuid)
  const text = [
    definition.subject(bookingId),
    '',
    definition.message,
    '',
    ...rows.map((item) => `${item.label}: ${item.value}`),
    '',
    `Admin booking link: ${link}`,
    'Sign in to the admin workspace to view the booking.',
  ].join('\n')
  const htmlRows = rows.map((item) =>
    `<tr><th scope="row" align="left" style="padding:9px 10px;border-bottom:1px solid #e2e8f0;color:#475569;font-size:13px;font-weight:500">${escapeHtml(item.label)}</th><td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;color:#0f172a;font-size:13px;font-weight:600">${escapeHtml(item.value)}</td></tr>`,
  ).join('')
  const html = emailTemplate
    .replaceAll('{{eventTitle}}', escapeHtml(definition.title))
    .replaceAll('{{bookingId}}', escapeHtml(bookingId))
    .replaceAll('{{eventMessage}}', escapeHtml(definition.message))
    .replace('{{rows}}', htmlRows)
    .replaceAll('{{adminLink}}', escapeHtml(link))

  const whatsappParameters = [
    bookingId,
    ...definition.rows.map((item) => renderRowValue(item, payload)),
    common
      .map((item) => `${item.label}: ${item.value}`)
      .join(' | ') || 'Not available',
  ].map((item) => item.replace(/[\r\n]+/g, ' ').trim() || 'Not available')

  return {
    subject: definition.subject(bookingId),
    eventTitle: definition.title,
    eventMessage: definition.message,
    text,
    html,
    whatsappParameters,
    whatsappButtonParameter: bookingUuid,
    adminBookingLink: link,
  }
}

