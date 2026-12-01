import { apiFetch } from './client'

export type AdminRole = 'customer' | 'vendor' | 'dispatcher' | 'admin'
export type RoleFeatureUser = {
  id: string
  name: string
  phone: string | null
  role: AdminRole
  status: 'active' | 'inactive' | 'pending'
  version: number
  createdAt: string
}

export type RoleChangePreview = {
  user: { id: string; name: string; phone: string | null; status: 'active' | 'inactive' | 'pending' }
  currentRole: AdminRole
  version: number
  openOrders: Array<Record<string, unknown>>
  pendingPayments: Array<Record<string, unknown>>
  linkedRecords: { vendor: unknown; driver: unknown; vehicles: unknown[] }
  dataDisposition: Record<string, unknown>
}

export type RoleChangeHistoryRow = {
  id: string
  actor_admin_id: string
  target_user_id: string
  from_role: AdminRole
  to_role: AdminRole
  reason: string
  client: 'web' | 'android' | 'ios'
  created_at: string
  undo_until: string
  undone_at: string | null
  version_after: number
}

export const adminRoleFeaturesApi = {
  reauth: (purpose: 'role-switch' | 'role-change' | 'role-change-undo', method: 'password' | 'mpin', credential: string) =>
    apiFetch<{ reauthProof: string; expiresAt: string }>('/admin/role-feature-reauth', {
      method: 'POST', silent: true, body: JSON.stringify({ purpose, method, credential }),
    }),
  switchStart: (targetRole: 'customer' | 'vendor' | 'dispatcher', reauthProof: string) =>
    apiFetch<{ accessToken: string; switchId: string; activeRole: 'customer' | 'vendor' | 'dispatcher'; expiresAt: string }>('/admin/role-switch/start', {
      method: 'POST', silent: true, body: JSON.stringify({ targetRole, reauthProof }),
    }),
  switchStop: () =>
    apiFetch<{ accessToken: string; activeRole: 'admin' }>('/admin/role-switch/stop', {
      method: 'POST', silent: true, body: JSON.stringify({}),
    }),
  switchStatus: () =>
    apiFetch<{ switched: boolean; switchId?: string; activeRole: 'admin' | 'customer' | 'vendor' | 'dispatcher'; expiresAt?: string }>('/admin/role-switch/status', { silent: true }),
  users: (input: { search?: string; role?: AdminRole; status?: 'active' | 'inactive' | 'pending'; page: number; pageSize: number }) => {
    const params = new URLSearchParams({ page: String(input.page), pageSize: String(input.pageSize) })
    if (input.search) params.set('search', input.search)
    if (input.role) params.set('role', input.role)
    if (input.status) params.set('status', input.status)
    return apiFetch<{ rows: RoleFeatureUser[]; page: number; pageSize: number; total: number }>(`/admin/users?${params}`, { silent: true })
  },
  preview: (id: string, newRole: AdminRole) =>
    apiFetch<RoleChangePreview>(`/admin/users/${encodeURIComponent(id)}/role-change/preview?newRole=${encodeURIComponent(newRole)}`, { silent: true }),
  changeRole: (input: { id: string; newRole: AdminRole; reason: string; reauthProof: string; expectedVersion: number; identityConfirmation: string }) =>
    apiFetch<Record<string, unknown>>(`/admin/users/${encodeURIComponent(input.id)}/role-change`, {
      method: 'POST', silent: true,
      body: JSON.stringify({
        newRole: input.newRole,
        reason: input.reason,
        reauthProof: input.reauthProof,
        confirm: true,
        expectedVersion: input.expectedVersion,
        identityConfirmation: input.identityConfirmation,
      }),
    }),
  history: (input: { actorAdminId?: string; targetUserId?: string; fromRole?: AdminRole; toRole?: AdminRole; page: number; pageSize: number }) => {
    const params = new URLSearchParams({ page: String(input.page), pageSize: String(input.pageSize) })
    if (input.actorAdminId) params.set('actorAdminId', input.actorAdminId)
    if (input.targetUserId) params.set('targetUserId', input.targetUserId)
    if (input.fromRole) params.set('fromRole', input.fromRole)
    if (input.toRole) params.set('toRole', input.toRole)
    return apiFetch<{ rows: RoleChangeHistoryRow[]; page: number; pageSize: number; total: number }>(`/admin/role-changes?${params}`, { silent: true })
  },
  undo: (input: { changeId: string; reauthProof: string; expectedVersion: number; identityConfirmation: string }) =>
    apiFetch<Record<string, unknown>>(`/admin/role-changes/${encodeURIComponent(input.changeId)}/undo`, {
      method: 'POST', silent: true,
      body: JSON.stringify({
        reauthProof: input.reauthProof,
        confirm: true,
        expectedVersion: input.expectedVersion,
        identityConfirmation: input.identityConfirmation,
      }),
    }),
}
