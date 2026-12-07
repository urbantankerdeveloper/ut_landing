import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import { useEffect, type PropsWithChildren } from 'react'
import { customerApi } from '../api/customer'
import { vendorApi } from '../api/vendor'
import { configApi } from '../api/config'
import { ToastHost } from '../components/ToastHost'
import { SOCKET_URL } from '../lib/apiBase'
import { SOCKET_RECONNECTED, subscribeToRealtime } from '../services/realtime'
import { useAuthStore } from '../stores/authStore'
import { useRealtimeNotificationStore } from '../stores/realtimeNotificationStore'
import { describeError, dismissNotice, notifyError, notifyInfo, notifySticky, notifySuccess } from '../utils/notify'
import { playNewOrderAlert } from '../utils/newOrderAlert'
import { getRealtimeNotice, unreadNotificationIdsSince } from '../utils/realtimeNotifications'
import { useVendorOrderRequestStore } from '../stores/vendorOrderRequestStore'
import { realtimeContent } from '../content/realtime'
import type { ToastAction } from '../stores/toastStore'
import type { WorkspaceRole } from '../stores/navigationStore'
import { queryClient } from './queryClient'
import { authApi } from '../api/auth'
import { ApiError } from '../api/client'
import { performSignOutCleanup } from '../services/signOutCleanup'
import { trackEvent } from '../services/analytics'

function useGlobalErrorToasts() {
  useEffect(() => {
    const onError = (event: ErrorEvent) => {
      trackEvent('client_runtime_error')
      notifyError(describeError(event.error))
    }
    const onRejection = (event: PromiseRejectionEvent) => {
      trackEvent('client_unhandled_rejection')
      notifyError(describeError(event.reason))
    }
    const onPolicyViolation = () => trackEvent('client_security_policy_violation')
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
    window.addEventListener('securitypolicyviolation', onPolicyViolation)
    return () => {
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onRejection)
      window.removeEventListener('securitypolicyviolation', onPolicyViolation)
    }
  }, [])
}

function useGlobalRealtimeNotices() {
  const accessToken = useAuthStore((state) => state.accessToken)
  const role = useAuthStore((state) => state.user?.role ?? null)
  const hasHydrated = useAuthStore((state) => state.hasHydrated)
  useEffect(() => {
    if (!hasHydrated || !accessToken || (role !== 'customer' && role !== 'vendor')) return
    const controller = new AbortController()
    const unsubscribe = subscribeToRealtime(SOCKET_URL, (message) => {
      if (message.type === SOCKET_RECONNECTED) {
        const since = Number((message.payload as { since?: unknown } | null)?.since)
        void reconcileMissedNotifications(role, since, controller.signal)
        return
      }
      const notice = getRealtimeNotice(role, message)
      if (!notice) return
      useRealtimeNotificationStore.getState().recordFact(notice.key)
      if (notice.closesKey) dismissNotice(notice.closesKey)
      if (notice.offer) notifySticky(notice.key, notice.message, offerActions(notice.offer.bookingId))
      else if (notice.tone === 'success') notifySuccess(notice.message)
      else notifyInfo(notice.message)
      if (notice.newOrder) playNewOrderAlert()
    })
    return () => {
      controller.abort()
      unsubscribe()
    }
  }, [accessToken, hasHydrated, role])
}

// Accept and Reject on a new-order toast run the same actions as the operations panel, which handles the dialog and the reason prompt.
function offerActions(bookingId: string): ToastAction[] {
  return [
    { label: realtimeContent.vendor.acceptOffer, onSelect: () => useVendorOrderRequestStore.getState().requestOrder(bookingId, 'assign') },
    { label: realtimeContent.vendor.rejectOffer, variant: 'quiet', onSelect: () => useVendorOrderRequestStore.getState().requestOrder(bookingId, 'reject') },
  ]
}

// Events sent while the socket was down are never delivered, so the unread count is rebuilt from the server's list.
// apiFetch already reports request failures, so a failed refetch is ignored here.
async function reconcileMissedNotifications(role: WorkspaceRole, since: number, signal: AbortSignal) {
  if (!Number.isFinite(since)) return
  try {
    const rows = role === 'customer' ? await customerApi.notifications(signal) : await vendorApi.notifications(signal)
    if (signal.aborted) return
    useRealtimeNotificationStore.getState().recordMissed(unreadNotificationIdsSince(rows as { id: string; created_at: string; read_at?: string | null }[], since))
  } catch {
    return
  }
}

function ToastLayer() {
  useGlobalErrorToasts()
  useGlobalRealtimeNotices()
  return <ToastHost />
}

function RestorePersistedAuth() {
  const hasHydrated = useAuthStore((state) => state.hasHydrated)
  const user = useAuthStore((state) => state.user)
  const userHint = useAuthStore((state) => state.userHint)
  const setUser = useAuthStore((state) => state.setUser)
  const signIn = useAuthStore((state) => state.signIn)
  const setAccessToken = useAuthStore((state) => state.setAccessToken)
  const setProfileRestoring = useAuthStore((state) => state.setProfileRestoring)

  useEffect(() => {
    if (!hasHydrated || user || !userHint) return
    const controller = new AbortController()
    setProfileRestoring(true)
    void authApi.refresh(controller.signal).then((response) => {
      if (controller.signal.aborted) return
      if (!response.user || response.user.role !== userHint.role || (userHint.id && response.user.id !== userHint.id)) {
        void performSignOutCleanup()
        return
      }
      const token = response.accessToken ?? response.token
      if (token) signIn(response.user, token)
      else {
        setUser(response.user)
        setAccessToken(null)
        setProfileRestoring(false)
      }
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      setProfileRestoring(false)
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        void performSignOutCleanup()
        return
      }
      notifyError('Your session could not be restored. Please try again.')
    })
    return () => controller.abort()
  }, [hasHydrated, setAccessToken, setProfileRestoring, setUser, signIn, user, userHint])
  return null
}

function RuntimeConfiguration() {
  useQuery({
    queryKey: ['config', 'flags'],
    queryFn: ({ signal }) => configApi.featureFlags(signal),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
    retry: false,
  })
  return null
}

export function AppProviders({ children }: PropsWithChildren) {
  return <QueryClientProvider client={queryClient}>
    <RestorePersistedAuth />
    <RuntimeConfiguration />
    {children}
    <ToastLayer />
  </QueryClientProvider>
}
