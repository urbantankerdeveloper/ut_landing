import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  profile: {
    id: '22222222-2222-4222-8222-222222222222',
    full_name: 'Inactive User',
    phone_e164: '+919876543210',
    role: 'customer',
    is_active: false,
    approval_status: 'approved',
    admin_approval_status: null,
    role_version: 3,
  },
}))

vi.mock('../supabase.js', () => ({
  supabase: { from: (...args: unknown[]) => mocks.from(...args) },
}))

import { previewUserRoleChange } from './roleManagement.js'

type Query = Promise<{ data: unknown; error: null }> & {
  select: (...args: unknown[]) => Query
  eq: (...args: unknown[]) => Query
  in: (...args: unknown[]) => Query
  order: (...args: unknown[]) => Query
  range: (...args: unknown[]) => Query
  maybeSingle: () => Promise<{ data: unknown; error: null }>
}

function queryFor(table: string): Query {
  const result = {
    data: table === 'profiles' ? mocks.profile : [],
    error: null,
  }
  const query = Promise.resolve(result) as unknown as Query
  query.select = () => query
  query.eq = () => query
  query.in = () => query
  query.order = () => query
  query.range = () => query
  query.maybeSingle = async () => result
  return query
}

describe('role-change preview disposition', () => {
  beforeEach(() => {
    mocks.profile = {
      id: '22222222-2222-4222-8222-222222222222',
      full_name: 'Inactive User',
      phone_e164: '+919876543210',
      role: 'customer',
      is_active: false,
      approval_status: 'approved',
      admin_approval_status: null,
      role_version: 3,
    }
    mocks.from.mockReset().mockImplementation((table: string) => queryFor(table))
  })

  it('previews the pending vendor profile without implying that an inactive account will reactivate', async () => {
    const preview = await previewUserRoleChange(mocks.profile.id, 'vendor')

    expect(preview?.user.status).toBe('inactive')
    expect(preview?.dataDisposition).toMatchObject({
      customerData: 'preserved',
      accountActivity: 'preserved',
      targetRoleProfile: {
        role: 'vendor',
        action: 'create-or-reset-vendor-profile',
        status: 'pending-approval',
      },
    })
  })

  it('does not imply a dispatcher or admin role creates a driver profile', async () => {
    const dispatcherPreview = await previewUserRoleChange(mocks.profile.id, 'dispatcher')
    const adminPreview = await previewUserRoleChange(mocks.profile.id, 'admin')

    expect(dispatcherPreview?.dataDisposition.targetRoleProfile).toEqual({
      role: 'dispatcher',
      action: 'update-profile-role',
      status: 'pending-approval',
    })
    expect(adminPreview?.dataDisposition.targetRoleProfile).toEqual({
      role: 'admin',
      action: 'update-profile-role',
      status: 'pending-approval',
    })
  })
})
