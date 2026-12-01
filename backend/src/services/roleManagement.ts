import { supabase } from '../supabase.js'
import type { AdminRole, RoleFeatureClient } from './roleSwitchSessions.js'

const terminalBookingStatuses = ['delivered', 'cancelled']
const settledPaymentStatuses = new Set(['paid', 'captured', 'succeeded', 'refunded', 'failed', 'cancelled'])

export type RoleAuditContext = {
  actorAdminId: string
  client: RoleFeatureClient
  ip: string
  device: string | null
  switchId?: string | null
}

function assertQuery<T>(data: T | null, error: { message: string } | null, operation: string): T {
  if (error) throw new Error(`${operation}: ${error.message}`)
  if (data === null) throw new Error(`${operation}: no data returned`)
  return data
}

async function loadAllPages<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  operation: string,
) {
  const rows: T[] = []
  for (let from = 0; ; from += 500) {
    const { data, error } = await fetchPage(from, from + 499)
    if (error) throw new Error(`${operation}: ${error.message}`)
    const page = data ?? []
    rows.push(...page)
    if (page.length < 500) return rows
    if (rows.length >= 10_000) throw new Error(`${operation}: preview exceeds the supported 10,000-row limit`)
  }
}

export async function writeRoleFeatureAudit(input: RoleAuditContext & {
  action: string
  targetUserId?: string | null
  fromRole?: AdminRole | null
  toRole?: AdminRole | null
  reason?: string | null
  outcome: 'success' | 'denied' | 'failed'
  details?: Record<string, unknown>
}) {
  const { error } = await supabase.from('admin_role_feature_audit').insert({
    action: input.action,
    actor_admin_id: input.actorAdminId,
    target_user_id: input.targetUserId ?? null,
    from_role: input.fromRole ?? null,
    to_role: input.toRole ?? null,
    switch_id: input.switchId ?? null,
    reason: input.reason ?? null,
    client: input.client,
    ip: input.ip,
    device: input.device,
    outcome: input.outcome,
    details: input.details ?? {},
  })
  if (error) throw new Error(`Could not write role feature audit: ${error.message}`)
}

export async function listRoleFeatureUsers(input: {
  search?: string
  role?: AdminRole
  status?: 'active' | 'inactive' | 'pending'
  page: number
  pageSize: number
}) {
  let query = supabase.from('profiles')
    .select('id,full_name,phone_e164,role,is_active,approval_status,admin_approval_status,role_version,created_at', { count: 'exact' })
    .order('full_name', { ascending: true })
    .range((input.page - 1) * input.pageSize, input.page * input.pageSize - 1)
  if (input.search) {
    const escaped = input.search.replace(/[\\%_,.()":=]/g, '\\$&')
    query = query.or(`full_name.ilike.%${escaped}%,phone_e164.ilike.%${escaped}%`)
  }
  if (input.role) query = query.eq('role', input.role)
  if (input.status === 'active') query = query.eq('is_active', true).eq('approval_status', 'approved')
  if (input.status === 'inactive') query = query.eq('is_active', false)
  if (input.status === 'pending') query = query.or('approval_status.eq.pending,admin_approval_status.eq.pending')
  const { data, error, count } = await query
  if (error) throw new Error(`Could not list admin-managed users: ${error.message}`)
  return {
    rows: (data ?? []).map((row) => ({
      id: row.id,
      name: row.full_name,
      phone: row.phone_e164,
      role: row.role,
      status: row.is_active !== true
        ? 'inactive'
        : row.approval_status !== 'approved' || (row.role === 'admin' && row.admin_approval_status !== 'approved')
          ? 'pending'
          : 'active',
      version: row.role_version,
      createdAt: row.created_at,
    })),
    page: input.page,
    pageSize: input.pageSize,
    total: count ?? 0,
  }
}

export async function previewUserRoleChange(userId: string, newRole: AdminRole) {
  const { data: user, error: userError } = await supabase.from('profiles')
    .select('id,full_name,phone_e164,role,is_active,approval_status,admin_approval_status,role_version')
    .eq('id', userId)
    .maybeSingle()
  if (userError) throw new Error(`Could not load user role preview: ${userError.message}`)
  if (!user) return null

  const { data: vendors, error: vendorError } = await supabase.from('vendors')
    .select('id,business_name,verification,is_online')
    .eq('owner_profile_id', userId)
  if (vendorError) throw new Error(`Could not load linked vendors: ${vendorError.message}`)
  const vendorIds = (vendors ?? []).map((vendor) => vendor.id)

  let drivers: Array<Record<string, unknown>> = []
  let vehicles: Array<Record<string, unknown>> = []
  let vendorBookings: Array<Record<string, unknown>> = []
  let vendorFulfilments: Array<Record<string, unknown>> = []
  if (vendorIds.length) {
    const [driverRows, vehicleRows, bookingRows, fulfilmentRows] = await Promise.all([
      loadAllPages((from, to) => supabase.from('drivers')
        .select('id,name,mobile_e164,verification,is_active').in('vendor_id', vendorIds).range(from, to), 'Could not load linked drivers'),
      loadAllPages((from, to) => supabase.from('vehicles')
        .select('id,registration_number,verification,is_active').in('vendor_id', vendorIds).range(from, to), 'Could not load linked vehicles'),
      loadAllPages((from, to) => supabase.from('bookings')
        .select('id,reference,status,created_at').in('vendor_id', vendorIds).order('created_at', { ascending: false }).range(from, to), 'Could not load vendor work'),
      loadAllPages((from, to) => supabase.from('order_fulfilments')
        .select('id,order_id,reference,status,created_at,vendor_id').in('vendor_id', vendorIds)
        .order('created_at', { ascending: false }).range(from, to), 'Could not load vendor fulfilments'),
    ])
    drivers = driverRows
    vehicles = vehicleRows
    vendorBookings = bookingRows
    vendorFulfilments = fulfilmentRows
  }

  const [customerBookings, customerOrders, pendingCheckouts] = await Promise.all([
    loadAllPages((from, to) => supabase.from('bookings')
    .select('id,reference,status,created_at')
    .eq('customer_id', userId)
    .order('created_at', { ascending: false })
    .range(from, to), 'Could not load customer work'),
    loadAllPages((from, to) => supabase.from('orders')
      .select('id,reference,status,created_at')
      .eq('customer_id', userId)
      .order('created_at', { ascending: false })
      .range(from, to), 'Could not load normalized customer orders'),
    loadAllPages((from, to) => supabase.from('booking_checkouts')
      .select('id,booking_id,quoted_amount_paise,status,created_at')
      .eq('customer_id', userId)
      .in('status', ['awaiting_payment', 'order_created'])
      .order('created_at', { ascending: false })
      .range(from, to), 'Could not load pending checkouts'),
  ])
  const allBookings = [...customerBookings, ...vendorBookings]
  const bookings = [
    ...allBookings.filter((booking) => !terminalBookingStatuses.includes(String(booking.status))),
    ...customerOrders.filter((order) => !['completed', 'cancelled'].includes(String(order.status))),
    ...vendorFulfilments.filter((fulfilment) => !terminalBookingStatuses.includes(String(fulfilment.status))),
  ]
  const bookingIds = [...new Set(allBookings.map((booking) => booking.id))]

  let pendingPayments: Array<Record<string, unknown>> = []
  if (bookingIds.length) {
    const payments = await loadAllPages((from, to) => supabase.from('payments')
      .select('id,booking_id,amount_paise,currency,status,created_at')
      .in('booking_id', bookingIds)
      .order('created_at', { ascending: false })
      .range(from, to), 'Could not load pending payments')
    pendingPayments = payments.filter((payment) => !settledPaymentStatuses.has(String(payment.status).toLowerCase()))
  }
  pendingPayments.push(...pendingCheckouts)

  return {
    user: {
      id: user.id,
      name: user.full_name,
      phone: user.phone_e164,
      status: user.is_active !== true
        ? 'inactive'
        : user.approval_status !== 'approved' || (user.role === 'admin' && user.admin_approval_status !== 'approved')
          ? 'pending'
          : 'active',
    },
    currentRole: user.role,
    version: user.role_version,
    openOrders: bookings,
    pendingPayments,
    linkedRecords: {
      vendor: vendors ?? [],
      driver: drivers,
      vehicles,
    },
    dataDisposition: {
      customerData: 'preserved',
      accountActivity: 'preserved',
      existingRoleRecords: {
        action: 'deactivated-not-deleted',
        records: ['vendors', 'drivers', 'vehicles'],
      },
      assignments: 'preserved-as-history',
      targetRoleProfile: {
        role: newRole,
        action: newRole === 'customer'
          ? 'restore-customer-access'
          : newRole === 'vendor'
            ? 'create-or-reset-vendor-profile'
            : 'update-profile-role',
        status: newRole === 'customer' ? 'approved' : 'pending-approval',
      },
      history: 'preserved',
    },
  }
}

export async function changeUserRole(input: RoleAuditContext & {
  targetUserId: string
  newRole: AdminRole
  reason: string
  identityConfirmation: string
  expectedVersion: number
}) {
  const { data, error } = await supabase.rpc('admin_change_user_role', {
    p_actor_admin_id: input.actorAdminId,
    p_target_user_id: input.targetUserId,
    p_new_role: input.newRole,
    p_reason: input.reason,
    p_client: input.client,
    p_ip: input.ip,
    p_device: input.device,
    p_identity_confirmation: input.identityConfirmation,
    p_expected_version: input.expectedVersion,
  })
  if (error) throw new Error(error.message)
  return assertQuery(data, null, 'Role change')
}

export async function undoUserRoleChange(input: RoleAuditContext & {
  changeId: string
  expectedVersion: number
  identityConfirmation: string
}) {
  const { data, error } = await supabase.rpc('admin_undo_user_role_change', {
    p_actor_admin_id: input.actorAdminId,
    p_change_id: input.changeId,
    p_client: input.client,
    p_ip: input.ip,
    p_device: input.device,
    p_expected_version: input.expectedVersion,
    p_identity_confirmation: input.identityConfirmation,
  })
  if (error) throw new Error(error.message)
  return assertQuery(data, null, 'Role change undo')
}

export async function listRoleChanges(input: {
  actorAdminId?: string
  targetUserId?: string
  fromRole?: AdminRole
  toRole?: AdminRole
  page: number
  pageSize: number
}) {
  let query = supabase.from('admin_role_change_history')
    .select('id,actor_admin_id,target_user_id,from_role,to_role,reason,client,created_at,undo_until,undone_at,version_after', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range((input.page - 1) * input.pageSize, input.page * input.pageSize - 1)
  if (input.actorAdminId) query = query.eq('actor_admin_id', input.actorAdminId)
  if (input.targetUserId) query = query.eq('target_user_id', input.targetUserId)
  if (input.fromRole) query = query.eq('from_role', input.fromRole)
  if (input.toRole) query = query.eq('to_role', input.toRole)
  const { data, error, count } = await query
  if (error) throw new Error(`Could not list role changes: ${error.message}`)
  return { rows: data ?? [], page: input.page, pageSize: input.pageSize, total: count ?? 0 }
}

export async function listRoleSwitchSessions(input: {
  actorAdminId?: string
  targetRole?: AdminRole
  outcome?: 'success' | 'denied' | 'failed'
  page: number
  pageSize: number
}) {
  let query = supabase.from('admin_role_feature_audit')
    .select('id,action,actor_admin_id,target_user_id,from_role,to_role,switch_id,client,occurred_at,ip,device,outcome,details', { count: 'exact' })
    .in('action', ['role-switch-start', 'role-switch-stop'])
    .order('occurred_at', { ascending: false })
    .range((input.page - 1) * input.pageSize, input.page * input.pageSize - 1)
  if (input.actorAdminId) query = query.eq('actor_admin_id', input.actorAdminId)
  if (input.targetRole) query = query.or(`from_role.eq.${input.targetRole},to_role.eq.${input.targetRole}`)
  if (input.outcome) query = query.eq('outcome', input.outcome)
  const { data, error, count } = await query
  if (error) throw new Error(`Could not list role switch sessions: ${error.message}`)
  return { rows: data ?? [], page: input.page, pageSize: input.pageSize, total: count ?? 0 }
}
