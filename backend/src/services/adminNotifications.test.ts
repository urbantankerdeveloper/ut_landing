import { describe, expect, it } from 'vitest'
import {
  buildAdminNotificationContent,
  adminEmailRecipients,
  adminWhatsAppRecipients,
} from './adminNotifications.js'

describe('admin booking notifications', () => {
  it('builds safe confirmed content with required booking fields and no OTP', () => {
    const content = buildAdminNotificationContent('booking.confirmed', {
      bookingId: '20000000-0000-4000-8000-000000000001',
      reference: 'UT-100',
      createdAt: '2026-12-26T06:30:00.000Z',
      scheduledFor: '2026-12-26T08:30:00.000Z',
      service: 'Water tanker',
      capacity: '5000',
      quantity: '2',
      area: 'Whitefield',
      amountPaise: 145000,
      paymentMethod: 'cod',
      status: 'pending_vendor',
      customerName: 'Ravi Kumar',
      customerPhoneMasked: '+91******89',
      vendorName: null,
      driverName: null,
      vehicleRegistration: null,
    })

    expect(content.subject).toBe('New booking UT-100 confirmed')
    expect(content.text).toContain('UT-100')
    expect(content.text).toContain('Water tanker')
    expect(content.text).toContain('₹1,450')
    expect(content.text).toContain('IST')
    expect(content.text).toContain('+91******89')
    expect(content.text).not.toContain('delivery OTP')
    expect(content.text).not.toContain('1234')
  })

  it('uses configured default admin recipients', () => {
    expect(adminEmailRecipients().every((email) => email.includes('@'))).toBe(true)
    expect(adminWhatsAppRecipients().every((phone) => phone.startsWith('+'))).toBe(true)
  })
})
