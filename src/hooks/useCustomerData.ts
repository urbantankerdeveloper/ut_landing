import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { customerApi, type CreateBookingPayload, type CreateSupportRequestPayload, type CustomerProfile } from '../api/customer'
import { customerDemoDataEnabled } from '../constants/demo'
import { updateStoredUserProfile } from '../stores/authStore'
import { useRealtimeInvalidation } from './useRealtimeInvalidation'
import { useRealtimeConnected } from '../stores/realtimeStore'
import { loadRazorpayWidget } from '../utils/razorpayCheckout'
import { authenticatedTrackingRefetchInterval } from '../utils/trackingCadence'

const customerQueryOptions = { enabled: !customerDemoDataEnabled, staleTime: 60_000 }
export const customerQueryKeys = { bookings: ['customer', 'bookings'], addresses: ['customer', 'addresses'], subscriptions: ['customer', 'subscriptions'], invoices: ['customer', 'invoices'], support: ['customer', 'support'], profile: ['customer', 'profile'], wallet: ['customer', 'wallet'], contracts: ['customer', 'contracts'], offers: ['customer', 'offers'], membershipPlans: ['customer', 'membership-plans'], membership: ['customer', 'membership'], notifications: ['customer', 'notifications'], paymentReceipt: (bookingId: string) => ['customer', 'payments', bookingId] as const, tracking: (orderId: string) => ['customer', 'tracking', orderId] } as const

export function useCustomerBookings() { const query = useInfiniteQuery({ queryKey: customerQueryKeys.bookings, initialPageParam: 0, queryFn: ({ pageParam }) => customerApi.bookings(pageParam), getNextPageParam: (lastPage) => lastPage.nextOffset ?? undefined, ...customerQueryOptions }); useRealtimeInvalidation(customerQueryKeys.bookings); return { ...query, data: query.data?.pages.flatMap((page) => page.rows) } }
export function useCustomerPhoneVerification(enabled: boolean) { return useQuery({ queryKey: ['customer', 'phone-verification'], queryFn: customerApi.phoneVerification, enabled: enabled && !customerDemoDataEnabled, staleTime: 60_000 }) }
export function useCustomerUsage() { return useQuery({ queryKey: ['customer', 'usage'], queryFn: customerApi.usage, ...customerQueryOptions }) }
export function useCustomerServices() { return useQuery({ queryKey: ['customer', 'services'], queryFn: customerApi.services, ...customerQueryOptions }) }
export function useCustomerPricing(signedIn = false) { return useQuery({ queryKey: ['customer', 'pricing', signedIn], queryFn: signedIn ? customerApi.pricingForCustomer : customerApi.pricing, staleTime: 5 * 60_000 }) }
export function useCustomerAddresses(enabled = true) { return useQuery({ queryKey: customerQueryKeys.addresses, queryFn: customerApi.addresses, ...customerQueryOptions, enabled: enabled && !customerDemoDataEnabled }) }
export function useCreateCustomerAddress() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (payload: Parameters<typeof customerApi.createAddress>[0]) => customerApi.createAddress(payload), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.addresses }) }) }
export function useDeleteCustomerAddress() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (id: string) => customerApi.deleteAddress(id), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.addresses }) }) }
export function useCustomerSubscriptions() { const query = useQuery({ queryKey: customerQueryKeys.subscriptions, queryFn: customerApi.subscriptions, ...customerQueryOptions }); useRealtimeInvalidation(customerQueryKeys.subscriptions); return query }
export function useCustomerInvoices() { const query = useQuery({ queryKey: customerQueryKeys.invoices, queryFn: customerApi.invoices, ...customerQueryOptions }); useRealtimeInvalidation(customerQueryKeys.invoices); return query }
export function useCustomerTracking(orderId: string | null) {
  const realtimeConnected = useRealtimeConnected()
  useRealtimeInvalidation(['customer', 'tracking'])
  return useQuery({ queryKey: orderId ? customerQueryKeys.tracking(orderId) : ['customer', 'tracking', 'empty'], queryFn: () => customerApi.tracking(orderId as string), enabled: Boolean(orderId) && !customerDemoDataEnabled, staleTime: 10_000, refetchOnWindowFocus: true, refetchInterval: authenticatedTrackingRefetchInterval(realtimeConnected), refetchIntervalInBackground: false })
}
export function useCustomerDeliveryOtp() { return useMutation({ mutationFn: (orderId: string) => customerApi.requestDeliveryOtp(orderId) }) }
export function useCustomerSupportRequests() { return useQuery({ queryKey: customerQueryKeys.support, queryFn: customerApi.support, ...customerQueryOptions }) }
export function useCustomerProfile() { const query = useQuery({ queryKey: customerQueryKeys.profile, queryFn: ({ signal }) => customerApi.profile(signal), ...customerQueryOptions }); useRealtimeInvalidation(customerQueryKeys.profile); return query }
export function useCustomerWallet() { return useQuery({ queryKey: customerQueryKeys.wallet, queryFn: customerApi.wallet, ...customerQueryOptions }) }
export function useCustomerContracts() { return useQuery({ queryKey: customerQueryKeys.contracts, queryFn: customerApi.contracts, ...customerQueryOptions }) }
export function useCreateCustomerContract() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (payload: Parameters<typeof customerApi.createContract>[0]) => customerApi.createContract(payload), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.contracts }) }) }
export function useCustomerOffers() { return useQuery({ queryKey: customerQueryKeys.offers, queryFn: customerApi.offers, ...customerQueryOptions }) }
export function useMembershipPlans() { return useQuery({ queryKey: customerQueryKeys.membershipPlans, queryFn: customerApi.membershipPlans, ...customerQueryOptions }) }
export function useCustomerMembership() { return useQuery({ queryKey: customerQueryKeys.membership, queryFn: customerApi.membership, ...customerQueryOptions }) }
export function useRequestMembership() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (planId: string) => customerApi.requestMembership(planId), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.membership }) }) }
export function useUpdateMembership() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (status: 'active' | 'paused' | 'cancelled') => customerApi.updateMembership(status), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.membership }) }) }
export function useCustomerPushSubscription() { return useMutation({ mutationFn: async (enabled: boolean) => { if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) throw new Error('Browser push is not supported'); const registration = await navigator.serviceWorker.ready; if (!enabled) { const current = await registration.pushManager.getSubscription(); if (current) { await customerApi.removePushSubscription(current.endpoint); await current.unsubscribe() }; return false }; const permission = await Notification.requestPermission(); if (permission !== 'granted') throw new Error('Notification permission was not granted'); const key = import.meta.env.VITE_VAPID_PUBLIC_KEY; if (!key) throw new Error('Push notifications are not configured'); const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (character) => character.charCodeAt(0)) }); await customerApi.savePushSubscription(subscription.toJSON()); return true } }) }
export function useCustomerNotifications() { const query = useQuery({ queryKey: customerQueryKeys.notifications, queryFn: ({ signal }) => customerApi.notifications(signal), ...customerQueryOptions }); useRealtimeInvalidation(customerQueryKeys.notifications); return query }

export function useCreateCustomerBooking() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (payload: CreateBookingPayload) => customerApi.createBooking(payload), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.bookings }) }) }
export function useCreateMultiServiceOrder() { const queryClient = useQueryClient(); return useMutation({ mutationFn: customerApi.createMultiServiceOrder, onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.bookings }) }) }
export function useCreatePaymentOrder() { return useMutation({ mutationFn: (payload: { amount: number; bookingId: string }) => customerApi.createPaymentOrder(payload) }) }
export function useVerifyPayment() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (payload: { orderId: string; paymentId: string; signature: string }) => customerApi.verifyPayment(payload), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.bookings }) }) }
export function useCreateSupportRequest() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (payload: CreateSupportRequestPayload) => customerApi.createSupportRequest(payload), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.support }) }) }
export function useUpdateCustomerProfile() { const queryClient = useQueryClient(); return useMutation({ mutationFn: customerApi.updateProfile, onSuccess: (profile) => { queryClient.setQueryData(customerQueryKeys.profile, profile); updateStoredUserProfile(profile) } }) }
export function useUpdateCustomerTrackingConsent() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: customerApi.updateTrackingMessageConsent,
    onSuccess: ({ whatsappTrackingOptIn }) => queryClient.setQueryData<CustomerProfile>(
      customerQueryKeys.profile,
      (profile) => profile ? { ...profile, whatsappTrackingOptIn } : profile,
    ),
  })
}
export function useCustomerReschedule() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (payload: { orderId: string; scheduledFor: string }) => customerApi.rescheduleBooking(payload.orderId, payload.scheduledFor), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.bookings }) }) }
export function useCustomerCancel() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (orderId: string) => customerApi.cancelBooking(orderId), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.bookings }) }) }
export function useCustomerRating() { return useMutation({ mutationFn: (payload: { orderId: string; rating: number; review?: string }) => customerApi.rateBooking(payload.orderId, payload.rating, payload.review) }) }
export function useWalletTopUp() { const queryClient = useQueryClient(); return useMutation({ mutationFn: async (amount: number) => { const order = await customerApi.createWalletTopUpOrder(amount); const Razorpay = await loadRazorpayWidget(); return new Promise<{ verified: boolean; transactionId: string }>((resolve, reject) => { let settled = false; const finish = (callback: () => void) => { if (settled) return; settled = true; callback() }; const checkout = new Razorpay({ key: order.keyId, amount: order.amount, currency: order.currency, name: 'Urban Tanker', order_id: order.id, handler: async (result: { razorpay_payment_id: string; razorpay_signature: string }) => { try { const verified = await customerApi.verifyWalletTopUp({ orderId: order.id, paymentId: result.razorpay_payment_id, signature: result.razorpay_signature }); finish(() => resolve(verified)) } catch (error) { finish(() => reject(error)) } }, modal: { ondismiss: () => finish(() => reject(new Error('Payment cancelled'))) } }); checkout.open() }) }, onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.wallet }) }) }
export function useSubscriptionStatus() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (payload: { id: string; status: 'active' | 'paused' | 'cancelled' }) => customerApi.updateSubscription(payload.id, payload.status), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.subscriptions }) }) }
export function useMarkNotificationRead() { const queryClient = useQueryClient(); return useMutation({ mutationFn: (id: string) => customerApi.markNotificationRead(id), onSuccess: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.notifications }) }) }
