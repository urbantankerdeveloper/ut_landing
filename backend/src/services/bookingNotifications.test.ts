import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  notifyCustomer: vi.fn(),
  sendTemplateEmail: vi.fn(),
  sendTemplateWhatsApp: vi.fn(),
  getUserById: vi.fn(),
  groupLeadId: 'booking-1' as string | null,
  claimedBookings: new Set<string>(),
  rows: {} as Record<string, { data: unknown; error: null }>,
}))

vi.mock('../config.js', () => ({
  config: { FRONTEND_ORIGIN: 'https://urban-tanker.example' },
}))
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../supabase.js', () => ({
  supabase: {
    from: (table: string) => {
      let selectedFields = ''
      let isUpdate = false
      let updateId = ''
      let updateField = ''
      const builder = {
        select: (fields: string) => {
          selectedFields = fields
          return builder
        },
        eq: (field: string, value: string) => {
          if (isUpdate && field === 'id') updateId = value
          return builder
        },
        order: () => builder,
        limit: () => builder,
        is: () => builder,
        update: (payload: Record<string, unknown>) => {
          isUpdate = true
          updateField = Object.keys(payload)[0] ?? ''
          return builder
        },
        maybeSingle: async () => {
          if (isUpdate) {
            const claimKey = `${updateField}:${updateId}`
            if (mocks.claimedBookings.has(claimKey)) return { data: null, error: null }
            mocks.claimedBookings.add(claimKey)
            return { data: { id: updateId }, error: null }
          }
          if (table === 'bookings' && selectedFields === 'id') {
            return mocks.groupLeadId ? { data: { id: mocks.groupLeadId }, error: null } : { data: null, error: null }
          }
          return mocks.rows[table]
        },
      }
      return builder
    },
    auth: { admin: { getUserById: mocks.getUserById } },
  },
}))
vi.mock('./customerNotifications.js', () => ({
  notifyCustomer: mocks.notifyCustomer,
}))
vi.mock('./emailTemplates.js', () => ({
  bookingStatusEmailTemplates: {
    pending_vendor: 'booking_pending_vendor',
    vendor_assigned: 'booking_vendor_assigned',
    accepted: 'booking_accepted',
    en_route: 'booking_en_route',
    arrived: 'booking_arrived',
    cancelled: 'booking_cancelled',
    payment_online: 'booking_payment_online',
    payment_cod: 'booking_payment_cod',
    rescheduled: 'booking_rescheduled',
    delivered: 'booking_delivered',
  },
  sendTemplateEmail: mocks.sendTemplateEmail,
}))
vi.mock('./whatsapp.js', () => ({
  sendTemplateWhatsApp: mocks.sendTemplateWhatsApp,
}))
import {
  notifyCustomerOfAssignment,
  notifyCustomerOfBookingCreated,
  notifyCustomerOfBookingPushStatus,
  notifyCustomerOfBooking,
  notifyCustomerOfBookingStatus,
  notifyCustomerOfBookingWhatsApp,
} from './bookingNotifications.js'

describe('notifyCustomerOfAssignment', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.claimedBookings.clear()
    mocks.groupLeadId = 'booking-1'
    mocks.rows.profiles = { data: { phone_e164: '+919876543210' }, error: null }
    mocks.rows.bookings = {
      data: {
        id: 'booking-1',
        reference: 'UT-100',
        customer_id: 'customer-1',
        customer_email: null,
        customer_phone_e164: '+919123456789',
      },
      error: null,
    }
    mocks.rows.vehicles = {
      data: { registration_number: 'TN-01-AB-1234' },
      error: null,
    }
    mocks.rows.drivers = { data: { name: 'Ravi' }, error: null }
    mocks.getUserById.mockResolvedValue({
      data: { user: { email: 'customer@example.com' } },
      error: null,
    })
    mocks.sendTemplateEmail.mockResolvedValue({ queued: true })
    mocks.sendTemplateWhatsApp.mockResolvedValue({ queued: true })
  })

  it('sends assignment details to the customer notification feed and leaves email and WhatsApp to the outbox', async () => {
    await notifyCustomerOfAssignment({
      id: 'booking-1',
      reference: 'UT-100',
      customer_id: 'customer-1',
      vehicle_id: 'vehicle-1',
      driver_id: 'driver-1',
    })

    expect(mocks.notifyCustomer).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'customer-1',
      eventType: 'booking_assignment_shared',
      bookingId: 'booking-1',
    }))
    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
  })

  it('does not send assignment messages to a client-supplied booking contact', async () => {
    await notifyCustomerOfAssignment({
      id: 'booking-1',
      reference: 'UT-100',
      customer_id: 'customer-1',
    })

    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
  })

  it('sends a sign-in-only confirmation link to the registered account contact', async () => {
    await notifyCustomerOfBooking('booking-1', 'UT-100')
    await notifyCustomerOfBooking('booking-1', 'UT-100')

    expect(mocks.sendTemplateWhatsApp).toHaveBeenCalledTimes(1)
    expect(mocks.sendTemplateWhatsApp).toHaveBeenCalledWith(
      'guest_booking_confirmation',
      '+919876543210',
      {
        reference: 'UT-100',
        trackingUrl: 'https://urban-tanker.example/tracking',
      },
    )
    expect(mocks.sendTemplateEmail).toHaveBeenCalledWith(
      'guest_booking_confirmation',
      'customer@example.com',
      {
        reference: 'UT-100',
        trackingUrl: 'https://urban-tanker.example/tracking',
      },
    )
  })

  it('creates one booking-created customer notification for an account booking', async () => {
    await notifyCustomerOfBookingCreated('booking-1')

    expect(mocks.notifyCustomer).toHaveBeenCalledWith({
      customerId: 'customer-1',
      eventType: 'booking_created',
      title: 'Booking confirmed',
      detail: 'Booking UT-100 is confirmed. We are finding a vendor.',
      bookingId: 'booking-1',
      payload: { reference: 'UT-100', status: 'pending_vendor' },
    })
  })

  it('claims and sends one group confirmation using the group reference', async () => {
    mocks.rows.bookings = {
      data: {
        id: 'booking-2',
        reference: 'UT-GROUP-02',
        customer_id: 'customer-1',
        order_group_id: 'group-1',
        order_group_reference: 'UT-GROUP',
      },
      error: null,
    }

    await notifyCustomerOfBooking('booking-2', 'UT-GROUP-02')

    expect(mocks.sendTemplateWhatsApp).toHaveBeenCalledWith(
      'guest_booking_confirmation',
      '+919876543210',
      {
        reference: 'UT-GROUP',
        trackingUrl: 'https://urban-tanker.example/tracking',
      },
    )
  })

  it('uses the registered profile phone when the booking has no contact phone', async () => {
    mocks.rows.bookings = {
      data: { id: 'booking-1', customer_id: 'customer-1', customer_phone_e164: null },
      error: null,
    }

    await notifyCustomerOfBooking('booking-1', 'UT-100')

    expect(mocks.sendTemplateWhatsApp).toHaveBeenCalledWith(
      'guest_booking_confirmation',
      '+919876543210',
      expect.objectContaining({ reference: 'UT-100' }),
    )
  })

  it.each([
    ['pending_vendor', 'booking_pending_vendor'],
    ['vendor_assigned', 'booking_vendor_assigned'],
    ['accepted', 'booking_accepted'],
    ['en_route', 'booking_en_route'],
    ['arrived', 'booking_arrived'],
    ['cancelled', 'booking_cancelled'],
    ['payment_online', 'booking_payment_online'],
    ['payment_cod', 'booking_payment_cod'],
    ['rescheduled', 'booking_rescheduled'],
    ['delivered', 'booking_delivered'],
  ] as const)('uses the %s email for that booking status', async (event, template) => {
    await notifyCustomerOfBookingStatus('booking-1', event)

    expect(mocks.notifyCustomer).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: 'customer-1',
        eventType: `booking_${event}`,
        bookingId: 'booking-1',
      }),
    )
    if (['vendor_assigned', 'accepted', 'en_route', 'arrived', 'cancelled', 'delivered'].includes(event)) {
      expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
      expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
    } else {
      expect(mocks.sendTemplateEmail).toHaveBeenCalledWith(
        template,
        'customer@example.com',
        expect.objectContaining({ reference: 'UT-100', trackingUrl: 'https://urban-tanker.example/tracking' }),
      )
    }
  })

  it('sends the trip-start push while email and WhatsApp updates are handled by the outbox', async () => {
    await notifyCustomerOfBookingStatus('booking-1', 'en_route')

    expect(mocks.notifyCustomer).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'booking_en_route',
        bookingId: 'booking-1',
      }),
    )
    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
  })

  it('does not send a legacy trip-start message with a public tracking link', async () => {
    await notifyCustomerOfBookingStatus('booking-1', 'en_route')

    expect(mocks.notifyCustomer).toHaveBeenCalledWith({
      customerId: 'customer-1',
      eventType: 'booking_en_route',
      title: 'Tanker on the way',
      detail: 'Your tanker is on the way to the delivery location.',
      bookingId: 'booking-1',
      payload: { reference: 'UT-100', status: 'en_route' },
    })
    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
  })

  it('pushes delivery status without duplicating delivery email or WhatsApp messages', async () => {
    await notifyCustomerOfBookingPushStatus('booking-1', 'delivered')

    expect(mocks.notifyCustomer).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'booking_delivered',
        title: 'Delivery complete',
        bookingId: 'booking-1',
      }),
    )
    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
  })

  it('uses the group lead reference for a grouped booking status push', async () => {
    mocks.groupLeadId = 'booking-1'
    mocks.rows.bookings = {
      data: {
        id: 'booking-2',
        reference: 'UT-GROUP-02',
        customer_id: 'customer-1',
        customer_phone_e164: '+919123456789',
        order_group_id: 'group-1',
        order_group_reference: 'UT-GROUP',
      },
      error: null,
    }

    await notifyCustomerOfBookingStatus('booking-2', 'en_route')

    expect(mocks.notifyCustomer).toHaveBeenCalledWith(expect.objectContaining({
      payload: { reference: 'UT-GROUP', status: 'en_route' },
    }))
    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
  })

  it('does not send external assignment messages outside the outbox for grouped bookings', async () => {
    mocks.rows.bookings = {
      data: {
        id: 'booking-2',
        reference: 'UT-GROUP-02',
        customer_id: 'customer-1',
        customer_phone_e164: '+919123456789',
        order_group_id: 'group-1',
        order_group_reference: 'UT-GROUP',
      },
      error: null,
    }

    await notifyCustomerOfAssignment({
      id: 'booking-2',
      reference: 'UT-GROUP-02',
      customer_id: 'customer-1',
    })

    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
  })

  it('leaves delivery email and WhatsApp updates to the deduplicated outbox', async () => {
    await notifyCustomerOfBookingWhatsApp('booking-1', 'delivery_confirmation', {})

    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
  })

  it('does not email a guest account placeholder address', async () => {
    mocks.getUserById.mockResolvedValue({
      data: { user: { email: 'guest_123@guest.urbantanker.local', app_metadata: { booking_email: 'previous@example.com' } } },
      error: null,
    })
    mocks.rows.bookings = {
      data: { id: 'booking-1', customer_id: 'customer-1', customer_email: null, customer_phone_e164: '+919123456789' },
      error: null,
    }

    await notifyCustomerOfBookingStatus('booking-1', 'payment_online')

    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
    expect(mocks.sendTemplateWhatsApp).toHaveBeenCalledTimes(1)
  })

  it('never uses a booking-supplied email when the account address is a guest placeholder', async () => {
    mocks.rows.bookings = {
      data: {
        id: 'booking-1',
        reference: 'UT-100',
        customer_id: 'customer-1',
        customer_email: 'guest@example.com',
        customer_phone_e164: '+919123456789',
      },
      error: null,
    }
    mocks.getUserById.mockResolvedValue({
      data: {
        user: {
          email: 'guest_123@guest.urbantanker.local',
          app_metadata: { role: 'customer', booking_email: 'previous@example.com' },
        },
      },
      error: null,
    })

    await notifyCustomerOfBookingStatus('booking-1', 'payment_online')

    expect(mocks.sendTemplateEmail).not.toHaveBeenCalled()
    expect(mocks.sendTemplateWhatsApp).toHaveBeenCalledWith(
      'booking_status_update',
      '+919876543210',
      expect.objectContaining({ trackingUrl: 'https://urban-tanker.example/tracking' }),
    )
  })

  it('uses the registered account email even if a booking contains another email', async () => {
    mocks.rows.bookings = {
      data: {
        id: 'booking-1',
        reference: 'UT-100',
        customer_id: 'customer-1',
        customer_email: 'other@example.com',
        customer_phone_e164: '+919123456789',
      },
      error: null,
    }

    await notifyCustomerOfBookingStatus('booking-1', 'payment_online')

    expect(mocks.sendTemplateEmail).toHaveBeenCalledWith(
      'booking_payment_online',
      'customer@example.com',
      expect.objectContaining({ trackingUrl: 'https://urban-tanker.example/tracking' }),
    )
  })

  it('does not send delivery confirmation outside the customer outbox', async () => {
    await notifyCustomerOfBookingWhatsApp('booking-1', 'delivery_confirmation', {})

    expect(mocks.sendTemplateWhatsApp).not.toHaveBeenCalled()
  })
})
