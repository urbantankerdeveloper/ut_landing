import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  booking: { id: '11111111-1111-4111-8111-111111111111' } as { id: string } | null,
  insertedComplaint: null as Record<string, unknown> | null,
}))

vi.mock('../config.js', () => ({
  config: { featureFlags: { AUTH_MOUNT_ONCE: false } },
}))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (
    request: { authUser?: unknown },
    _response: unknown,
    next: () => void,
  ) => {
    request.authUser = { id: 'customer-1' }
    next()
  },
}))
vi.mock('../supabase.js', () => ({
  supabase: {
    from: (table: string) => table === 'bookings'
      ? {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: state.booking, error: null }),
              }),
            }),
          }),
        }
      : {
          insert: (payload: Record<string, unknown>) => {
            state.insertedComplaint = payload
            return {
              select: () => ({
                single: async () => ({
                  data: {
                    id: 'complaint-1',
                    ...payload,
                    created_at: '2025-01-01T00:00:00.000Z',
                  },
                  error: null,
                }),
              }),
            }
          },
        },
  },
}))

import supportRouter from './support.js'

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/support', supportRouter)
  return app
}

beforeEach(() => {
  state.booking = { id: '11111111-1111-4111-8111-111111111111' }
  state.insertedComplaint = null
})

describe('POST /requests', () => {
  it('stores a booking-linked complaint after confirming the booking belongs to the customer', async () => {
    const response = await request(buildApp())
      .post('/api/support/requests')
      .send({
        subject: 'Delivery issue',
        message: 'The delivery arrived late.',
        orderId: '11111111-1111-4111-8111-111111111111',
      })

    expect(response.status).toBe(201)
    expect(state.insertedComplaint).toMatchObject({
      customer_id: 'customer-1',
      booking_id: '11111111-1111-4111-8111-111111111111',
      status: 'open',
    })
  })

  it('does not create a complaint for a booking not owned by the customer', async () => {
    state.booking = null

    const response = await request(buildApp())
      .post('/api/support/requests')
      .send({
        subject: 'Delivery issue',
        message: 'The delivery arrived late.',
        orderId: '11111111-1111-4111-8111-111111111111',
      })

    expect(response.status).toBe(404)
    expect(state.insertedComplaint).toBeNull()
  })
})
