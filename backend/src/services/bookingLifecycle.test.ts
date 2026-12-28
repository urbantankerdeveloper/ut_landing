import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  notifyDispatchersOfOrderStatus: vi.fn(),
}))

vi.mock('../supabase.js', () => ({ supabase: { rpc: mocks.rpc } }))
vi.mock('./dispatcherNotifications.js', () => ({
  notifyDispatchersOfOrderStatus: mocks.notifyDispatchersOfOrderStatus,
}))

import { canCustomerCancelBooking, isBookingTransitionAllowed, transitionBooking } from './bookingLifecycle.js'

describe('booking lifecycle transitions', () => {
  beforeEach(() => {
    mocks.rpc.mockReset()
    mocks.notifyDispatchersOfOrderStatus.mockReset()
  })

  it('allows lifecycle cancellation from active states', () => {
    expect(isBookingTransitionAllowed('pending_vendor', 'cancelled')).toBe(true)
    expect(isBookingTransitionAllowed('accepted', 'cancelled')).toBe(true)
  })

  it('allows customer cancellation only before the vendor accepts', () => {
    expect(canCustomerCancelBooking('pending_vendor')).toBe(true)
    expect(canCustomerCancelBooking('vendor_assigned')).toBe(true)
    expect(canCustomerCancelBooking('accepted')).toBe(false)
    expect(canCustomerCancelBooking('en_route')).toBe(false)
  })

  it('prevents terminal and backwards transitions', () => {
    expect(isBookingTransitionAllowed('delivered', 'cancelled')).toBe(false)
    expect(isBookingTransitionAllowed('arrived', 'accepted')).toBe(false)
  })

  it('allows only admin and dispatcher reassignment from cancelled', () => {
    expect(
      isBookingTransitionAllowed('cancelled', 'vendor_assigned', 'admin'),
    ).toBe(true)
    expect(
      isBookingTransitionAllowed('cancelled', 'vendor_assigned', 'dispatcher'),
    ).toBe(true)
    expect(
      isBookingTransitionAllowed('cancelled', 'vendor_assigned', 'vendor'),
    ).toBe(false)
    expect(isBookingTransitionAllowed('cancelled', 'vendor_assigned')).toBe(
      false,
    )
  })

  it('uses the notification-aware atomic RPC for status transitions', async () => {
    mocks.rpc.mockResolvedValueOnce({
      data: { id: 'booking-1', reference: 'UT-1', status: 'en_route' },
      error: null,
    })

    await transitionBooking({
      bookingId: 'booking-1',
      actorId: 'vendor-1',
      expectedStatus: 'accepted',
      status: 'en_route',
      vendorId: 'vendor-1',
    })

    expect(mocks.rpc).toHaveBeenCalledWith('transition_booking_if_status_with_notification_context', {
      p_booking_id: 'booking-1',
      p_actor_id: 'vendor-1',
      p_expected_status: 'accepted',
      p_next_status: 'en_route',
      p_vendor_id: 'vendor-1',
      p_vehicle_id: null,
      p_driver_id: null,
      p_cancellation_reason: null,
      p_assignment_reason: null,
    })
    expect(mocks.notifyDispatchersOfOrderStatus).toHaveBeenCalledWith({
      bookingId: 'booking-1',
      reference: 'UT-1',
      status: 'en_route',
    })
  })

  it('does not emit transition notifications when a duplicate status update is rejected', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: null, error: null })

    const result = await transitionBooking({
      bookingId: 'booking-1',
      actorId: 'vendor-1',
      expectedStatus: 'accepted',
      status: 'en_route',
    })

    expect(result.data).toBeNull()
    expect(mocks.notifyDispatchersOfOrderStatus).not.toHaveBeenCalled()
  })
})
