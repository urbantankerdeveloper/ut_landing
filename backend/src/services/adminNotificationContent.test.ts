import { describe, expect, it } from 'vitest'
import { adminNotificationEvents, buildAdminNotificationContent } from './adminNotificationContent.js'

const bookingId = '20000000-0000-4000-8000-000000000001'
const payload = {
  bookingId,
  reference: 'UT-100',
  createdAt: '2025-01-01T10:00:00.000Z',
  scheduledFor: '2025-01-02T10:00:00.000Z',
  dispatchedAt: '2025-01-01T10:10:00.000Z',
  deliveredAt: '2025-01-01T11:00:00.000Z',
  oldSchedule: '2025-01-02T10:00:00.000Z',
  newSchedule: '2025-01-03T10:00:00.000Z',
  reportedAt: '2025-01-01T10:10:00.000Z',
  amountPaise: 145000,
  refundAmountPaise: 50000,
  paymentMethod: 'cod',
  paymentFailureReason: 'Payment declined',
  refundStatus: 'Partially refunded',
  refundReference: 'RF-123',
  status: 'pending_vendor',
  service: 'Water tanker',
  capacity: '12000',
  quantity: '1',
  area: 'Adyar',
  customerName: 'Customer <script>alert(1)</script>',
  customerPhoneMasked: '+91******21',
  vendorName: 'Vendor',
  driverName: 'Driver',
  vehicleRegistration: 'TN01AB1234',
  cancelledBy: 'Customer',
  reason: 'Schedule changed',
  previousPartner: 'Old vendor',
  newDriver: 'New driver',
  newVehicle: 'TN01CD4567',
  changedBy: 'Customer',
  rejectedBy: 'Vendor',
  driver: 'Driver',
  vehicle: 'TN01AB1234',
  location: 'Adyar',
  site: 'Customer site',
  issue: 'Gate closed',
  expectedArrival: '2025-01-01T10:45:00.000Z',
  deliveryOtp: '654321',
  cardLast4: '4242',
  vpa: 'customer@upi',
}

describe('admin notification content', () => {
  it.each(adminNotificationEvents)('renders %s for both configured channel templates', (event) => {
    const content = buildAdminNotificationContent(event, payload)

    expect(content.subject).toContain('UT-100')
    expect(content.text).toContain('Booking ID: UT-100')
    expect(content.html).toContain('href=')
    expect(content.html).not.toContain('<script>')
    expect(content.whatsappParameters.length).toBeGreaterThan(1)
    expect(content.whatsappParameters.every((value) => value.length > 0 && !/[\r\n]/.test(value))).toBe(true)
    expect(content.whatsappButtonParameter).toBe(bookingId)
    expect(content.text).not.toContain(payload.deliveryOtp)
    expect(content.text).not.toContain(payload.cardLast4)
    expect(content.text).not.toContain(payload.vpa)
  })

  it('uses non-empty placeholders when optional event values are missing', () => {
    const content = buildAdminNotificationContent('booking.reassigned', {
      bookingId,
      reference: 'UT-101',
    })

    expect(content.whatsappParameters.every((value) => value.length > 0 && !/[\r\n]/.test(value))).toBe(true)
    expect(content.text).toContain('Previous partner: Not available')
  })

  it('redacts OTP, card, and UPI details from free-form event data', () => {
    const content = buildAdminNotificationContent('trip.access_issue', {
      ...payload,
      issue: 'Delivery OTP: 654321; card number: 4111 1111 1111 1111; UPI: payer@bank',
    })

    expect(content.text).not.toContain('654321')
    expect(content.text).not.toContain('4111 1111')
    expect(content.text).not.toContain('payer@bank')
  })
})
