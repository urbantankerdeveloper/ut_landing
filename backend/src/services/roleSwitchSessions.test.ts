import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  session: null as Record<string, unknown> | null,
  profile: null as Record<string, unknown> | null,
  rpc: vi.fn(),
}))

vi.mock('../config.js', () => ({
  config: {
    ROLE_FEATURE_TOKEN_SECRET: 's'.repeat(64),
    featureFlags: { adminRoleSwitcher: true },
  },
}))
vi.mock('../supabase.js', () => ({
  supabase: {
    rpc: (...args: unknown[]) => mocks.rpc(...args),
    from: (table: string) => {
      const state = table === 'admin_role_feature_sessions' ? mocks.session : mocks.profile
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: state, error: null }),
            }),
            maybeSingle: async () => ({ data: state, error: null }),
          }),
        }),
      }
    },
  },
}))

import {
  createRoleFeatureAccessToken,
  resolveRoleFeatureAccessToken,
} from './roleSwitchSessions.js'

describe('admin role feature access tokens', () => {
  beforeEach(() => {
    mocks.session = null
    mocks.profile = null
    mocks.rpc.mockReset().mockResolvedValue({ data: 'switch-1', error: null })
  })

  it('issues a server-signed, database-backed switch token and rejects it after revocation', async () => {
    const issued = await createRoleFeatureAccessToken({
      adminId: '11111111-1111-4111-8111-111111111111',
      activeRole: 'vendor',
      switched: true,
      client: 'web',
      device: 'browser',
      roleSessionVersion: 4,
      adminSessionExpiresAt: Math.floor(Date.now() / 1000) + 3600,
    })
    const expiry = new Date(issued.expiresAt * 1000).toISOString()
    mocks.session = {
      id: issued.sessionId,
      actor_admin_id: '11111111-1111-4111-8111-111111111111',
      active_role: 'vendor',
      switched: true,
      switch_id: issued.sessionId,
      expires_at: expiry,
      revoked_at: null,
    }
    mocks.profile = {
      role: 'admin',
      is_active: true,
      approval_status: 'approved',
      admin_approval_status: 'approved',
      role_session_version: 4,
    }

    await expect(resolveRoleFeatureAccessToken(issued.token)).resolves.toMatchObject({
      adminId: '11111111-1111-4111-8111-111111111111',
      activeRole: 'vendor',
      switched: true,
      switchId: issued.sessionId,
      roleSessionVersion: 4,
    })

    mocks.session = { ...mocks.session, revoked_at: new Date().toISOString() }
    await expect(resolveRoleFeatureAccessToken(issued.token)).resolves.toBeNull()
  })

  it('rejects a token when the admin role session version changes', async () => {
    const issued = await createRoleFeatureAccessToken({
      adminId: '11111111-1111-4111-8111-111111111111',
      activeRole: 'customer',
      switched: true,
      client: 'android',
      device: null,
      roleSessionVersion: 2,
      adminSessionExpiresAt: Math.floor(Date.now() / 1000) + 3600,
    })
    mocks.session = {
      id: issued.sessionId,
      actor_admin_id: '11111111-1111-4111-8111-111111111111',
      active_role: 'customer',
      switched: true,
      switch_id: issued.sessionId,
      expires_at: new Date(issued.expiresAt * 1000).toISOString(),
      revoked_at: null,
    }
    mocks.profile = {
      role: 'admin',
      is_active: true,
      approval_status: 'approved',
      admin_approval_status: 'approved',
      role_session_version: 3,
    }
    await expect(resolveRoleFeatureAccessToken(issued.token)).resolves.toBeNull()
  })

  it('caps access tokens at the current admin session expiry', async () => {
    const adminSessionExpiresAt = Math.floor(Date.now() / 1000) + 90
    const issued = await createRoleFeatureAccessToken({
      adminId: '11111111-1111-4111-8111-111111111111',
      activeRole: 'vendor',
      switched: true,
      client: 'ios',
      device: null,
      roleSessionVersion: 4,
      adminSessionExpiresAt,
    })

    expect(issued.expiresAt).toBeLessThanOrEqual(adminSessionExpiresAt)
    expect(mocks.rpc.mock.calls[0]?.[1]).toMatchObject({
      p_expires_at: new Date(issued.expiresAt * 1000).toISOString(),
    })
  })

  it('does not create a role token after the admin session has expired', async () => {
    await expect(createRoleFeatureAccessToken({
      adminId: '11111111-1111-4111-8111-111111111111',
      activeRole: 'vendor',
      switched: true,
      client: 'web',
      device: null,
      roleSessionVersion: 4,
      adminSessionExpiresAt: Math.floor(Date.now() / 1000) - 1,
    })).rejects.toThrow('ADMIN_SESSION_EXPIRED')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})
