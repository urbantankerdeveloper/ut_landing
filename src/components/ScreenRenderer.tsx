import { Suspense } from 'react'
import { Navigate, useParams } from 'react-router'
import { lazyWithRetry } from '../utils/lazyWithRetry'
import { ScreenSkeleton } from './ScreenSkeleton'
import { useAuthStore } from '../stores/authStore'
import type { ScreenId } from '../stores/navigationStore'
import { isWorkspaceRole, screenPath, workspaceScreen } from '../routing/paths'
import { chromeContent as c } from '../content/chrome'
const PublicTrackingScreen = lazyWithRetry(() => import('../screens/PublicTrackingScreen'))
const trackingLookup = lazyWithRetry(() => import('../screens/PublicOrderTrackingLookup'))
const screens = { home: lazyWithRetry(() => import('../screens/MarketingHomeScreen')), services: lazyWithRetry(() => import('../screens/MarketingServicesScreen')), subscriptions: lazyWithRetry(() => import('../screens/MarketingSubscriptionsScreen')), booking: lazyWithRetry(() => import('../screens/BookingScreen')), 'yearly-contract': lazyWithRetry(() => import('../screens/BookingScreen')), coupons: lazyWithRetry(() => import('../screens/PublicReferenceScreen')), tracking: trackingLookup, partner: lazyWithRetry(() => import('../screens/PartnerApplicationScreen')), terms: lazyWithRetry(() => import('../screens/PublicReferenceScreen')), policy: lazyWithRetry(() => import('../screens/PublicReferenceScreen')), account: lazyWithRetry(() => import('../screens/AccountScreen')), login: lazyWithRetry(() => import('../screens/LoginScreen')), 'request-admin-access': lazyWithRetry(() => import('../screens/RequestAdminAccessScreen')), about: lazyWithRetry(() => import('../screens/MarketingAboutScreen')) } as const
const workspaceScreens = {
  'customer-workspace': lazyWithRetry(() => Promise.all([
    import('../screens/WorkspaceScreen'),
    import('../styles/customer-workspace.scss'),
  ]).then(([screen]) => screen)),
  'vendor-workspace': lazyWithRetry(() => Promise.all([
    import('../screens/WorkspaceScreen'),
    import('../styles/vendor-workspace.scss'),
  ]).then(([screen]) => screen)),
  'dispatcher-workspace': lazyWithRetry(() => Promise.all([
    import('../screens/WorkspaceScreen'),
    import('../styles/workspace-core.scss'),
  ]).then(([screen]) => screen)),
  'admin-workspace': lazyWithRetry(() => Promise.all([
    import('../screens/WorkspaceScreen'),
    import('../styles/admin-workspace-route.scss'),
  ]).then(([screen]) => screen)),
} as const
const allScreens = { ...screens, ...workspaceScreens }
export function ScreenRenderer({ screen }: { screen: ScreenId }) {
	const Screen = allScreens[screen]
	const fallback = screen === 'login'
		? <LoginLoadingScreen />
		: screen.endsWith('-workspace')
			? <ScreenSkeleton workspace />
			: <ScreenSkeleton workspace={false} />
	return <Suspense fallback={fallback}><Screen key={screen} /></Suspense>
}

// Workspaces belong to one signed-in role. Anyone else is sent to the home page, or to their own workspace.
export function WorkspaceRoute() {
	const { role } = useParams()
	const user = useAuthStore((state) => state.user)
	const pathname = window.location.pathname
	const effectiveRole = pathname === '/admin' || pathname.startsWith('/admin/') ? 'admin' : role
	if (!user) {
		if (pathname === '/admin' || pathname.startsWith('/admin/')) return <Navigate to="/login" replace />
		return <Navigate to="/" replace />
	}
	if (pathname === '/admin' || pathname.startsWith('/admin/')) {
		if (!['admin', 'super_admin', 'ops', 'finance'].includes(user.role as string)) return <Navigate to="/" replace />
	}
	if (!isWorkspaceRole(effectiveRole) || (effectiveRole === 'admin' ? !['admin', 'super_admin', 'ops', 'finance'].includes(user.role as string) : effectiveRole !== user.role)) return <Navigate to={screenPath(workspaceScreen(user.role))} replace />
	return <ScreenRenderer screen={workspaceScreen(effectiveRole)} />
}

export function TrackingRoute() {
	const { token = '' } = useParams()
	if (!/^[A-Za-z0-9_-]+$/.test(token)) return <Navigate to="/" replace />
	return <Suspense fallback={<ScreenSkeleton workspace={false} />}><PublicTrackingScreen token={token} /></Suspense>
}

function LoginLoadingScreen() {
	return <section className="auth-loading-screen" role="status" aria-live="polite" aria-label={c.screenRenderer.loginLoadingLabel}><div className="auth-loading-spinner" /><p>{c.screenRenderer.loginLoadingText}</p></section>
}
