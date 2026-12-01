import { useCallback, useEffect, useState } from 'react'
import { ShieldCheck, UserRound } from 'lucide-react'
import { Modal } from './Modal'
import { adminRoleFeaturesApi } from '../api/adminRoleFeatures'
import { useAuthStore } from '../stores/authStore'
import { useAppNavigation } from '../routing/useAppNavigation'
import { describeError } from '../utils/notify'

type SwitchRole = 'customer' | 'vendor' | 'dispatcher'

export function AdminRoleSwitcher({ onNotice }: { onNotice: (message: string) => void }) {
  const auth = useAuthStore()
  const { openWorkspace } = useAppNavigation()
  const [open, setOpen] = useState(false)
  const [targetRole, setTargetRole] = useState<SwitchRole | null>(null)
  const [method, setMethod] = useState<'password' | 'mpin'>('password')
  const [credential, setCredential] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const stopAndReturn = useCallback(async (expired = false) => {
    try {
      const result = await adminRoleFeaturesApi.switchStop()
      useAuthStore.getState().stopSwitchedSession()
      useAuthStore.getState().setAccessToken(result.accessToken)
      openWorkspace('admin', { replace: true })
      onNotice(expired ? 'The role view expired. You are back in your admin session.' : 'You are back in your admin session.')
    } catch (requestError) {
      onNotice(describeError(requestError))
    }
  }, [openWorkspace, onNotice])

  useEffect(() => {
    if (!auth.switched) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [auth.switched])

  useEffect(() => {
    if (!auth.switched || !auth.switchedExpiresAt) return
    if (Date.parse(auth.switchedExpiresAt) <= now) {
      void stopAndReturn(true)
    }
  }, [now, auth.switched, auth.switchedExpiresAt, stopAndReturn])

  async function startSwitch() {
    if (!targetRole) return
    setBusy(true)
    setError(null)
    try {
      const reauth = await adminRoleFeaturesApi.reauth('role-switch', method, credential)
      const result = await adminRoleFeaturesApi.switchStart(targetRole, reauth.reauthProof)
      useAuthStore.getState().setSwitchedSession(result)
      setOpen(false)
      setTargetRole(null)
      setCredential('')
      openWorkspace(targetRole, { replace: true })
      onNotice(`You are now viewing as ${targetRole}.`)
    } catch (requestError) {
      setError(describeError(requestError))
    } finally {
      setBusy(false)
    }
  }

  if (auth.switched) {
    const remaining = auth.switchedExpiresAt
      ? Math.max(0, Date.parse(auth.switchedExpiresAt) - now)
      : 0
    const minutes = Math.floor(remaining / 60_000)
    const seconds = Math.floor((remaining % 60_000) / 1000)
    return <div className="role-switch-banner" role="status">
      <span><ShieldCheck size={16} /> Viewing as {auth.activeRole} (Admin session)</span>
      <span className="role-switch-countdown" aria-label="Role view expires in">{minutes}:{seconds.toString().padStart(2, '0')}</span>
      <button type="button" onClick={() => void stopAndReturn()} disabled={busy}>Switch back</button>
    </div>
  }

  return <>
    <button className="topbar-role-switcher" type="button" onClick={() => setOpen(true)}>
      <UserRound size={15} /> Role switcher
    </button>
    {open && <Modal title="View as another role" onClose={() => setOpen(false)} dismissible={!busy}>
      {!targetRole ? <div className="role-switch-options">
        {(['customer', 'vendor', 'dispatcher'] as SwitchRole[]).map((role) => <button type="button" key={role} onClick={() => setTargetRole(role)}>
          <span>{role[0].toUpperCase() + role.slice(1)}</span><small>Open read-only view</small>
        </button>)}
      </div> : <>
        <div className="role-switch-reauth-form">
          <p className="auth-intro">Verify your identity to continue.</p>
          <label className="role-switch-field" htmlFor="role-switch-method">Verification method
            <select id="role-switch-method" className="role-switch-control" value={method} onChange={(event) => setMethod(event.target.value as 'password' | 'mpin')}>
              <option value="password">Password</option>
              <option value="mpin">MPIN</option>
            </select>
          </label>
          <label className="role-switch-field" htmlFor="role-switch-credential">{method === 'password' ? 'Password' : 'MPIN'}
            <input id="role-switch-credential" className="role-switch-control" type="password" inputMode={method === 'mpin' ? 'numeric' : 'text'} value={credential} onChange={(event) => setCredential(event.target.value)} autoComplete={method === 'password' ? 'current-password' : 'off'} />
          </label>
          {error && <p role="alert" className="form-error">{error}</p>}
          <div className="modal-actions">
            <button className="button button-quiet" type="button" onClick={() => setTargetRole(null)} disabled={busy}>Back</button>
            <button className="button button-primary" type="button" onClick={() => void startSwitch()} disabled={busy || !credential}>Continue</button>
          </div>
        </div>
      </>}
    </Modal>}
  </>
}
