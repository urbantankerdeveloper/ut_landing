import { logger } from '../lib/logger.js'
import { supabase } from '../supabase.js'
import { emitRealtimeToUser } from './realtime.js'

export async function emitParentOrderUpdate(orderId: string) {
  const { data, error } = await supabase
    .from('orders')
    .select('customer_id,status')
    .eq('id', orderId)
    .maybeSingle()
  if (error) {
    logger.warn('multi_service.realtime_order_lookup_failed', {
      orderId,
      error: error.message,
    })
    return
  }
  if (data?.customer_id) {
    emitRealtimeToUser(data.customer_id, 'multi_service.order.updated', {
      orderId,
      status: data.status,
    })
  }
}
