import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  driverResult: { data: { id: 'driver-id' }, error: null } as unknown,
  documentResult: {
    data: { object_key: 'admin-partners/driver/profile_photo.jpg' },
    error: null,
  } as unknown,
  createSignedUrl: vi.fn(),
}))

function queryBuilder(table: string): unknown {
  return new Proxy({}, {
    get(_target, property) {
      if (property === 'then') {
        return (
          resolve: (value: unknown) => unknown,
          reject: (reason: unknown) => unknown,
        ) => Promise.resolve(
          table === 'drivers' ? mocks.driverResult : mocks.documentResult,
        ).then(resolve, reject)
      }
      return () => queryBuilder(table)
    },
  })
}

vi.mock('../supabase.js', () => ({
  supabase: {
    from: (table: string) => queryBuilder(table),
    storage: {
      from: () => ({
        createSignedUrl: (...args: unknown[]) => mocks.createSignedUrl(...args),
      }),
    },
  },
}))

import { signedDriverProfilePhotoUrl } from './profileAvatar.js'

describe('signedDriverProfilePhotoUrl', () => {
  beforeEach(() => {
    mocks.driverResult = { data: { id: 'driver-id' }, error: null }
    mocks.documentResult = {
      data: { object_key: 'admin-partners/driver/profile_photo.jpg' },
      error: null,
    }
    mocks.createSignedUrl.mockReset()
    mocks.createSignedUrl.mockResolvedValue({
      data: { signedUrl: 'https://storage.example/driver-photo' },
      error: null,
    })
  })

  it('returns a signed URL for the latest uploaded driver profile photo', async () => {
    await expect(signedDriverProfilePhotoUrl('driver-account-id')).resolves.toBe(
      'https://storage.example/driver-photo',
    )
    expect(mocks.createSignedUrl).toHaveBeenCalledWith(
      'admin-partners/driver/profile_photo.jpg',
      60 * 60,
    )
  })

  it('returns null when the driver has no profile photo document', async () => {
    mocks.documentResult = { data: null, error: null }

    await expect(signedDriverProfilePhotoUrl('driver-account-id')).resolves.toBeNull()
    expect(mocks.createSignedUrl).not.toHaveBeenCalled()
  })
})
