import { useEffect, useState } from 'react'
import { RotateCw, Undo2 } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { adminRoleFeaturesApi, type AdminRole, type RoleFeatureUser } from '../api/adminRoleFeatures'
import { Modal } from '../components/Modal'
import { useAuthStore } from '../stores/authStore'
import { describeError } from '../utils/notify'

const roleOptions: AdminRole[] = ['customer', 'vendor', 'dispatcher', 'admin']

export function AdminRoleManagementPanel({ onNotice }: { onNotice: (message: string) => void }) {
  const queryClient = useQueryClient()
  const currentUserId = useAuthStore((state) => state.user?.id)
  const [tab, setTab] = useState<'users' | 'history'>('users')
  const [search, setSearch] = useState('')
  const [role, setRole] = useState<AdminRole | ''>('')
  const [status, setStatus] = useState<'active' | 'inactive' | 'pending' | ''>('')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<RoleFeatureUser | null>(null)
  const [step, setStep] = useState(0)
  const [newRole, setNewRole] = useState<AdminRole | ''>('')
  const [reason, setReason] = useState('')
  const [method, setMethod] = useState<'password' | 'mpin'>('password')
  const [credential, setCredential] = useState('')
  const [identityConfirmation, setIdentityConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [historyNow, setHistoryNow] = useState(() => Date.now())

  const users = useQuery({
    queryKey: ['admin-role-users', search, role, status, page],
    queryFn: () => adminRoleFeaturesApi.users({ search: search || undefined, role: role || undefined, status: status || undefined, page, pageSize: 25 }),
  })
  const preview = useQuery({
    queryKey: ['admin-role-preview', selected?.id, newRole],
    queryFn: () => adminRoleFeaturesApi.preview(selected!.id, newRole as AdminRole),
    enabled: Boolean(selected && newRole),
  })
  const history = useQuery({
    queryKey: ['admin-role-history', tab],
    queryFn: () => adminRoleFeaturesApi.history({ page: 1, pageSize: 50 }),
    enabled: tab === 'history',
  })

  useEffect(() => {
    const timer = window.setInterval(() => setHistoryNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  function closeWizard() {
    if (busy) return
    setSelected(null)
    setStep(0)
    setNewRole('')
    setReason('')
    setCredential('')
    setIdentityConfirmation('')
    setError(null)
  }

  async function submitChange() {
    if (!selected || !newRole) return
    setBusy(true)
    setError(null)
    try {
      const reauth = await adminRoleFeaturesApi.reauth('role-change', method, credential)
      await adminRoleFeaturesApi.changeRole({
        id: selected.id,
        newRole,
        reason,
        reauthProof: reauth.reauthProof,
        expectedVersion: preview.data?.version ?? selected.version,
        identityConfirmation,
      })
      setStep(5)
      await queryClient.invalidateQueries({ queryKey: ['admin-role-users'] })
      await queryClient.invalidateQueries({ queryKey: ['admin-role-history'] })
      onNotice('The user\'s role has been changed.')
    } catch (requestError) {
      setError(describeError(requestError))
    } finally {
      setBusy(false)
    }
  }

  async function undo(row: { id: string; version_after: number }) {
    setBusy(true)
    setError(null)
    try {
      const reauth = await adminRoleFeaturesApi.reauth('role-change-undo', 'password', window.prompt('Enter password to verify your identity.') ?? '')
      await adminRoleFeaturesApi.undo({ changeId: row.id, reauthProof: reauth.reauthProof, expectedVersion: row.version_after, identityConfirmation: '' })
      await queryClient.invalidateQueries({ queryKey: ['admin-role-history'] })
      await queryClient.invalidateQueries({ queryKey: ['admin-role-users'] })
      onNotice('The role change was undone.')
    } catch (requestError) {
      setError(describeError(requestError))
    } finally {
      setBusy(false)
    }
  }

  return <section className="admin-view-panel role-management-panel">
    <div className="admin-panel-heading">
      <div><p className="eyebrow">ACCESS CONTROL</p><h2>Role management</h2></div>
      <div className="role-management-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'users'} className={tab === 'users' ? 'is-active' : ''} onClick={() => setTab('users')}>Users</button>
        <button type="button" role="tab" aria-selected={tab === 'history'} className={tab === 'history' ? 'is-active' : ''} onClick={() => setTab('history')}>Role changes</button>
      </div>
    </div>

    {tab === 'users' ? <>
      <div className="admin-table-tools">
        <input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1) }} placeholder="Search by name or phone" />
        <div className="role-filter-chips">
          {(['', ...roleOptions] as Array<AdminRole | ''>).map((value) => <button type="button" className={role === value ? 'is-active' : ''} key={value || 'all'} onClick={() => { setRole(value); setPage(1) }}>{value ? value : 'All roles'}</button>)}
        </div>
        <select value={status} onChange={(event) => { setStatus(event.target.value as typeof status); setPage(1) }} aria-label="Status">
          <option value="">All statuses</option><option value="active">Active</option><option value="inactive">Inactive</option><option value="pending">Pending</option>
        </select>
        <button className="button button-quiet" type="button" onClick={() => void users.refetch()}><RotateCw size={15} /> Refresh</button>
      </div>
      {users.isLoading ? <p role="status">Loading users…</p> : users.isError ? <div role="alert"><p>{describeError(users.error)}</p><button className="button button-primary" type="button" onClick={() => void users.refetch()}>Try again</button></div> : users.data?.rows.length ? <div className="admin-table-wrap"><table className="admin-table">
        <thead><tr><th>Name</th><th>Role</th><th>Status</th><th><span className="visually-hidden">Actions</span></th></tr></thead>
        <tbody>{users.data.rows.map((item) => <tr key={item.id}>
          <td><b>{item.name}</b></td><td><span className="status-tag">{item.role}</span></td><td><span className="status-tag pending">{item.status}</span></td>
          <td>{item.id !== currentUserId && <button className="text-button" type="button" onClick={() => { setSelected(item); setNewRole(''); setStep(0) }}>Change role</button>}</td>
        </tr>)}</tbody>
      </table></div> : <p className="admin-empty-state">No users found.</p>}
    </> : <>
      {history.isLoading ? <p role="status">Loading role changes…</p> : history.isError ? <div role="alert"><p>{describeError(history.error)}</p></div> : history.data?.rows.length ? <div className="admin-table-wrap"><table className="admin-table">
        <thead><tr><th>Change</th><th>Reason</th><th>Date</th><th><span className="visually-hidden">Actions</span></th></tr></thead>
        <tbody>{history.data.rows.map((row) => {
          const withinWindow = !row.undone_at && Date.parse(row.undo_until) > historyNow
          return <tr key={row.id}><td>{row.from_role} → {row.to_role}</td><td>{row.reason}</td><td>{new Date(row.created_at).toLocaleDateString()} · {new Date(row.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</td><td>{withinWindow && <button className="text-button" type="button" disabled={busy} onClick={() => void undo(row)}><Undo2 size={14} /> Undo</button>}</td></tr>
        })}</tbody>
      </table></div> : <p className="admin-empty-state">No role changes.</p>}
    </>}

    {selected && <Modal title="Change role" onClose={closeWizard} dismissible={!busy} contentClassName="role-change-wizard">
      {step === 0 && <>
        <p>Choose a role for <b>{selected.name}</b>.</p>
        <div className="role-switch-options">{roleOptions.map((roleOption) => <button type="button" className={newRole === roleOption ? 'is-active' : ''} key={roleOption} onClick={() => setNewRole(roleOption)}><span>{roleOption}</span></button>)}</div>
        <div className="modal-actions"><button className="button button-primary" type="button" disabled={!newRole} onClick={() => setStep(1)}>Preview</button></div>
      </>}
      {step === 1 && <>
        {preview.isLoading ? <p role="status">Loading preview…</p> : preview.isError ? <p role="alert">{describeError(preview.error)}</p> : preview.data && <>
          <p><b>Open work:</b> {preview.data.openOrders.length}</p>
          <p><b>Pending payments:</b> {preview.data.pendingPayments.length}</p>
          <p><b>Linked records:</b> vendors, vehicles and drivers are shown here only by name/number when available.</p>
          {preview.data.openOrders.length > 0 || preview.data.pendingPayments.length > 0 ? <p className="form-error">This user has open work. Reassign it before changing their role.</p> : null}
        </>}
        <div className="modal-actions"><button className="button button-quiet" type="button" onClick={() => setStep(0)}>Back</button><button className="button button-primary" type="button" disabled={preview.isLoading || preview.isError || (preview.data?.openOrders?.length ?? 0) > 0 || (preview.data?.pendingPayments?.length ?? 0) > 0} onClick={() => setStep(2)}>Continue</button></div>
      </>}
      {step === 2 && <><label>Reason<textarea value={reason} onChange={(event) => setReason(event.target.value)} minLength={3} maxLength={1000} /></label><div className="modal-actions"><button className="button button-quiet" type="button" onClick={() => setStep(1)}>Back</button><button className="button button-primary" type="button" disabled={reason.trim().length < 3} onClick={() => setStep(3)}>Continue</button></div></>}
      {step === 3 && <div className="role-switch-reauth-form"><p>Verify your identity to continue.</p><label className="role-switch-field" htmlFor="role-change-method">Verification method<select id="role-change-method" className="role-switch-control" value={method} onChange={(event) => setMethod(event.target.value as 'password' | 'mpin')}><option value="password">Password</option><option value="mpin">MPIN</option></select></label><label className="role-switch-field" htmlFor="role-change-credential">{method === 'password' ? 'Password' : 'MPIN'}<input id="role-change-credential" className="role-switch-control" type="password" inputMode={method === 'mpin' ? 'numeric' : 'text'} value={credential} onChange={(event) => setCredential(event.target.value)} autoComplete={method === 'password' ? 'current-password' : 'off'} /></label>{error && <p role="alert" className="form-error">{error}</p>}<div className="modal-actions"><button className="button button-quiet" type="button" onClick={() => setStep(2)}>Back</button><button className="button button-primary" type="button" disabled={!credential} onClick={() => setStep((selected.role === 'admin' || newRole === 'admin') ? 4 : 3.5)}>Continue</button></div></div>}
      {step === 3.5 && <><p>Confirm the role change.</p>{error && <p role="alert" className="form-error">{error}</p>}<div className="modal-actions"><button className="button button-quiet" type="button" onClick={() => setStep(3)}>Back</button><button className="button button-primary" type="button" disabled={busy} onClick={() => void submitChange()}>Change role</button></div></>}
      {step === 4 && <><p>Type the user's name or phone to confirm this admin role change.</p><label>Name or phone<input value={identityConfirmation} onChange={(event) => setIdentityConfirmation(event.target.value)} /></label>{error && <p role="alert" className="form-error">{error}</p>}<div className="modal-actions"><button className="button button-quiet" type="button" onClick={() => setStep(3)}>Back</button><button className="button button-primary" type="button" disabled={!identityConfirmation.trim() || busy} onClick={() => void submitChange()}>Confirm</button></div></>}
      {step === 5 && <><p>The user's role has been changed.</p><div className="modal-actions"><button className="button button-primary" type="button" onClick={closeWizard}>Done</button></div></>}
    </Modal>}
  </section>
}
