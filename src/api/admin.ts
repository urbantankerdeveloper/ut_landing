import { apiFetch } from './client'
import { API_URL } from '../lib/apiBase'

export type AdminOrder = { id: string; reference?: string; service: string; vendor?: string; location: string; status: string; amount: number }
export type AdminDispatchSettings = { manualAssignmentModeEnabled: boolean }
export type AdminVendor = { id: string; business_name?: string; name?: string; status?: string; verification?: string; is_online?: boolean; phone_e164?: string | null; service_zone?: string | null; latitude?: number | null; longitude?: number | null; rating?: number; email?: string; owner_profile_id?: string; account_only?: boolean }
export type AdminResource = { id: string; name?: string; status?: string; verification?: string; latitude?: number | null; longitude?: number | null }
export type AdminCustomer = { id: string; full_name: string; phone_e164?: string; role: string; created_at: string }
export type AdminReportRequest = { type: 'orders' | 'vendors' | 'revenue'; from: string; to: string; status?: string; service?: string; customerType?: 'registered' | 'guest' }
export type AdminReportResponse = { type: AdminReportRequest['type']; rows: unknown[]; generatedAt: string; total: number }
export type AdminCoupon = { id: string; code: string; label: string; discount: string; expires: string; active: boolean }
export type AdminService = { id: string; code: string; name: string; description?: string; base_price_paise: number; is_active: boolean; config?: { effectiveFrom?: string; effectiveTo?: string; capacityOptions?: string[]; detailOptions?: string[]; waterTypeOptions?: string[]; tankerCountOptions?: string[]; optionSurchargesPaise?: Record<string, Record<string, number>> } }
export type AdminServicePricingHistory = { id: string; service_id: string; service_code: string; changed_by: string | null; changed_by_name: string | null; action: 'created' | 'updated'; old_base_price_paise: number | null; new_base_price_paise: number; old_config: Record<string, unknown> | null; new_config: Record<string, unknown>; created_at: string }
export type AdminProgramRecord = { id: string; status: string; created_at: string; [key: string]: unknown }
export type AdminEnquiryHistoryRecord = {
  id: string
  action: 'submitted' | 'updated'
  actor_type: string
  old_status: string | null
  new_status: string | null
  response: string | null
  created_at: string
}
export type AdminSystemHealth = { ok: boolean; migrations: Array<{ table: string; applied: boolean; error?: string }>; configuration: Record<string, boolean>; checkedAt: string }
export type AdminNotification = { id: string; title: string; event_type: string; payload?: { detail?: string; bookingId?: string; reference?: string; status?: string }; read_at?: string; created_at: string }
export type AdminBookingNotification = {
  id: string
  booking_id: string
  event_type:
    | 'booking.confirmed'
    | 'booking.partner_assigned'
    | 'booking.dispatched'
    | 'booking.cancelled'
    | 'booking.reassigned'
    | 'booking.rescheduled'
    | 'partner.rejected'
    | 'booking.unassigned'
    | 'trip.breakdown'
    | 'trip.access_issue'
    | 'booking.delivered'
    | 'payment.failed'
    | 'refund.updated'
  channel: 'email' | 'whatsapp'
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'permanent_failed' | 'cancelled'
  attempts: number
  next_attempt_at: string
  provider_message_id: string | null
  provider_status: string | null
  last_error: string | null
  sent_at: string | null
  delivered_at: string | null
  failed_at: string | null
  recipient_label: string
  created_at: string
  updated_at: string
}
export type AdminSmsTemplate = { templateKey: string; body: string; variables: string[]; isActive: boolean; msg91TemplateId: string | null; updatedAt: string; isBuiltIn: boolean; allowedVariables: string[] | null }
export type AdminEmailTemplate = { templateKey: string; subject: string; body: string; variables: string[]; isActive: boolean; updatedAt: string; allowedVariables: string[] }
export type AdminWhatsAppTemplate = {
  templateKey: string
  body: string
  variables: string[]
  isActive: boolean
  updatedAt: string
  campaignName: string | null
  isBuiltIn: boolean
  allowedVariables: string[] | null
  requiredVariables: string[]
  canDeactivate: boolean
  provider: 'combirds-whatsapp'
  bodyUsedByProvider: false
  providerNote: string
}
export type AdminAnalyticsSummary = { days: number; from: string; to: string; total: number; byEvent: Record<string, number>; funnel: { login: number; bookingStarted: number; bookingCreated: number; vendorAccepted: number; delivered: number; rates: Record<string, number> } }
export type AdminDashboardSummary = {
  activeOrdersByStatus: Record<string, number>
  todayRevenuePaise: number
  pendingPartnerApplications: number
  onlineVendors: number
  activeDrivers: number
  openOrderAlerts: number
  failedPayments: number
  stuckOrders: number
  generatedAt: string
}
export type AdminAreaAvailability = {
  area: string
  onlineVendors: number
  activeVehicles: number
  activeDrivers: number
}
export const adminApi = {
  orders: async () => (await apiFetch<{ rows: AdminOrder[] }>('/admin/orders')).rows,
  booking: async (bookingId: string) => {
    const { rows } = await apiFetch<{ rows: AdminOrder[] }>(
      `/admin/orders?page=1&pageSize=1&bookingId=${encodeURIComponent(bookingId)}`,
    )
    const booking = rows[0]
    if (!booking) throw new Error('Booking was not found.')
    return booking
  },
  ordersForTrackingBoard: async () => {
    const pageSize = 100
    const first = await apiFetch<{ rows: Record<string, unknown>[]; total: number }>('/admin/orders?page=1&pageSize=100')
    const rows = [...first.rows]
    const pageCount = Math.ceil(first.total / pageSize)
    for (let page = 2; page <= pageCount; page += 1) {
      const result = await apiFetch<{ rows: Record<string, unknown>[] }>(`/admin/orders?page=${page}&pageSize=${pageSize}`)
      rows.push(...result.rows)
    }
    return rows
  },
  multiServiceOrders: () => apiFetch<Array<Record<string, unknown>>>('/admin/multi-service-orders'),
  completeMultiServiceFulfilment: (id: string, reason: string) => apiFetch<unknown>(`/admin/multi-service-fulfilments/${id}/complete`, { method: 'POST', body: JSON.stringify({ reason }) }),
  reassignMultiServiceFulfilment: (id: string, vendorId: string, reason: string) => apiFetch<unknown>(`/admin/multi-service-fulfilments/${id}/reassign`, { method: 'POST', body: JSON.stringify({ vendorId, reason }) }),
  vendors: () => apiFetch<AdminVendor[]>('/admin/vendors'),
  customers: () => apiFetch<AdminCustomer[]>('/admin/customers'),
  createCustomer: (payload: { email: string; password: string; name: string; phone: string }) => apiFetch<AdminCustomer>('/admin/customers', { method: 'POST', body: JSON.stringify(payload) }),
  vehicles: () => apiFetch<AdminResource[]>('/admin/vehicles'),
  createVehicle: (payload: { vendorId: string; registrationNumber: string; capacityLitres: number; supportedServices?: string[] }) => apiFetch<AdminResource>('/admin/vehicles', { method: 'POST', body: JSON.stringify(payload) }),
  drivers: () => apiFetch<AdminResource[]>('/admin/drivers'),
  createDriver: (payload: { vendorId: string; name: string; mobileE164: string; licenceNumber: string; latitude?: number; longitude?: number }) => apiFetch<AdminResource>('/admin/drivers', { method: 'POST', body: JSON.stringify(payload) }),
  createVendor: (payload: { email: string; password: string; name: string; phone: string; businessName: string; serviceZone: string; latitude?: number; longitude?: number }) => apiFetch<AdminVendor>('/admin/vendors', { method: 'POST', body: JSON.stringify(payload) }),
  provisionVendor: (profileId: string, payload: { businessName: string; phone: string; serviceZone: string; latitude?: number; longitude?: number }) => apiFetch<AdminVendor>(`/admin/vendors/${profileId}/provision`, { method: 'POST', body: JSON.stringify(payload) }),
  updateVendor: (id: string, payload: { businessName?: string; phone?: string; serviceZone?: string; latitude?: number; longitude?: number }) => apiFetch<AdminVendor>(`/admin/vendors/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteVendor: (id: string) => apiFetch<void>(`/admin/vendors/${id}`, { method: 'DELETE' }),
  updateCustomer: (id: string, payload: { name?: string; phone?: string }) => apiFetch<AdminCustomer>(`/admin/customers/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteCustomer: (id: string) => apiFetch<void>(`/admin/customers/${id}`, { method: 'DELETE' }),
  customerSelfie: (id: string) => apiFetch<{ url: string; expiresInSeconds: number }>(`/admin/customers/${id}/selfie`),
  updateVehicle: (id: string, payload: { registrationNumber?: string; capacityLitres?: number; supportedServices?: string[] }) => apiFetch<AdminResource>(`/admin/vehicles/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteVehicle: (id: string) => apiFetch<void>(`/admin/vehicles/${id}`, { method: 'DELETE' }),
  updateDriver: (id: string, payload: { name?: string; mobileE164?: string; licenceNumber?: string; latitude?: number; longitude?: number }) => apiFetch<AdminResource>(`/admin/drivers/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteDriver: (id: string) => apiFetch<void>(`/admin/drivers/${id}`, { method: 'DELETE' }),
  updateVendorStatus: (id: string, payload: { status?: 'pending' | 'approved' | 'rejected' | 'suspended'; isOnline?: boolean }) => apiFetch<AdminVendor>(`/admin/vendors/${id}/status`, { method: 'PATCH', body: JSON.stringify(payload) }),
  updateVehicleStatus: (id: string, verification: 'pending' | 'approved' | 'rejected' | 'suspended', isActive?: boolean) => apiFetch<AdminResource>(`/admin/vehicles/${id}/status`, { method: 'PATCH', body: JSON.stringify({ verification, isActive }) }),
  updateDriverStatus: (id: string, verification: 'pending' | 'approved' | 'rejected' | 'suspended', isActive?: boolean) => apiFetch<AdminResource>(`/admin/drivers/${id}/status`, { method: 'PATCH', body: JSON.stringify({ verification, isActive }) }),
  assignOrder: (id: string, payload: { vendorId?: string; vehicleId?: string; driverId?: string; reason?: string }) => apiFetch<AdminOrder>(`/admin/orders/${id}/assignment`, { method: 'PATCH', body: JSON.stringify(payload) }),
  updateOrderStatus: (id: string, status: string) => apiFetch<AdminOrder>(`/admin/orders/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  cancelOrder: (id: string, reason: string) => apiFetch<AdminOrder>(`/admin/orders/${id}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) }),
  report: (payload: AdminReportRequest) => apiFetch<AdminReportResponse>('/admin/reports', { method: 'POST', body: JSON.stringify(payload) }),
  dashboardSummary: () => apiFetch<AdminDashboardSummary>('/admin/dashboard-summary'),
  availabilityByArea: () => apiFetch<AdminAreaAvailability[]>('/admin/availability-by-area'),
  coupons: () => apiFetch<AdminCoupon[]>('/admin/coupons'),
  saveCoupon: (payload: Omit<AdminCoupon, 'id'>, id?: string) => apiFetch<AdminCoupon>(id ? `/admin/coupons/${id}` : '/admin/coupons', { method: id ? 'PATCH' : 'POST', body: JSON.stringify(payload) }),
  deleteCoupon: (id: string) => apiFetch<void>(`/admin/coupons/${id}`, { method: 'DELETE' }),
  auditLogs: async () => (await apiFetch<{ rows: unknown[] }>('/admin/audit-logs')).rows,
  featureFlags: () => apiFetch<Record<string, boolean>>('/admin/feature-flags'),
  dispatchSettings: () => apiFetch<AdminDispatchSettings>('/admin/dispatch-settings'),
  updateDispatchSettings: (payload: AdminDispatchSettings) => apiFetch<AdminDispatchSettings>('/admin/dispatch-settings', { method: 'PATCH', body: JSON.stringify(payload) }),
  services: () => apiFetch<AdminService[]>('/admin/services'),
  servicePricingHistory: (id: string) => apiFetch<AdminServicePricingHistory[]>(`/admin/services/${id}/pricing-history`),
  pricingDrafts: () => apiFetch<Array<{ id: string; service_id: string; new_price_paise: number; config: Record<string, unknown> }>>('/admin/pricing/drafts'),
  savePricingDraft: (serviceId: string, newPricePaise: number, config: Record<string, unknown>) => apiFetch<unknown>(`/admin/pricing/drafts/${serviceId}`, { method: 'PUT', body: JSON.stringify({ newPricePaise, config }) }),
  discardPricingDrafts: () => apiFetch<void>('/admin/pricing/discard', { method: 'POST' }),
  publishPricingDrafts: () => apiFetch<{ publishedCount: number }>('/admin/pricing/publish', { method: 'POST' }),
  saveService: async (payload: { code?: string; name: string; description?: string; basePricePaise: number; isActive: boolean; effectiveFrom?: string; effectiveTo?: string; capacityOptions?: string[]; detailOptions?: string[]; waterTypeOptions?: string[]; tankerCountOptions?: string[]; optionSurchargesPaise?: Record<string, Record<string, number>> }, id?: string) => id && (payload.effectiveFrom || payload.effectiveTo) ? apiFetch<AdminService>(`/admin/services/${id}/pricing`, { method: 'PATCH', body: JSON.stringify(payload) }) : apiFetch<AdminService>(id ? `/admin/services/${id}` : '/admin/services', { method: id ? 'PATCH' : 'POST', body: JSON.stringify(payload) }),
  subscriptions: () => apiFetch<AdminProgramRecord[]>('/admin/subscriptions'),
  updateSubscription: (id: string, status: string) => apiFetch<AdminProgramRecord>(`/admin/subscriptions/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  contracts: () => apiFetch<AdminProgramRecord[]>('/admin/contracts'),
  updateContract: (id: string, status: string) => apiFetch<AdminProgramRecord>(`/admin/contracts/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  enquiries: async () => (await apiFetch<{ rows: AdminProgramRecord[] }>('/admin/enquiries')).rows,
  enquiryHistory: (id: string) => apiFetch<AdminEnquiryHistoryRecord[]>(`/admin/enquiries/${id}/history`),
  updateEnquiry: (id: string, status: string, responseNote?: string) => apiFetch<AdminProgramRecord>(`/admin/enquiries/${id}`, { method: 'PATCH', body: JSON.stringify({ status, ...(responseNote === undefined ? {} : { response: responseNote }) }) }),
  payments: async () => (await apiFetch<{ rows: unknown[] }>('/admin/payments')).rows,
  payouts: async () => (await apiFetch<{ rows: unknown[] }>('/admin/payouts')).rows,
  settlePayouts: (payload: { from: string; to: string; vendorShareRate?: number }) => apiFetch<{ payouts: unknown[] }>('/admin/payouts/settle', { method: 'POST', body: JSON.stringify(payload) }),
  complaints: async () => (await apiFetch<{ rows: unknown[] }>('/admin/complaints')).rows,
  updateComplaint: (id: string, payload: { status: string; resolution?: string }) => apiFetch<unknown>(`/admin/complaints/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  alerts: () => apiFetch<unknown[]>('/admin/alerts'),
  whatsappTemplates: async () => (await apiFetch<{ rows: AdminWhatsAppTemplate[] }>('/admin/whatsapp-templates')).rows,
  createWhatsAppTemplate: (payload: { templateKey: string; body: string; isActive: boolean }) => apiFetch<AdminWhatsAppTemplate>('/admin/whatsapp-templates', { method: 'POST', body: JSON.stringify(payload) }),
  updateWhatsAppTemplate: (key: string, payload: { body?: string; isActive?: boolean }) => apiFetch<AdminWhatsAppTemplate>(`/admin/whatsapp-templates/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  smsTemplates: async () => (await apiFetch<{ rows: AdminSmsTemplate[] }>('/admin/sms-templates')).rows,
  createSmsTemplate: (payload: { templateKey: string; body: string; isActive: boolean; msg91TemplateId: string }) => apiFetch<AdminSmsTemplate>('/admin/sms-templates', { method: 'POST', body: JSON.stringify(payload) }),
  updateSmsTemplate: (key: string, payload: { body: string; isActive: boolean; msg91TemplateId: string }) => apiFetch<AdminSmsTemplate>(`/admin/sms-templates/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  emailTemplates: async () => (await apiFetch<{ rows: AdminEmailTemplate[] }>('/admin/email-templates')).rows,
  updateEmailTemplate: (key: string, payload: { subject: string; body: string }) => apiFetch<AdminEmailTemplate>(`/admin/email-templates/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  refundPayment: (id: string, amount?: number) => apiFetch<unknown>(`/payment/payments/${id}/refund`, { method: 'POST', body: JSON.stringify(amount ? { amount } : {}) }),
  systemHealth: () => apiFetch<AdminSystemHealth>('/admin/system/health'),
  analyticsSummary: (days = 30) => apiFetch<AdminAnalyticsSummary>(`/analytics/summary?days=${days}`),
  analyticsExport: (from: string, to: string) => `${API_URL}/analytics/export?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&format=csv`,
  notifications: () => apiFetch<AdminNotification[]>('/admin/notifications'),
  bookingNotifications: (bookingId: string) =>
    apiFetch<{ rows: AdminBookingNotification[] }>(`/admin/orders/${encodeURIComponent(bookingId)}/notifications`).then((result) => result.rows),
  resendBookingNotification: (bookingId: string, notificationId: string) =>
    apiFetch<{ notification: AdminBookingNotification; resendQueued: boolean }>(
      `/admin/orders/${encodeURIComponent(bookingId)}/notifications/${encodeURIComponent(notificationId)}/resend`,
      { method: 'POST' },
    ),
  markNotificationRead: (id: string) => apiFetch<AdminNotification>(`/admin/notifications/${id}/read`, { method: 'PATCH' }),
}
