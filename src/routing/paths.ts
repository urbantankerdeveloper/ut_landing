import type { ScreenId, WorkspaceRole } from '../stores/navigationStore'

// Every screen has one URL. Paths not listed here fall back to the router's catch-all route.
export const screenPaths: Record<ScreenId, string> = {
  home: '/',
  services: '/services',
  subscriptions: '/subscriptions',
  booking: '/booking',
  'yearly-contract': '/yearly-contract',
  coupons: '/coupons',
  tracking: '/tracking',
  partner: '/partner',
  terms: '/terms',
  policy: '/policy',
  about: '/about',
  account: '/account',
  login: '/login',
  'request-admin-access': '/request-admin-access',
  'customer-workspace': '/workspace/customer',
  'vendor-workspace': '/workspace/vendor',
  'admin-workspace': '/workspace/admin',
  'dispatcher-workspace': '/workspace/dispatcher',
  'deliveryPartner-workspace': '/workspace/delivery-partner',
}

// Screens that search engines may index. Account, sign-in, workspace and tracking-token pages are kept out of the index.
export const publicScreens = new Set<ScreenId>(['home', 'services', 'subscriptions', 'booking', 'yearly-contract', 'coupons', 'tracking', 'partner', 'request-admin-access', 'terms', 'policy', 'about'])

const workspaceRoles: WorkspaceRole[] = ['customer', 'vendor', 'admin', 'dispatcher', 'deliveryPartner']

export function isWorkspaceRole(value: string | undefined): value is WorkspaceRole {
  return workspaceRoles.includes(value as WorkspaceRole)
}

export function workspaceScreen(role: WorkspaceRole): ScreenId {
  if (role === 'super_admin' || role === 'ops' || role === 'finance') return 'admin-workspace'
  return `${role}-workspace` as ScreenId
}

export function screenPath(screen: ScreenId) {
  return screenPaths[screen]
}

export function screenFromPath(pathname: string): ScreenId {
  if (pathname.startsWith('/track/')) return 'tracking'
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  const screen = (Object.keys(screenPaths) as ScreenId[]).find((id) => screenPaths[id] === path)
  return screen ?? 'home'
}

export function roleFromPath(pathname: string): WorkspaceRole | null {
  const path = pathname.match(/^\/workspace\/([a-z-]+)\/?$/)?.[1]
  const role = path === 'delivery-partner' ? 'deliveryPartner' : path
  return isWorkspaceRole(role) ? role : null
}
