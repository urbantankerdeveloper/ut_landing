import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  profiles: { data: [{ id: 'dispatcher-1' }, { id: 'dispatcher-2' }], error: null },
  inserted: [] as Array<Record<string, unknown>>,
}))
const push = vi.hoisted(() => vi.fn())

function queryBuilder(table: string) {
  const builder: Record<string, unknown> = {}
  builder.select = () => builder
  builder.eq = () => builder
  builder.insert = (rows: Array<Record<string, unknown>>) => {
    state.inserted = rows
    return builder
  }
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(table === 'profiles' ? state.profiles : { data: null, error: null }).then(resolve, reject)
  return builder
}

vi.mock('../supabase.js', () => ({ supabase: { from: (table: string) => queryBuilder(table) } }))
vi.mock('../lib/logger.js', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }))
vi.mock('./pushNotifications.js', () => ({ sendPushNotification: push }))

import { notifyDispatchersOfNewOrder, notifyDispatchersOfOrderStatus } from './dispatcherNotifications.js'

beforeEach(() => {
  state.inserted = []
  push.mockReset().mockResolvedValue({ delivered: 1 })
})

describe('dispatcher order notifications', () => {
  it('creates an inbox and push event for each dispatcher when a new order is created', async () => {
    await notifyDispatchersOfNewOrder({ bookingId: 'booking-1', reference: 'UT-100' })

    expect(state.inserted).toHaveLength(2)
    expect(state.inserted[0]).toMatchObject({
      recipient_id: 'dispatcher-1',
      event_type: 'dispatcher_order_created',
      payload: { bookingId: 'booking-1', reference: 'UT-100', status: 'pending_vendor' },
    })
    expect(push).toHaveBeenCalledTimes(2)
  })

  it('publishes the new order status without including customer details', async () => {
    await notifyDispatchersOfOrderStatus({
      bookingId: 'booking-2',
      reference: 'UT-101',
      status: 'en_route',
    })

    expect(state.inserted[0]).toMatchObject({
      event_type: 'dispatcher_order_status',
      payload: { bookingId: 'booking-2', reference: 'UT-101', status: 'en_route' },
    })
    expect(state.inserted[0]?.payload).not.toHaveProperty('customerPhone')
    expect(push).toHaveBeenCalledWith(expect.objectContaining({
      recipientId: 'dispatcher-1',
      data: { bookingId: 'booking-2', status: 'en_route' },
    }))
  })
})
