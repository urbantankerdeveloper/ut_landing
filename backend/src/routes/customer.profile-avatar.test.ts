import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  respond: vi.fn(),
  upload: vi.fn(),
  createSignedUrl: vi.fn(),
  remove: vi.fn(),
}))

function query(table: string, operations: Array<{ name: string; args: unknown[] }> = []): unknown {
  return new Proxy({}, {
    get(_target, property) {
      if (property === 'then') {
        return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve(state.respond(table, operations)).then(resolve, reject)
      }
      if (property === 'single' || property === 'maybeSingle') {
        return () => Promise.resolve(state.respond(table, [...operations, { name: String(property), args: [] }]))
      }
      return (...args: unknown[]) => query(table, [...operations, { name: String(property), args }])
    },
  })
}

vi.mock('../supabase.js', () => ({
  supabase: {
    from: (table: string) => query(table),
    storage: {
      from: () => ({
        upload: (...args: unknown[]) => state.upload(...args),
        createSignedUrl: (...args: unknown[]) => state.createSignedUrl(...args),
        remove: (...args: unknown[]) => state.remove(...args),
      }),
    },
  },
}))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (request: object, _response: unknown, next: () => void) => {
    Object.assign(request, {
      authUser: { id: 'profile-1', email: 'person@example.test' },
    })
    next()
  },
  authenticatedRateLimitKey: () => 'profile-1',
}))
vi.mock('../services/scaling.js', () => ({ limiterStore: () => undefined }))
vi.mock('../lib/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

import customerRouter from './customer.js'

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/customer', customerRouter)
  return app
}

beforeEach(() => {
  state.respond.mockReset()
  state.upload.mockReset().mockResolvedValue({ error: null })
  state.createSignedUrl.mockReset().mockResolvedValue({
    data: { signedUrl: 'https://storage.example.test/signed-avatar' },
    error: null,
  })
  state.remove.mockReset().mockResolvedValue({ error: null })
  state.respond.mockImplementation((table: string, operations: Array<{ name: string }>) => {
    if (table !== 'profiles') return { data: null, error: null }
    return operations.some((operation) => operation.name === 'update')
      ? { data: { avatar_path: 'profile-1/new-avatar.jpg' }, error: null }
      : { data: { avatar_path: null }, error: null }
  })
})

describe('POST /profile/avatar', () => {
  it('stores a JPEG privately and returns a signed image URL', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00])
    const response = await request(buildApp())
      .post('/api/customer/profile/avatar')
      .set('Content-Type', 'image/jpeg')
      .send(jpeg)

    expect(response.status).toBe(201)
    expect(response.body).toEqual({
      avatarUrl: 'https://storage.example.test/signed-avatar',
    })
    expect(state.upload).toHaveBeenCalledWith(
      expect.stringMatching(/^profile-1\/[0-9a-f-]+\.jpg$/),
      jpeg,
      { contentType: 'image/jpeg', upsert: false },
    )
    expect(state.createSignedUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^profile-1\/[0-9a-f-]+\.jpg$/),
      2_592_000,
    )
  })

  it('rejects non-JPEG image data', async () => {
    const response = await request(buildApp())
      .post('/api/customer/profile/avatar')
      .set('Content-Type', 'image/jpeg')
      .send(Buffer.from('not an image'))

    expect(response.status).toBe(400)
    expect(state.upload).not.toHaveBeenCalled()
  })
})
