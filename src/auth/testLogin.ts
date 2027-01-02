import type { AuthUser } from '../api/auth'

export const testLoginEnabled =
  import.meta.env.DEV &&
  import.meta.env.VITE_TEST_LOGIN_ENABLED === 'true'

const testAccounts: Array<{
  email: string
  password: string
  role: Extract<AuthUser['role'], 'admin' | 'vendor'>
  name: string
}> = [
  {
    email: 'admin@urbantanker.in',
    password: 'AdminTestOnly123!',
    role: 'admin',
    name: 'Test Admin',
  },
  {
    email: 'vendor@urbantanker.in',
    password: 'VendorTestOnly123!',
    role: 'vendor',
    name: 'Test Vendor',
  },
]

export type TestLoginResult =
  | { kind: 'not-test-account' }
  | { kind: 'invalid-password' }
  | { kind: 'authenticated'; user: AuthUser }

export function authenticateTestAccount(
  identifier: string,
  password: string,
): TestLoginResult {
  if (!testLoginEnabled) return { kind: 'not-test-account' }

  const email = identifier.trim().toLowerCase()
  const account = testAccounts.find((candidate) => candidate.email === email)
  if (!account) return { kind: 'not-test-account' }
  if (password !== account.password) return { kind: 'invalid-password' }

  return {
    kind: 'authenticated',
    user: {
      id: `test-only-${account.role}`,
      username: account.email,
      email: account.email,
      name: account.name,
      role: account.role,
      ...(account.role === 'admin' ? { adminRole: 'super_admin' as const } : {}),
    },
  }
}
