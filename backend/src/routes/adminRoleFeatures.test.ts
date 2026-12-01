import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  switcherEnabled: false,
  managementEnabled: false,
  role: 'admin',
  approval: 'approved',
  switched: false,
  from: vi.fn(),
  consumeReauthProof: vi.fn(),
  createRoleFeatureAccessToken: vi.fn(),
  issueReauthProof: vi.fn(),
  revokeRoleFeatureSession: vi.fn(),
  writeRoleFeatureAudit: vi.fn(),
  changeUserRole: vi.fn(),
  listRoleFeatureUsers: vi.fn(),
  previewUserRoleChange: vi.fn(),
}))

function chain() {
  const methods = {
    select: vi.fn(() => chain()),
    eq: vi.fn(() => chain()),
    maybeSingle: vi.fn(async () => ({ data: { pin_digest: 'digest' }, error: null })),
  }
  return methods
}

vi.mock('../config.js', () => ({
  config: {
    featureFlags: {
      get adminRoleSwitcher() { return state.switcherEnabled },
      get adminRoleManagement() { return state.managementEnabled },
    },
  },
}))
vi.mock('../supabase.js', () => ({
  supabase: {
    from: (...args: unknown[]) => state.from(...args),
    rpc: vi.fn(async () => ({ data: true, error: null })),
  },
  authSupabase: {
    auth: {
      signInWithPassword: vi.fn(async () => ({ data: { user: { id: 'admin-1' } }, error: null })),
      admin: { getUserById: vi.fn(async () => ({ data: { user: { email: 'user@example.com' } }, error: null })) },
    },
  },
}))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req: object, _res: unknown, next: () => void) => {
    Object.assign(req, {
      authUser: { id: 'admin-1', email: 'admin@example.com' },
      actualProfile: {
        id: 'admin-1',
        role: state.role,
        full_name: 'Admin User',
        is_active: true,
        approval_status: state.approval,
        admin_approval_status: state.approval,
        role_session_version: 1,
      },
      authTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      profile: { id: 'admin-1', role: state.switched ? 'customer' : state.role, full_name: 'Admin User' },
      roleFeatureSession: state.switched
        ? { id: 'switch-1', adminId: 'admin-1', activeRole: 'customer', switched: true, switchId: 'switch-1', expiresAt: Date.now() + 60_000, issuedAt: Math.floor(Date.now() / 1000), roleSessionVersion: 1 }
        : undefined,
    })
    next()
  },
}))
vi.mock('express-rate-limit', () => ({
  default: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}))
vi.mock('../services/scaling.js', () => ({ limiterStore: () => undefined }))
vi.mock('./auth.js', () => ({ hashMpinForUser: () => 'digest' }))
vi.mock('../services/providers.js', () => ({ notifyUser: vi.fn(async () => [{ queued: true }]) }))
vi.mock('../services/realtime.js', () => ({
  disconnectRoleFeatureSockets: vi.fn(),
  disconnectUserSockets: vi.fn(),
  emitRealtimeToAdmins: vi.fn(),
}))
vi.mock('../services/authCache.js', () => ({
  invalidateAuthProfile: vi.fn(async () => undefined),
  invalidateAuthVendor: vi.fn(async () => undefined),
}))
vi.mock('../services/roleManagement.js', () => ({
  changeUserRole: (...args: unknown[]) => state.changeUserRole(...args),
  listRoleChanges: vi.fn(),
  listRoleFeatureUsers: (...args: unknown[]) => state.listRoleFeatureUsers(...args),
  listRoleSwitchSessions: vi.fn(),
  previewUserRoleChange: (...args: unknown[]) => state.previewUserRoleChange(...args),
  undoUserRoleChange: vi.fn(),
  writeRoleFeatureAudit: (...args: unknown[]) => state.writeRoleFeatureAudit(...args),
}))
vi.mock('../services/roleSwitchSessions.js', () => ({
  consumeReauthProof: (...args: unknown[]) => state.consumeReauthProof(...args),
  createRoleFeatureAccessToken: (...args: unknown[]) => state.createRoleFeatureAccessToken(...args),
  issueReauthProof: (...args: unknown[]) => state.issueReauthProof(...args),
  revokeRoleFeatureSession: (...args: unknown[]) => state.revokeRoleFeatureSession(...args),
  roleFeatureClient: () => 'web',
  roleFeatureDevice: () => null,
}))

import adminRoleFeatureRouter from './adminRoleFeatures.js'

function app() {
  return express().use(express.json()).use('/api/admin', adminRoleFeatureRouter)
}

beforeEach(() => {
  state.switcherEnabled = false
  state.managementEnabled = false
  state.role = 'admin'
  state.approval = 'approved'
  state.switched = false
  state.from.mockReset().mockImplementation(() => chain())
  state.consumeReauthProof.mockReset().mockResolvedValue(true)
  state.createRoleFeatureAccessToken.mockReset().mockResolvedValue({
    token: 'signed-token',
    sessionId: 'switch-1',
    switchId: 'switch-1',
    expiresAt: Math.floor(Date.now() / 1000) + 1800,
  })
  state.issueReauthProof.mockReset().mockResolvedValue({
    proof: 'p'.repeat(44),
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  })
  state.revokeRoleFeatureSession.mockReset().mockResolvedValue(undefined)
  state.writeRoleFeatureAudit.mockReset().mockResolvedValue(undefined)
  state.changeUserRole.mockReset().mockResolvedValue({
    changeId: 'change-1',
    userId: '22222222-2222-4222-8222-222222222222',
    fromRole: 'customer',
    toRole: 'vendor',
    approvalStatus: 'pending',
    version: 2,
  })
  state.listRoleFeatureUsers.mockReset().mockResolvedValue({ rows: [], page: 1, pageSize: 25, total: 0 })
  state.previewUserRoleChange.mockReset()
})

describe('admin role feature API gates', () => {
  it('returns 404 before authentication when the backend flag is off', async () => {
    const response = await request(app()).post('/api/admin/role-switch/start').send({})
    expect(response.status).toBe(404)
    expect(response.body.code).toBe('FEATURE_DISABLED')
  })

  it('rejects non-admin and pending admin accounts server-side', async () => {
    state.managementEnabled = true
    state.role = 'customer'
    const nonAdmin = await request(app()).get('/api/admin/users')
    expect(nonAdmin.status).toBe(403)
    expect(nonAdmin.body.code).toBe('ADMIN_REQUIRED')

    state.role = 'admin'
    state.approval = 'pending'
    const pending = await request(app()).get('/api/admin/users')
    expect(pending.status).toBe(403)
    expect(pending.body.code).toBe('ADMIN_REQUIRED')
    expect(state.listRoleFeatureUsers).not.toHaveBeenCalled()
  })

  it('rejects feature B while a switch token is active', async () => {
    state.managementEnabled = true
    state.switched = true
    const response = await request(app())
      .post('/api/admin/users/22222222-2222-4222-8222-222222222222/role-change')
      .send({ newRole: 'vendor', reason: 'coverage', confirm: true, expectedVersion: 1 })
    expect(response.status).toBe(403)
    expect(response.body.code).toBe('SWITCHED_MODE_RESTRICTED')
    expect(state.changeUserRole).not.toHaveBeenCalled()
  })

  it('requires a server-issued re-auth proof before starting a switch', async () => {
    state.switcherEnabled = true
    const response = await request(app())
      .post('/api/admin/role-switch/start')
      .send({ targetRole: 'vendor' })
    expect(response.status).toBe(403)
    expect(response.body.code).toBe('REAUTH_REQUIRED')
    expect(state.createRoleFeatureAccessToken).not.toHaveBeenCalled()
  })

  it('consumes a purpose-bound proof before issuing a short-lived switch token', async () => {
    state.switcherEnabled = true
    const response = await request(app())
      .post('/api/admin/role-switch/start')
      .send({ targetRole: 'dispatcher', reauthProof: 'p'.repeat(44) })
    expect(response.status).toBe(200)
    expect(state.consumeReauthProof).toHaveBeenCalledWith(expect.objectContaining({
      adminId: 'admin-1',
      purpose: 'role-switch',
      proof: 'p'.repeat(44),
    }))
    expect(state.createRoleFeatureAccessToken).toHaveBeenCalledWith(expect.objectContaining({
      activeRole: 'dispatcher',
      switched: true,
      roleSessionVersion: 1,
    }))
    expect(response.body.activeRole).toBe('dispatcher')
    expect(response.body.accessToken).toBe('signed-token')
  })

  it('requires the selected target role when requesting a role-change preview', async () => {
    state.managementEnabled = true
    state.previewUserRoleChange.mockResolvedValue({ currentRole: 'customer', dataDisposition: {} })
    const userId = '22222222-2222-4222-8222-222222222222'

    const missingRole = await request(app()).get(`/api/admin/users/${userId}/role-change/preview`)
    expect(missingRole.status).toBe(400)
    expect(state.previewUserRoleChange).not.toHaveBeenCalled()

    const response = await request(app())
      .get(`/api/admin/users/${userId}/role-change/preview`)
      .query({ newRole: 'dispatcher' })
    expect(response.status).toBe(200)
    expect(state.previewUserRoleChange).toHaveBeenCalledWith(userId, 'dispatcher')
  })
})
