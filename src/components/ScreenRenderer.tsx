import { Suspense } from 'react'
import { Navigate, useLocation, useParams } from 'react-router'
import { lazyWithRetry } from '../utils/lazyWithRetry'
import { ScreenSkeleton } from './ScreenSkeleton'
import { useAuthStore } from '../stores/authStore'
import type { ScreenId } from '../stores/navigationStore'
import { roleFromPath, screenPath, workspaceScreen } from '../routing/paths'
import { chromeContent as c } from '../content/chrome'
const CustomerTrackingPage = lazyWithRetry(() => import('../screens/CustomerTrackingPage'))
const screens = { home: lazyWithRetry(() => import('../screens/MarketingHomeScreen')), services: lazyWithRetry(() => import('../screens/MarketingServicesScreen')), subscriptions: lazyWithRetry(() => import('../screens/MarketingSubscriptionsScreen')), booking: lazyWithRetry(() => import('../screens/BookingScreen')), 'yearly-contract': lazyWithRetry(() => import('../screens/BookingScreen')), coupons: lazyWithRetry(() => import('../screens/PublicReferenceScreen')), tracking: lazyWithRetry(() => import('../screens/PublicReferenceScreen')), partner: lazyWithRetry(() => import('../screens/PartnerApplicationScreen')), terms: lazyWithRetry(() => import('../screens/PublicReferenceScreen')), policy: lazyWithRetry(() => import('../screens/PublicReferenceScreen')), account: lazyWithRetry(() => import('../screens/AccountScreen')), login: lazyWithRetry(() => import('../screens/LoginScreen')), 'request-admin-access': lazyWithRetry(() => import('../screens/RequestAdminAccessScreen')), about: lazyWithRetry(() => import('../screens/MarketingAboutScreen')) } as const
const workspaceScreens = { 'customer-workspace': lazyWithRetry(() => import('../screens/WorkspaceScreen')), 'vendor-workspace': lazyWithRetry(() => import('../screens/WorkspaceScreen')), 'dispatcher-workspace': lazyWithRetry(() => import('../screens/WorkspaceScreen')), 'admin-workspace': lazyWithRetry(() => import('../screens/WorkspaceScreen')), 'deliveryPartner-workspace': lazyWithRetry(() => import('../screens/WorkspaceScreen')) } as const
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
	const location = useLocation()
	const user = useAuthStore((state) => state.user)
	if (!user) return <Navigate to="/login" replace state={{ from: location }} />
	const pathRole = roleFromPath(location.pathname)
	if (!role || !pathRole || pathRole !== user.role) return <Navigate to={screenPath(workspaceScreen(user.role))} replace />
	return <ScreenRenderer screen={workspaceScreen(pathRole)} />
}

export function TrackingRoute() {
	const { token: bookingId = '' } = useParams()
	const location = useLocation()
	const user = useAuthStore((state) => state.user)
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId)) return <Navigate to="/" replace />
	if (!user) return <Navigate to="/login" replace state={{ from: location }} />
	if (user.role !== 'customer') return <Navigate to={screenPath(workspaceScreen(user.role))} replace />
	return <Suspense fallback={<ScreenSkeleton workspace={false} />}><CustomerTrackingPage bookingId={bookingId} /></Suspense>
}

function LoginLoadingScreen() {
	return <section className="auth-loading-screen" role="status" aria-live="polite" aria-label={c.screenRenderer.loginLoadingLabel}><div className="auth-loading-spinner" /><p>{c.screenRenderer.loginLoadingText}</p></section>
}
