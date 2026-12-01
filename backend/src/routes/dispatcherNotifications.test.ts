import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { config } from '../config.js'

const state = vi.hoisted(() => ({
  filters: [] as Array<[string, unknown]>,
  result: { data: [] as unknown[], error: null as { message: string } | null, count: null as number | null },
}))

function queryBuilder() {
  const builder: Record<string, unknown> = {}
  for (const method of ['select', 'order', 'range', 'update']) {
    builder[method] = () => builder
  }
  for (const method of ['eq', 'is']) {
    builder[method] = (key: string, value: unknown) => {
      state.filters.push([key, value])
      return builder
    }
  }
  builder.single = () => Promise.resolve(state.result)
  builder.maybeSingle = () => Promise.resolve(state.result)
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(state.result).then(resolve, reject)
  return builder
}

vi.mock('../supabase.js', () => ({ supabase: { from: () => queryBuilder() } }))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (
    request: { headers: Record<string, unknown>; authUser?: unknown; profile?: unknown },
    _response: unknown,
    next: () => void,
  ) => {
    request.authUser = { id: 'dispatcher-1' }
    request.profile = { role: String(request.headers['x-test-role'] ?? 'dispatcher') }
    next()
  },
  requireRole: (role: string) => (
    request: { profile?: { role?: string } },
    response: { status: (code: number) => { json: (body: unknown) => void } },
    next: () => void,
  ) => request.profile?.role === role
    ? next()
    : response.status(403).json({ error: 'Insufficient permissions' }),
}))

import router from './dispatcherNotifications.js'

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/dispatcher', router)
  return app
}

beforeEach(() => {
  state.filters = []
  state.result = { data: [], error: null, count: null }
  config.featureFlags.AUTH_MOUNT_ONCE = false
})

describe('dispatcher notification inbox', () => {
  it('returns only the authenticated dispatcher’s notifications', async () => {
    state.result = {
      data: [{ id: 'notice-1', recipient_id: 'dispatcher-1' }],
      error: null,
      count: null,
    }

    const response = await request(buildApp())
      .get('/api/dispatcher/notifications')
      .set('x-test-role', 'dispatcher')

    expect(response.status).toBe(200)
    expect(response.body).toEqual([{ id: 'notice-1', recipient_id: 'dispatcher-1' }])
    expect(state.filters).toContainEqual(['recipient_id', 'dispatcher-1'])
  })

  it('does not expose the dispatcher inbox to other roles', async () => {
    const response = await request(buildApp())
      .get('/api/dispatcher/notifications')
      .set('x-test-role', 'admin')

    expect(response.status).toBe(403)
    expect(state.filters).toEqual([])
  })

  it('marks all as read only for the signed-in dispatcher', async () => {
    const response = await request(buildApp())
      .patch('/api/dispatcher/notifications/read-all')
      .set('x-test-role', 'dispatcher')

    expect(response.status).toBe(204)
    expect(state.filters).toContainEqual(['recipient_id', 'dispatcher-1'])
    expect(state.filters).toContainEqual(['read_at', null])
  })
})
