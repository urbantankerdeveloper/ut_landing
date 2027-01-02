import { logger } from '../lib/logger.js'
import { supabase } from '../supabase.js'
import { sendPushNotification } from './pushNotifications.js'

type AdminNotificationInput = {
  eventType: string
  title: string
  payload: Record<string, unknown>
  push?: {
    body: string
    data: Record<string, unknown>
  }
}

export async function createAdminNotifications(input: AdminNotificationInput) {
  const { data: admins, error: adminError } = await supabase
    .from('profiles')
    .select('id')
    .eq('role', 'admin')
  if (adminError) throw new Error(`Administrator lookup failed: ${adminError.message}`)
  if (!admins?.length) {
    logger.warn('admin.notification_no_recipients', { eventType: input.eventType })
    return 0
  }

  const { data: notifications, error } = await supabase
    .from('notifications')
    .insert(admins.map((admin) => ({
      recipient_id: admin.id,
      event_type: input.eventType,
      title: input.title,
      payload: input.payload,
    })))
    .select('id,recipient_id')
  if (error) throw new Error(`Administrator notification could not be saved: ${error.message}`)

  if (input.push) {
    for (const notification of notifications ?? []) {
      void sendPushNotification({
        recipientId: notification.recipient_id,
        title: input.title,
        body: input.push.body,
        data: {
          eventType: input.eventType,
          eventId: notification.id,
          notificationId: notification.id,
          ...input.push.data,
        },
      }).catch((pushError: unknown) => {
        logger.warn('admin.notification_push_failed', {
          notificationId: notification.id,
          error: pushError instanceof Error ? pushError.message : 'Unknown error',
        })
      })
    }
  }

  if (!notifications?.length) {
    logger.warn('admin.notification_not_returned', { eventType: input.eventType })
  }
  return notifications?.length ?? 0
}
