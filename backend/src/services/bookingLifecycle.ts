import { supabase } from '../supabase.js'
import { notifyDispatchersOfOrderStatus } from './dispatcherNotifications.js'

export type BookingStatus = 'pending_vendor' | 'vendor_assigned' | 'accepted' | 'en_route' | 'arrived' | 'delivered' | 'cancelled'

const allowedTransitions: Record<BookingStatus, BookingStatus[]> = {
  pending_vendor: ['vendor_assigned', 'accepted', 'cancelled'],
  vendor_assigned: ['accepted', 'cancelled'],
  accepted: ['en_route', 'cancelled'],
  en_route: ['arrived'],
  arrived: ['delivered'],
  delivered: [],
  cancelled: [],
}

export function isBookingTransitionAllowed(
  current: BookingStatus,
  next: BookingStatus,
  actorRole?: 'customer' | 'vendor' | 'dispatcher' | 'admin',
) {
  if (current === 'cancelled' && next === 'vendor_assigned') {
    return actorRole === 'admin' || actorRole === 'dispatcher'
  }
  return allowedTransitions[current].includes(next)
}

export function canCustomerCancelBooking(status: string) {
  return status === 'pending_vendor' || status === 'vendor_assigned'
}

export async function transitionBooking(input: { bookingId: string; actorId: string; status: BookingStatus; expectedStatus?: BookingStatus; cancellationReason?: string; assignmentReason?: string; vendorId?: string; vehicleId?: string; driverId?: string }) {
  const rpc = input.expectedStatus
    ? 'transition_booking_if_status_with_notification_context'
    : 'transition_booking_with_notification_context'
  const result = await supabase.rpc(rpc, {
    p_booking_id: input.bookingId,
    p_actor_id: input.actorId,
    ...(input.expectedStatus ? { p_expected_status: input.expectedStatus } : {}),
    p_next_status: input.status,
    p_vendor_id: input.vendorId ?? null,
    p_vehicle_id: input.vehicleId ?? null,
    p_driver_id: input.driverId ?? null,
    p_cancellation_reason: input.cancellationReason ?? null,
    p_assignment_reason: input.assignmentReason ?? null,
  })
  if (!result.error && result.data) {
    const booking = result.data as { id?: string; reference?: string; status?: string }
    if (booking.id && booking.reference && booking.status) {
      notifyDispatchersOfOrderStatus({
        bookingId: booking.id,
        reference: booking.reference,
        status: booking.status,
      })
    }
  }
  return result
}