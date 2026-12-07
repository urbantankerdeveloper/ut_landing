import { afterEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '../providers/queryClient'
import { useAuthStore } from '../stores/authStore'
import { performSignOutCleanup } from './signOutCleanup'

vi.mock('./offlineMutationQueue', () => ({ clearOfflineQueue: vi.fn().mockResolvedValue(undefined) }))

describe('performSignOutCleanup', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('clears the query cache, queued data, auth storage and in-memory identity', async () => {
    const sessionValues = new Set(['urban-tanker-auth', 'urban-tanker-booking-draft', 'urban-tanker-repeat-booking'])
    const storage = {
      removeItem: vi.fn((key: string) => sessionValues.delete(key)),
    }
    vi.stubGlobal('sessionStorage', storage)
    useAuthStore.setState({
      user: { username: 'alice', name: 'Alice', role: 'vendor' },
      userHint: { role: 'vendor' },
      accessToken: 'access-token',
    })
    const clearCache = vi.spyOn(queryClient, 'clear')

    await performSignOutCleanup()

    expect(clearCache).toHaveBeenCalledOnce()
    expect(sessionValues).toEqual(new Set())
    expect(useAuthStore.getState()).toMatchObject({
      user: null,
      userHint: null,
      accessToken: null,
    })
  })
})
