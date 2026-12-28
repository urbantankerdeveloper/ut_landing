import { useState, type ReactNode } from 'react'
import { CheckCircle2, RotateCw, XCircle } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { adminAccessApi, type AdminUserRecord } from '../api/adminAccess'
import { useAuthStore } from '../stores/authStore'
import { describeError } from '../utils/notify'

const queryKey = ['admin', 'admin-users']

export function AdminAccessRequestsScreen({ onNotice }: { onNotice: (message: string) => void }) {
  const queryClient = useQueryClient()
  const isSuperAdmin = useAuthStore((state) => state.user?.adminRole === 'super_admin')
  const users = useQuery({
    queryKey: [...queryKey, isSuperAdmin ? 'all' : 'pending'],
    queryFn: async () => {
      const [admins, requests] = await Promise.all([
        isSuperAdmin ? adminAccessApi.admins() : Promise.resolve([]),
        adminAccessApi.requests(),
      ])
      return [...new Map([...admins, ...requests].map((row) => [row.id, row])).values()]
    },
    retry: false,
  })
  const [busyId, setBusyId] = useState<string | null>(null)
  const pending = users.data?.filter((item) => item.status === 'pending') ?? []
  const approved = isSuperAdmin ? users.data?.filter((item) => item.kind === 'admin' && item.status === 'approved') ?? [] : []
  const rejected = isSuperAdmin ? users.data?.filter((item) => item.status === 'rejected') ?? [] : []

  async function review(item: AdminUserRecord, decision: 'approved' | 'rejected') {
    const action = decision === 'approved' ? 'Approve' : 'Reject'
    const accountType = item.role === 'driver' ? 'Driver Partner' : 'Admin'
    if (!window.confirm(`${action} ${accountType.toLowerCase()} access for ${item.name}?`)) return
    setBusyId(item.id)
    try {
      await adminAccessApi.review(item.id, decision)
      await queryClient.invalidateQueries({ queryKey })
      onNotice(decision === 'approved'
        ? `${accountType} access approved for ${item.name}.`
        : `Request rejected for ${item.name}.`)
    } catch (error) {
      onNotice(describeError(error))
    } finally {
      setBusyId(null)
    }
  }

  async function setActive(item: AdminUserRecord) {
    const isActive = item.is_active !== true
    const action = isActive ? 'Reactivate' : 'Deactivate'
    if (!window.confirm(`${action} admin access for ${item.name}?`)) return
    setBusyId(item.id)
    try {
      await adminAccessApi.setActive(item.id, isActive)
      await queryClient.invalidateQueries({ queryKey })
      onNotice(`Admin access ${isActive ? 'reactivated' : 'deactivated'} for ${item.name}.`)
    } catch (error) {
      onNotice(describeError(error))
    } finally {
      setBusyId(null)
    }
  }

  function section(title: string, records: AdminUserRecord[], empty: string, renderActions: (item: AdminUserRecord) => ReactNode) {
    return <section className="admin-access-section">
      <h3>{title}</h3>
      {records.length ? <div className="admin-table-wrap">
        <table className="admin-table">
          <thead><tr>
            <th scope="col">Name</th>
            <th scope="col">Account type</th>
            <th scope="col">Email</th>
            <th scope="col">Phone</th>
            <th scope="col">Status</th>
            <th scope="col">Requested</th>
            <th scope="col">Reason</th>
            <th scope="col"><span className="visually-hidden">Actions</span></th>
          </tr></thead>
          <tbody>{records.map((item) => <tr key={`${item.kind}-${item.id}`}>
            <td><b>{item.name}</b></td>
            <td>{item.role === 'driver' ? 'Driver Partner' : 'Admin'}</td>
            <td>{item.email}</td>
            <td>{item.phone_e164 || '—'}</td>
            <td>{item.status}{item.kind === 'admin' ? ` · ${item.is_active ? 'Active' : 'Deactivated'}` : ''}</td>
            <td>{item.requested_at ? new Date(item.requested_at).toLocaleString() : '—'}</td>
            <td>{item.reason || '—'}</td>
            <td>{renderActions(item)}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p className="admin-empty-state">{empty}</p>}
    </section>
  }

  return <section className="admin-view-panel">
    <div className="admin-panel-heading">
      <div><p className="eyebrow">ACCESS CONTROL</p><h2>Admin Users & Access Requests</h2></div>
      <button className="button button-quiet" type="button" onClick={() => void users.refetch()} disabled={users.isFetching}><RotateCw size={15} /> Refresh</button>
    </div>
    {users.isLoading ? <p role="status">Loading admin users…</p>
      : users.isError ? <div role="alert"><p>{describeError(users.error)}</p><button className="button button-primary" type="button" onClick={() => void users.refetch()}>Try again</button></div>
        : <>
          {section('Pending', pending, 'There are no pending access requests.', (item) => item.kind === 'request' ? <>
            <button className="text-button" type="button" disabled={busyId !== null} onClick={() => void review(item, 'approved')}><CheckCircle2 size={14} /> Approve</button>{' '}
            <button className="text-button" type="button" disabled={busyId !== null} onClick={() => void review(item, 'rejected')}><XCircle size={14} /> Reject</button>
          </> : null)}
          {isSuperAdmin && section('Approved', approved, 'There are no approved admin accounts.', (item) =>
            <button className="text-button" type="button" disabled={busyId !== null} onClick={() => void setActive(item)}>
              {item.is_active ? 'Deactivate' : 'Reactivate'}
            </button>,
          )}
          {isSuperAdmin && section('Rejected', rejected, 'There are no rejected admin requests.', () => null)}
        </>}
  </section>
}
