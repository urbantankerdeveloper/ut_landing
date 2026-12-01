import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  current: {
    id: '22222222-2222-4222-8222-222222222222',
    role: 'dispatcher',
    approval_status: 'pending',
    admin_approval_status: null,
  },
  updated: {
    id: '22222222-2222-4222-8222-222222222222',
    role: 'dispatcher',
    approval_status: 'approved',
    admin_approval_status: null,
  },
  invalidatedProfile: vi.fn(),
  invalidatedVendor: vi.fn(),
  revokedRoleSessions: vi.fn(),
  disconnectedUser: vi.fn(),
}))

vi.mock('../supabase.js', () => ({
  supabase: { from: (...args: unknown[]) => mocks.from(...args) },
}))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (request: object, _response: unknown, next: () => void) => {
    Object.assign(request, { profile: { id: 'admin-1', role: 'admin' } })
    next()
  },
  requireRole: () => (_request: unknown, _response: unknown, next: () => void) => next(),
}))
vi.mock('../services/authCache.js', () => ({
  invalidateAuthProfile: (...args: unknown[]) => mocks.invalidatedProfile(...args),
  invalidateAuthVendor: (...args: unknown[]) => mocks.invalidatedVendor(...args),
}))
vi.mock('../services/roleSwitchSessions.js', () => ({
  revokeRoleFeatureSessionsForUser: (...args: unknown[]) => mocks.revokedRoleSessions(...args),
}))
vi.mock('../services/realtime.js', () => ({
  disconnectUserSockets: (...args: unknown[]) => mocks.disconnectedUser(...args),
  emitBookingLifecycleEvent: vi.fn(),
  emitRealtime: vi.fn(),
  emitRealtimeToVendor: vi.fn(),
  realtimeHealth: vi.fn(),
}))

import adminExtendedRouter from './adminExtended.js'

function app() {
  const application = express()
  application.use(express.json())
  application.use('/api/admin', adminExtendedRouter)
  return application
}

beforeEach(() => {
  mocks.from.mockReset().mockImplementation((table: string) => {
    let updating = false
    const query: Record<string, unknown> = {
      select: () => query,
      eq: () => query,
      in: () => query,
      update: () => {
        updating = true
        return query
      },
      maybeSingle: async () => ({
        data: updating ? mocks.updated : mocks.current,
        error: null,
      }),
    }
    if (table !== 'profiles') throw new Error(`Unexpected table: ${table}`)
    return query
  })
  mocks.invalidatedProfile.mockReset().mockResolvedValue(undefined)
  mocks.invalidatedVendor.mockReset().mockResolvedValue(undefined)
  mocks.revokedRoleSessions.mockReset().mockResolvedValue(undefined)
  mocks.disconnectedUser.mockReset()
})

describe('admin role transition approval', () => {
  it('approves pending dispatcher profiles without auto-creating or approving them at role-change time', async () => {
    const response = await request(app())
      .patch('/api/admin/admin-accounts/22222222-2222-4222-8222-222222222222/approval')
      .send({ status: 'approved' })

    expect(response.status).toBe(200)
    expect(mocks.from).toHaveBeenCalledWith('profiles')
    expect(mocks.invalidatedProfile).toHaveBeenCalledWith(mocks.current.id)
    expect(mocks.revokedRoleSessions).toHaveBeenCalledWith(mocks.current.id)
    expect(mocks.disconnectedUser).toHaveBeenCalledWith(mocks.current.id)
  })
})
