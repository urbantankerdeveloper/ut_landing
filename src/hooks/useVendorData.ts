import { useEffect, useRef, useState } from 'react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { apiFetch } from '../api/client'
import { vendorApi, type VendorAccruedEarnings, type VendorOrderMutation, type VendorOrderPage } from '../api/vendor'
import { demoDataEnabled } from '../constants/demo'
import { enqueueMutation, flushMutationQueue, queuedMutationCount } from '../services/offlineMutationQueue'
import { useRealtimeInvalidation } from './useRealtimeInvalidation'

export const vendorQueryKeys = { dashboard: ['vendor', 'dashboard'], orders: ['vendor', 'orders'], vehicles: ['vendor', 'vehicles'], drivers: ['vendor', 'drivers'], payouts: ['vendor', 'payouts'], accruedEarnings: ['vendor', 'accrued-earnings'], services: ['vendor', 'services'] } as const
const liveOptions = { enabled: !demoDataEnabled, staleTime: 30_000 }
const LOCATION_POST_INTERVAL_MS = 15_000
export function useVendorOfflineSync(enabled = true) {
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const flush = async () => {
      const count = await flushMutationQueue(
        (endpoint, init) => apiFetch(endpoint, init),
        (payload, signal) => vendorApi.registerOfflineMutation(payload, signal),
        controller.signal,
      )
      if (count && !controller.signal.aborted) window.dispatchEvent(new Event('vendor-queue-flushed'))
    }
    const handleFlushError = (error: unknown) => {
      if (!controller.signal.aborted) console.warn('Offline changes could not be synchronized.', error)
    }
    const handleOnline = () => { void flush().catch(handleFlushError) }
    const handleServiceWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type === 'urban-tanker-sync') void flush().catch(handleFlushError)
    }
    window.addEventListener('online', handleOnline)
    navigator.serviceWorker?.addEventListener('message', handleServiceWorkerMessage)
    void flush().catch(handleFlushError)
    return () => {
      controller.abort()
      window.removeEventListener('online', handleOnline)
      navigator.serviceWorker?.removeEventListener('message', handleServiceWorkerMessage)
    }
  }, [enabled])
}
export function useVendorDashboard() { return useQuery({ queryKey: vendorQueryKeys.dashboard, queryFn: vendorApi.dashboard, ...liveOptions }) }
export function useVendorOrders() { const query = useInfiniteQuery({ queryKey: vendorQueryKeys.orders, initialPageParam: 0, queryFn: ({ pageParam }) => vendorApi.orders(pageParam), getNextPageParam: (lastPage) => lastPage.nextOffset ?? undefined, ...liveOptions }); useRealtimeInvalidation(vendorQueryKeys.orders); return { ...query, data: query.data?.pages.flatMap((page) => page.rows) } }
export function useVendorVehicles() { const query = useQuery({ queryKey: vendorQueryKeys.vehicles, queryFn: vendorApi.vehicles, ...liveOptions }); useRealtimeInvalidation(vendorQueryKeys.vehicles); return query }
export function useVendorDrivers() { const query = useQuery({ queryKey: vendorQueryKeys.drivers, queryFn: vendorApi.drivers, ...liveOptions }); useRealtimeInvalidation(vendorQueryKeys.drivers); return query }
export function useUpdateVendorVehicle() { const queryClient = useQueryClient(); return useMutation({ mutationFn: ({ id, payload }: { id: string; payload: Parameters<typeof vendorApi.updateVehicle>[1] }) => vendorApi.updateVehicle(id, payload), onSuccess: () => queryClient.invalidateQueries({ queryKey: vendorQueryKeys.vehicles }) }) }
export function useCreateVendorVehicle() { const queryClient = useQueryClient(); return useMutation({ mutationFn: vendorApi.createVehicle, onSuccess: () => queryClient.invalidateQueries({ queryKey: vendorQueryKeys.vehicles }) }) }
export function useUpdateVendorDriver() { const queryClient = useQueryClient(); return useMutation({ mutationFn: ({ id, payload }: { id: string; payload: Parameters<typeof vendorApi.updateDriver>[1] }) => vendorApi.updateDriver(id, payload), onSuccess: () => queryClient.invalidateQueries({ queryKey: vendorQueryKeys.drivers }) }) }
export function useCreateVendorDriver() { const queryClient = useQueryClient(); return useMutation({ mutationFn: vendorApi.createDriver, onSuccess: () => queryClient.invalidateQueries({ queryKey: vendorQueryKeys.drivers }) }) }
export function useVendorPayouts() { const query = useQuery({ queryKey: vendorQueryKeys.payouts, queryFn: vendorApi.payouts, ...liveOptions }); useRealtimeInvalidation(vendorQueryKeys.payouts); return query }
export function useVendorAccruedEarnings(enabled = true) { const query = useQuery<VendorAccruedEarnings>({ queryKey: vendorQueryKeys.accruedEarnings, queryFn: vendorApi.accruedEarnings, ...liveOptions, enabled: enabled && !demoDataEnabled }); useRealtimeInvalidation(vendorQueryKeys.accruedEarnings); return query }
export function useRequestVendorPayout() { const queryClient = useQueryClient(); return useMutation({ mutationFn: async (payload: Parameters<typeof vendorApi.requestPayout>[0]) => { if (!navigator.onLine) { enqueueMutation({ endpoint: '/vendor/payouts/request', init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } }); return payload as Awaited<ReturnType<typeof vendorApi.requestPayout>> }; return vendorApi.requestPayout(payload) }, onSuccess: () => queryClient.invalidateQueries({ queryKey: vendorQueryKeys.payouts }) }) }
export function useVendorServices() { const query = useQuery({ queryKey: vendorQueryKeys.services, queryFn: vendorApi.services, ...liveOptions }); useRealtimeInvalidation(vendorQueryKeys.services); return query }
export function useUpdateVendorServiceAvailability() { const queryClient = useQueryClient(); return useMutation({ mutationFn: async ({ code, enabled }: { code: string; enabled: boolean }) => { if (!navigator.onLine) { enqueueMutation({ endpoint: `/vendor/services/${code}/availability`, init: { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) } }); return { code, enabled } }; return vendorApi.updateServiceAvailability(code, enabled) }, onSuccess: () => queryClient.invalidateQueries({ queryKey: vendorQueryKeys.services }) }) }
export function useCreateVendorService() { const queryClient = useQueryClient(); return useMutation({ mutationFn: vendorApi.createService, onSuccess: () => queryClient.invalidateQueries({ queryKey: vendorQueryKeys.services }) }) }
export function useVendorAttendance() { return useMutation({ mutationFn: async (payload: Parameters<typeof vendorApi.attendance>[0]) => { if (!navigator.onLine) { enqueueMutation({ endpoint: '/vendor/attendance', init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } }); return undefined }; return vendorApi.attendance(payload) } }) }
export function useVendorDeliveryVerification() { const queryClient = useQueryClient(); return useMutation({ mutationFn: ({ id, otp, proofPath }: { id: string; otp?: string; proofPath?: string }) => vendorApi.verifyDelivery(id, { otp, proofPath }), onSuccess: () => { void queryClient.invalidateQueries({ queryKey: vendorQueryKeys.orders }); void queryClient.invalidateQueries({ queryKey: vendorQueryKeys.accruedEarnings }) } }) }
export function useVendorComplaints() { return useQuery({ queryKey: ['vendor', 'complaints'], queryFn: vendorApi.complaints, ...liveOptions }) }
export function useVendorNotifications() { const query = useQuery({ queryKey: ['vendor', 'notifications'], queryFn: ({ signal }) => vendorApi.notifications(signal), ...liveOptions }); useRealtimeInvalidation(['vendor', 'notifications']); return query }
export function useCreateVendorComplaint() { const queryClient = useQueryClient(); return useMutation({ mutationFn: async (payload: Parameters<typeof vendorApi.createComplaint>[0]) => { if (!navigator.onLine) { enqueueMutation({ endpoint: '/vendor/complaints', init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } }); return payload as unknown as Awaited<ReturnType<typeof vendorApi.createComplaint>> }; return vendorApi.createComplaint(payload) }, onSuccess: () => queryClient.invalidateQueries({ queryKey: ['vendor', 'complaints'] }) }) }
export function useResolveVendorComplaint() { const queryClient = useQueryClient(); return useMutation({ mutationFn: ({ id, payload }: { id: string; payload: { status: string; resolution: string } }) => vendorApi.resolveComplaint(id, payload), onSuccess: () => queryClient.invalidateQueries({ queryKey: ['vendor', 'complaints'] }) }) }
export function useVendorDocuments() { return useQuery({ queryKey: ['vendor', 'documents'], queryFn: vendorApi.documents, ...liveOptions }) }
export function useCreateVendorDocument() { const queryClient = useQueryClient(); return useMutation({ mutationFn: async (payload: Parameters<typeof vendorApi.createDocument>[0]) => { if (!navigator.onLine) { enqueueMutation({ endpoint: '/vendor/documents', init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } }); return payload as unknown as Awaited<ReturnType<typeof vendorApi.createDocument>> }; return vendorApi.createDocument(payload) }, onSuccess: () => queryClient.invalidateQueries({ queryKey: ['vendor', 'documents'] }) }) }
export function useUpdateVendorDocument() { const queryClient = useQueryClient(); return useMutation({ mutationFn: async ({ id, payload }: { id: string; payload: Parameters<typeof vendorApi.updateDocument>[1] }) => { if (!navigator.onLine) { enqueueMutation({ endpoint: `/vendor/documents/${id}`, init: { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } }); return payload as Awaited<ReturnType<typeof vendorApi.updateDocument>> }; return vendorApi.updateDocument(id, payload) }, onSuccess: () => queryClient.invalidateQueries({ queryKey: ['vendor', 'documents'] }) }) }
export function useMarkVendorNotificationRead() { const queryClient = useQueryClient(); return useMutation({ mutationFn: vendorApi.markNotificationRead, onSuccess: () => queryClient.invalidateQueries({ queryKey: ['vendor', 'notifications'] }) }) }
export function useVendorLocation(bookingId: string | null) {
  const mutation = useMutation({ mutationFn: vendorApi.location })
  const { mutate } = mutation
  const lastPostedAt = useRef(0)
  useEffect(() => {
    if (!bookingId || demoDataEnabled || !navigator.geolocation) return
    const watchId = navigator.geolocation.watchPosition((position) => {
      const now = Date.now()
      if (now - lastPostedAt.current < LOCATION_POST_INTERVAL_MS) return
      lastPostedAt.current = now
      mutate({ bookingId, latitude: position.coords.latitude, longitude: position.coords.longitude, accuracy: position.coords.accuracy })
    }, undefined, { enableHighAccuracy: true, maximumAge: 15_000, timeout: 10_000 })
    return () => navigator.geolocation.clearWatch(watchId)
  }, [bookingId, mutate])
  return mutation
}
export function useVendorOrderMutation() {
  const queryClient = useQueryClient()
  const [queuedCount, setQueuedCount] = useState(() => queuedMutationCount())
  useEffect(() => {
    const refresh = () => { setQueuedCount(queuedMutationCount()); void queryClient.invalidateQueries({ queryKey: vendorQueryKeys.orders }) }
    window.addEventListener('vendor-queue-flushed', refresh)
    return () => window.removeEventListener('vendor-queue-flushed', refresh)
  }, [queryClient])
  const mutation = useMutation({
    mutationFn: (payload: VendorOrderMutation) => vendorApi.mutateOrder(payload),
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: vendorQueryKeys.orders })
      const previous = queryClient.getQueryData<InfiniteData<VendorOrderPage, number>>(vendorQueryKeys.orders)
      queryClient.setQueryData<InfiniteData<VendorOrderPage, number>>(vendorQueryKeys.orders, (data) => data ? {
        ...data,
        pages: data.pages.map((page) => ({ ...page, rows: page.rows.map((order) => order.id === payload.orderId ? { ...order, status: payload.status ?? order.status } : order) })),
      } : data)
      return { previous }
    },
    onError: (_error, _payload, context) => queryClient.setQueryData(vendorQueryKeys.orders, context?.previous),
    onSettled: async () => {
      queryClient.setQueryData<InfiniteData<VendorOrderPage, number>>(vendorQueryKeys.orders, (data) => data ? { ...data, pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) } : data)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: vendorQueryKeys.orders }),
        queryClient.invalidateQueries({ queryKey: vendorQueryKeys.accruedEarnings }),
      ])
    },
  })
  function mutate(payload: VendorOrderMutation, options?: Parameters<typeof mutation.mutate>[1]) {
    if (!navigator.onLine) { enqueueMutation({ endpoint: `/vendor/orders/${payload.orderId}/transition`, init: { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } }); setQueuedCount(queuedMutationCount()); return }
    mutation.mutate(payload, options)
  }
  return { ...mutation, mutate, queuedCount }
}
