import { apiFetch } from './client'

export type VendorOrderStatus = 'Available' | 'Assigned' | 'Accepted' | 'En route' | 'Arrived' | 'Delivered' | 'Rejected' | 'Unavailable'
export type VendorOrder = { id: string; reference?: string; service: string; serviceDetails?: { service: string; capacity?: string; waterType?: string; tankerCount?: string; details?: string; deliveryDate?: string; location?: string }[]; items?: { id: string; service_type_id?: string; service_type_name?: string; service_type?: { name?: string }; status?: string; price_paise?: number; service_details?: Record<string, unknown> }[]; orderItems?: { id: string; serviceId?: string; serviceName?: string; status?: string; amountPaise?: number; details?: Record<string, unknown> }[]; fulfilments?: { id: string; status?: string; item_ids?: string[]; vendor_name?: string }[]; offerId?: string; fulfilmentId?: string; itemIds?: string[]; location: string; latitude?: number | null; longitude?: number | null; distance?: number | null; statusMessage?: string; amount: string; status: VendorOrderStatus; vehicle?: string; driver?: string; scheduledFor?: string; createdAt?: string }
export type MultiServiceOffer = { id: string; order_id: string; item_ids: string[]; is_bundle: boolean; expires_at: string; order?: { reference?: string; total_paise?: number }; items: Array<{ id: string; location?: string; scheduled_for?: string; locked_price_paise?: number; service_details?: Record<string, unknown>; service_types?: { code?: string; name?: string } }> }
export type MultiServiceFulfilment = { id: string; order_id: string; reference: string; status: string; latitude?: number | null; longitude?: number | null; orders?: { reference?: string }; order_fulfilment_items?: Array<{ order_items?: { id?: string; location?: string; scheduled_for?: string; locked_price_paise?: number; service_details?: Record<string, unknown>; service_types?: { code?: string; name?: string } } }> }
export type VendorDashboard = { orders: VendorOrder[]; vehicles: VendorVehicle[]; drivers: VendorDriver[] }
export type VendorProfileLocation = { id: string; business_name: string; service_zone: string; latitude: number | null; longitude: number | null }
export type VendorOrderPage = { rows: VendorOrder[]; nextOffset: number | null }
export type VendorAccruedEarnings = { shareRate: number; totalAmountPaise: number; totalCount: number; rows: { id: string; reference: string; serviceCode: string; amountPaise: number; deliveredAt: string }[] }
export type VendorVehicle = { id: string; registration_number: string; capacity_litres?: number; is_active: boolean; verification: string }
export type VendorDriver = { id: string; name: string; mobile_e164: string; licence_number?: string; is_active: boolean; verification: string; latitude?: number | null; longitude?: number | null }
export type VendorComplaint = { id: string; subject: string; booking_id?: string; status: string; message: string; created_at: string }
export type VendorNotification = { id: string; title: string; detail?: string; event_type?: string; read_at?: string; created_at: string }
export type VendorDocument = { id: string; owner_type: string; owner_id: string; document_type: string; object_key: string; expires_on?: string; verification: string; created_at: string }
export type VendorOrderMutation = { orderId: string; action: 'accept' | 'reject' | 'status' | 'assign'; status?: VendorOrderStatus; reason?: string; vehicleId?: string; driverId?: string }
export type VendorOfflineMutation = { id: string; endpoint?: string; conflict_status: 'queued' | 'processing' | 'conflict' | 'applied' | 'discarded'; client_version: number; last_error?: string; created_at: string }

export const vendorApi = {
  profile: () => apiFetch<VendorProfileLocation>('/vendor/profile'),
  updateProfileLocation: (payload: { latitude: number; longitude: number }) => apiFetch<VendorProfileLocation>('/vendor/profile/location', { method: 'PATCH', body: JSON.stringify(payload) }),
  dashboard: () => apiFetch<VendorDashboard>('/vendor/dashboard'),
  orders: async (offset = 0) => {
    const path = offset === 0 ? '/vendor/orders' : `/vendor/orders?offset=${offset}&pageSize=100`
    const response = await apiFetch<VendorOrderPage | VendorOrder[]>(path)
    return Array.isArray(response) ? { rows: response, nextOffset: null } : response
  },
  multiServiceOffers: () => apiFetch<MultiServiceOffer[]>('/vendor/multi-service-orders/offers'),
  acceptMultiServiceOffer: (offerId: string) => apiFetch<{ accepted: boolean; idempotent: boolean; orderId: string }>(`/vendor/multi-service-orders/offers/${offerId}/accept`, { method: 'POST' }),
  rejectMultiServiceOffer: (offerId: string) => apiFetch<unknown>(`/vendor/multi-service-orders/offers/${offerId}/reject`, { method: 'POST' }),
  multiServiceFulfilments: () => apiFetch<MultiServiceFulfilment[]>('/vendor/multi-service-fulfilments'),
  transitionMultiServiceFulfilment: (id: string, status: 'en_route' | 'arrived') => apiFetch<unknown>(`/vendor/multi-service-fulfilments/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  updateMultiServiceFulfilmentLocation: (id: string, payload: { latitude: number; longitude: number }) => apiFetch<unknown>(`/vendor/multi-service-fulfilments/${id}/location`, { method: 'POST', body: JSON.stringify(payload) }),
  dropMultiServiceFulfilment: (id: string) => apiFetch<unknown>(`/vendor/multi-service-fulfilments/${id}/drop`, { method: 'POST' }),
  verifyMultiServiceFulfilmentDelivery: (id: string, otp: string) => apiFetch<unknown>(`/vendor/multi-service-fulfilments/${id}/delivery/verify`, { method: 'POST', body: JSON.stringify({ otp }) }),
  mutateOrder: (payload: VendorOrderMutation) => apiFetch<VendorOrder>(`/vendor/orders/${payload.orderId}/transition`, { method: 'PATCH', body: JSON.stringify(payload) }),
  vehicles: () => apiFetch<VendorVehicle[]>('/vendor/vehicles'),
  drivers: () => apiFetch<VendorDriver[]>('/vendor/drivers'),
  updateVehicle: (id: string, payload: { registrationNumber?: string; capacityLitres?: number; isActive?: boolean }) => apiFetch<VendorVehicle>(`/vendor/vehicles/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  createVehicle: (payload: { registrationNumber: string; capacityLitres: number; isActive?: boolean }) => apiFetch<VendorVehicle>('/vendor/vehicles', { method: 'POST', body: JSON.stringify(payload) }),
  updateDriver: (id: string, payload: { name?: string; mobileE164?: string; licenceNumber?: string; isActive?: boolean; latitude?: number; longitude?: number }) => apiFetch<VendorDriver>(`/vendor/drivers/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  createDriver: (payload: { name: string; mobileE164: string; licenceNumber: string; email?: string; isActive?: boolean; latitude?: number; longitude?: number }) => apiFetch<VendorDriver>('/vendor/drivers', { method: 'POST', body: JSON.stringify(payload) }),
  attendance: (payload: { driverId: string; status: string; date: string }) => apiFetch<void>('/vendor/attendance', { method: 'POST', body: JSON.stringify(payload) }),
  location: (payload: { bookingId: string; latitude: number; longitude: number; accuracy?: number }) => apiFetch<unknown>('/vendor/location', { method: 'POST', body: JSON.stringify(payload) }),
  payouts: () => apiFetch<unknown[]>('/vendor/payouts'),
  accruedEarnings: () => apiFetch<VendorAccruedEarnings>('/vendor/earnings/accrued'),
  services: () => apiFetch<unknown[]>('/vendor/services'),
  createService: (payload: { code: string; name: string; description?: string; basePricePaise: number }) => apiFetch<unknown>('/vendor/services', { method: 'POST', body: JSON.stringify(payload) }),
  updateServiceAvailability: (code: string, enabled: boolean) => apiFetch<unknown>(`/vendor/services/${code}/availability`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
  complaints: () => apiFetch<VendorComplaint[]>('/vendor/complaints'),
  createComplaint: (payload: { subject: string; bookingId: string; message: string }) => apiFetch<VendorComplaint>('/vendor/complaints', { method: 'POST', body: JSON.stringify(payload) }),
  resolveComplaint: (id: string, payload: { status: string; resolution: string }) => apiFetch<VendorComplaint>(`/vendor/complaints/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  documents: () => apiFetch<VendorDocument[]>('/vendor/documents'),
  createDocument: (payload: { documentType: string; objectKey: string; expiresOn?: string }) => apiFetch<VendorDocument>('/vendor/documents', { method: 'POST', body: JSON.stringify(payload) }),
  updateDocument: (id: string, payload: { expiresOn?: string; verification?: 'pending' | 'approved' | 'rejected' }) => apiFetch<VendorDocument>(`/vendor/documents/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  requestPayout: (payload: { amount: number; periodStart?: string; periodEnd?: string }) => apiFetch<unknown>('/vendor/payouts/request', { method: 'POST', body: JSON.stringify(payload) }),
  notifications: (signal?: AbortSignal) => apiFetch<VendorNotification[]>('/vendor/notifications', { signal }),
  markNotificationRead: (id: string) => apiFetch<unknown>(`/vendor/notifications/${id}/read`, { method: 'PATCH' }),
  verifyDelivery: async (id: string, payload: { otp?: string; proofPath?: string }) => { const result = await apiFetch<VendorOrder>(`/vendor/orders/${id}/delivery/verify`, { method: 'POST', body: JSON.stringify(payload) }); await apiFetch<void>(`/vendor/orders/${id}/delivery/realtime`, { method: 'POST' }); return result },
  offlineMutations: (signal?: AbortSignal) => apiFetch<VendorOfflineMutation[]>('/vendor/offline-mutations', { signal }),
  registerOfflineMutation: (payload: { mutationType: string; entityType: string; entityId?: string; payload: Record<string, unknown>; clientVersion: number }, signal?: AbortSignal) => apiFetch<{ id: string }>('/vendor/offline-mutations', { method: 'POST', body: JSON.stringify(payload), signal }),
  retryOfflineMutation: (id: string) => apiFetch<VendorOfflineMutation>(`/vendor/offline-mutations/${id}/retry`, { method: 'POST' }),
  discardOfflineMutation: (id: string) => apiFetch<void>(`/vendor/offline-mutations/${id}`, { method: 'DELETE' }),
}
