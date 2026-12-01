import { logger } from '../lib/logger.js'
import { supabase } from '../supabase.js'
import { sendPushNotification } from './pushNotifications.js'

type DispatcherOrderEvent = {
  eventType: 'dispatcher_order_created' | 'dispatcher_order_status'
  title: string
  body: string
  bookingId: string
  reference: string
  status: string
}

async function publishDispatcherOrderEvent(event: DispatcherOrderEvent) {
  const { data: dispatchers, error: dispatcherError } = await supabase
    .from('profiles')
    .select('id')
    .eq('role', 'dispatcher')
  if (dispatcherError) throw new Error(`Dispatcher lookup failed: ${dispatcherError.message}`)
  if (!dispatchers?.length) return

  const recipients = dispatchers.map((dispatcher) => dispatcher.id as string)
  const payload = {
    bookingId: event.bookingId,
    reference: event.reference,
    status: event.status,
  }
  const { error: insertError } = await supabase.from('notifications').insert(
    recipients.map((recipientId) => ({
      recipient_id: recipientId,
      event_type: event.eventType,
      title: event.title,
      payload,
    })),
  )
  if (insertError) throw new Error(`Dispatcher notification save failed: ${insertError.message}`)

  const pushResults = await Promise.allSettled(recipients.map((recipientId) =>
    sendPushNotification({
      recipientId,
      title: event.title,
      body: event.body,
      data: { bookingId: event.bookingId, status: event.status },
    }),
  ))
  for (const result of pushResults) {
    if (result.status === 'rejected') {
      logger.warn('dispatcher.notification_push_failed', {
        bookingId: event.bookingId,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      })
    }
  }
}

function publishSafely(event: DispatcherOrderEvent) {
  return publishDispatcherOrderEvent(event).catch((error: unknown) => {
    logger.error('dispatcher.notification_failed', {
      bookingId: event.bookingId,
      eventType: event.eventType,
      error: error instanceof Error ? error.message : String(error),
    })
  })
}

export function notifyDispatchersOfNewOrder(input: {
  bookingId: string
  reference: string
}): Promise<void> {
  return publishSafely({
    eventType: 'dispatcher_order_created',
    title: 'New order needs dispatch',
    body: `Order ${input.reference} is ready for dispatch.`,
    bookingId: input.bookingId,
    reference: input.reference,
    status: 'pending_vendor',
  })
}

export function notifyDispatchersOfOrderStatus(input: {
  bookingId: string
  reference: string
  status: string
}): Promise<void> {
  return publishSafely({
    eventType: 'dispatcher_order_status',
    title: 'Order status updated',
    body: `Order ${input.reference} is now ${input.status.replaceAll('_', ' ')}.`,
    bookingId: input.bookingId,
    reference: input.reference,
    status: input.status,
  })
}
