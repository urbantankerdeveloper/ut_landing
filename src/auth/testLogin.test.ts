import { afterEach, describe, expect, it, vi } from 'vitest'

describe('test-only login', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it.each([
    ['admin@urbantanker.in', 'AdminTestOnly123!', 'admin'],
    ['vendor@urbantanker.in', 'VendorTestOnly123!', 'vendor'],
  ] as const)('authenticates the %s test account', async (email, password, role) => {
    vi.stubEnv('VITE_TEST_LOGIN_ENABLED', 'true')
    vi.resetModules()
    const { authenticateTestAccount } = await import('./testLogin')

    expect(authenticateTestAccount(email, password)).toMatchObject({
      kind: 'authenticated',
      user: { email, role, id: `test-only-${role}` },
    })
  })

  it('rejects an incorrect test password without matching a live account', async () => {
    vi.stubEnv('VITE_TEST_LOGIN_ENABLED', 'true')
    vi.resetModules()
    const { authenticateTestAccount } = await import('./testLogin')

    expect(
      authenticateTestAccount('admin@urbantanker.in', 'wrong'),
    ).toEqual({ kind: 'invalid-password' })
  })

  it('does not authenticate test accounts when the test flag is disabled', async () => {
    vi.stubEnv('VITE_TEST_LOGIN_ENABLED', 'false')
    vi.resetModules()
    const { authenticateTestAccount } = await import('./testLogin')

    expect(
      authenticateTestAccount('admin@urbantanker.in', 'AdminTestOnly123!'),
    ).toEqual({ kind: 'not-test-account' })
  })
})
