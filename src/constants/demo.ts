import { testLoginEnabled } from '../auth/testLogin'

// Test-only sessions use sample workspace content and cannot call the live API.
export const demoDataEnabled = testLoginEnabled
export const customerDemoDataEnabled = false
