import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiFetch = vi.hoisted(() => vi.fn())

vi.mock('./client', () => ({ apiFetch }))

import { adminRoleFeaturesApi } from './adminRoleFeatures'

describe('admin role feature API contract', () => {
  beforeEach(() => apiFetch.mockReset())

  it('requires the target role in the preview request', () => {
    apiFetch.mockResolvedValue({})
    void adminRoleFeaturesApi.preview('22222222-2222-4222-8222-222222222222', 'dispatcher')

    expect(apiFetch).toHaveBeenCalledWith(
      '/admin/users/22222222-2222-4222-8222-222222222222/role-change/preview?newRole=dispatcher',
      { silent: true },
    )
  })

  it('posts the role-change confirmation contract with an optimistic version', () => {
    apiFetch.mockResolvedValue({})
    void adminRoleFeaturesApi.changeRole({
      id: '22222222-2222-4222-8222-222222222222',
      newRole: 'vendor',
      reason: 'Coverage responsibility',
      reauthProof: 'proof',
      expectedVersion: 3,
      identityConfirmation: '',
    })

    expect(apiFetch).toHaveBeenCalledWith(
      '/admin/users/22222222-2222-4222-8222-222222222222/role-change',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          newRole: 'vendor',
          reason: 'Coverage responsibility',
          reauthProof: 'proof',
          confirm: true,
          expectedVersion: 3,
          identityConfirmation: '',
        }),
      }),
    )
  })
})
