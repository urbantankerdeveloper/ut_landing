import { queryClient } from '../providers/queryClient'
import { clearOfflineQueue } from './offlineMutationQueue'
import { useAuthStore } from '../stores/authStore'
import { useRealtimeNotificationStore } from '../stores/realtimeNotificationStore'
import { useRealtimeStore } from '../stores/realtimeStore'
import { useVendorOrderRequestStore } from '../stores/vendorOrderRequestStore'
import { BOOKING_DRAFT_KEY, REPEAT_BOOKING_KEY } from '../constants/bookingDraft'

const AUTH_STORAGE_KEY = 'urban-tanker-auth'

export async function performSignOutCleanup() {
  queryClient.clear()
  useRealtimeNotificationStore.getState().clear()
  useRealtimeStore.getState().setConnected(false)
  useVendorOrderRequestStore.getState().clearRequest()

  let queueCleanupError: unknown
  try {
    await clearOfflineQueue()
  } catch (error) {
    queueCleanupError = error
  }

  useAuthStore.getState().signOut()
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.removeItem(AUTH_STORAGE_KEY)
    sessionStorage.removeItem(BOOKING_DRAFT_KEY)
    sessionStorage.removeItem(REPEAT_BOOKING_KEY)
  }

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    const message = { type: 'urban-tanker-clear-public-cache' }
    navigator.serviceWorker.controller?.postMessage(message)
    void navigator.serviceWorker.getRegistration().then((registration) => {
      registration?.active?.postMessage(message)
    }).catch(() => console.warn('The public service-worker cache could not be cleared after sign-out.'))
  }

  if (queueCleanupError) {
    console.error('Offline changes could not be fully cleared during sign-out.', queueCleanupError)
  }
}
