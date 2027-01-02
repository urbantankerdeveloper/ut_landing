import { useEffect, useState } from 'react'
import { ArrowLeft, ArrowRight, Eye, EyeOff, LogIn, ShieldCheck } from 'lucide-react'
import { SignupOtpDialog } from '../components/SignupOtpDialog'
import { useAuthStore } from '../stores/authStore'
import { useAppNavigation } from '../routing/useAppNavigation'
import { authApi, normalizeAuthUser, toApiAuthRole, type AdminMfaChallenge, type AuthResponse } from '../api/auth'
import type { WorkspaceRole } from '../stores/navigationStore'
import { ApiError } from '../api/client'
import { useFeatureFlags } from '../hooks/useFeatureFlags'
import { trackEvent } from '../services/analytics'
import { authContent as c } from '../content/auth'
import { notifyError, notifyInfo, notifySuccess } from '../utils/notify'
import { authenticateTestAccount } from '../auth/testLogin'

type AuthMode = 'login' | 'signup' | 'role-choice' | 'reset' | 'set-password'
type SignupRole = 'customer' | 'vendor' | 'deliveryPartner' | 'admin'
const googleSignInEnabled = import.meta.env.VITE_ENABLE_GOOGLE_SIGN_IN === 'true'
const signupRoles: Array<{ role: SignupRole; label: string; description: string }> = [
  { role: 'customer', label: 'Customer', description: 'Book and track water deliveries.' },
  { role: 'vendor', label: 'Vendor', description: 'Manage your services and orders.' },
  { role: 'deliveryPartner', label: 'Delivery Partner', description: 'Join the delivery network.' },
  { role: 'admin', label: 'Admin', description: 'Create an account with basic access.' },
]

type PasswordResetFormProps = {
  onSubmit: React.FormEventHandler<HTMLFormElement>
  onBack: () => void
  password: string
  setPassword: (value: string) => void
  confirmPassword: string
  setConfirmPassword: (value: string) => void
  showPassword: boolean
  setShowPassword: (value: (current: boolean) => boolean) => void
}

function PasswordResetForm({ onSubmit, onBack, password, setPassword, confirmPassword, setConfirmPassword, showPassword, setShowPassword }: PasswordResetFormProps) {
  return <section className="auth-screen">
    <div className="auth-story">
      <div className="auth-story-content">
        <p className="eyebrow">{c.shared.eyebrow}</p>
        <h1>{c.recovery.story.titleLead}<em>{c.recovery.story.titleEmphasis}</em></h1>
        <p>{c.recovery.story.copy}</p>
        <div className="auth-proof"><ShieldCheck size={18} /><span>{c.recovery.story.proof}</span></div>
      </div>
      <div className="auth-orbit" aria-hidden="true" />
    </div>
    <div className="auth-panel">
      <div className="auth-panel-inner">
        <p className="eyebrow">{c.recovery.panel.eyebrow}</p>
        <h2>{c.recovery.panel.title}</h2>
        <p className="auth-intro">{c.recovery.panel.intro}</p>
        <form className="auth-form" onSubmit={onSubmit} noValidate>
          <label htmlFor="new-password">{c.recovery.fields.newPassword.label}</label>
          <span className="password-field">
            <input id="new-password" value={password} onChange={(event) => setPassword(event.target.value)} type={showPassword ? 'text' : 'password'} autoComplete="new-password" placeholder={c.recovery.fields.newPassword.placeholder} required />
            <button type="button" onClick={() => setShowPassword((visible) => !visible)} aria-label={showPassword ? c.shared.hidePassword : c.shared.showPassword}>{showPassword ? <EyeOff size={16} /> : <Eye size={16} />}</button>
          </span>
          <label htmlFor="confirm-password">{c.recovery.fields.confirmPassword.label}</label>
          <input id="confirm-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} type="password" autoComplete="new-password" placeholder={c.recovery.fields.confirmPassword.placeholder} required />
          {/* feedback is shown as toasts */}
          <button className="button button-primary button-large" type="submit">{c.recovery.submit} <ArrowRight size={15} /></button>
        </form>
        <div className="auth-links"><button type="button" onClick={onBack}>{c.shared.backToLogin}</button></div>
      </div>
    </div>
  </section>
}

export default function LoginScreen() {
  const { navigate, openWorkspace } = useAppNavigation()
  const featureFlags = useFeatureFlags()
  const signIn = useAuthStore((state) => state.signIn)
  const [recoveryLink] = useState(() => {
    const recovery = new URLSearchParams(window.location.hash.slice(1))
    return recovery.get('type') === 'recovery'
      ? { accessToken: recovery.get('access_token') ?? '' }
      : null
  })
  const [mode, setMode] = useState<AuthMode>(recoveryLink?.accessToken ? 'set-password' : 'login')
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [role, setRole] = useState<WorkspaceRole>('customer')
  const [phoneChallengeId, setPhoneChallengeId] = useState('')
  const [phoneOtp, setPhoneOtp] = useState('')
  const [phoneChannel, setPhoneChannel] = useState<'whatsapp' | 'sms' | null>(null)
  const [emailChallengeId, setEmailChallengeId] = useState('')
  const [emailOtp, setEmailOtp] = useState('')
  const [otpDialog, setOtpDialog] = useState<{
    channel: 'mobile' | 'email'
    destination: string
    deliveryMethod?: 'whatsapp' | 'sms'
  } | null>(null)
  const [requestingCode, setRequestingCode] = useState<'phone' | 'email' | null>(null)
  const [roleChoices, setRoleChoices] = useState<WorkspaceRole[]>([])
  const [roleToAdd, setRoleToAdd] = useState<SignupRole | null>(null)
  const [loginMessage, setLoginMessage] = useState('')
  const [adminMfaChallenge, setAdminMfaChallenge] = useState<AdminMfaChallenge | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [recoveryAccessToken, setRecoveryAccessToken] = useState(recoveryLink?.accessToken ?? '')
  const [showPassword, setShowPassword] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => {
    if (recoveryLink && !recoveryLink.accessToken) notifyError(c.messages.invalidResetLink)
  }, [recoveryLink])

  useEffect(() => {
    document.body.classList.toggle('google-sign-in-disabled', !googleSignInEnabled)
    if (recoveryLink?.accessToken) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
    }
    return () => document.body.classList.remove('google-sign-in-disabled')
  }, [recoveryLink])

  function changeMode(nextMode: AuthMode) {
    setMode(nextMode)
    if (nextMode !== 'login') setLoginMessage('')
  }

  function completeSignIn(response: AuthResponse) {
    if (!response.user.role || !response.accessToken) throw new Error(c.messages.noWorkspaceRole)
    const signedInUser = response.user
    const availableRoles = signedInUser.roles?.length ? signedInUser.roles : [signedInUser.role]
    signIn(signedInUser, response.accessToken)
    if (roleToAdd || availableRoles.length > 1) {
      setRoleChoices(roleToAdd && !availableRoles.includes(roleToAdd) ? [...availableRoles, roleToAdd] : availableRoles)
      setRole(roleToAdd ?? signedInUser.role)
      setMode('role-choice')
      return
    }
    trackEvent('auth.login', { role: signedInUser.role, sessionId: sessionStorage.getItem('urban-tanker-analytics-session') ?? '' })
    openWorkspace(signedInUser.role, { replace: true })
  }

  async function verifyAdminMfaCode(otp: string) {
    if (!adminMfaChallenge) throw new Error('This sign-in challenge has expired. Please log in again.')
    const response = await authApi.verifyAdminMfa({ challengeId: adminMfaChallenge.challengeId, otp })
    completeSignIn(response)
    setAdminMfaChallenge(null)
  }

  async function requestPhoneCode() {
    const requestedPhone = phone
    if (!/^[6-9]\d{9}$/.test(requestedPhone)) {
      notifyError('Enter a valid 10-digit mobile number first.')
      return
    }
    setRequestingCode('phone')
    try {
      const response = await authApi.requestSignupPhoneCode(requestedPhone)
      if (phone !== requestedPhone) return
      setPhoneChallengeId(response.challengeId)
      setPhoneChannel(response.channel)
      setPhoneOtp('')
      setOtpDialog({
        channel: 'mobile',
        destination: `+91 ${requestedPhone}`,
        deliveryMethod: response.channel,
      })
      notifySuccess(`Mobile verification code sent by ${response.channel === 'whatsapp' ? 'WhatsApp' : 'SMS'}.`)
    } catch (error) {
      notifyError(error instanceof Error ? error.message : c.messages.genericFailure)
    } finally {
      setRequestingCode(null)
    }
  }

  async function requestEmailCode() {
    const email = username.trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      notifyError('Enter a valid email address first.')
      return
    }
    setRequestingCode('email')
    try {
      const response = await authApi.requestSignupEmailCode(email)
      if (username.trim().toLowerCase() !== email) return
      setEmailChallengeId(response.challengeId)
      setEmailOtp('')
      setOtpDialog({ channel: 'email', destination: email })
      notifySuccess('Email verification code sent.')
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'ACCOUNT_EXISTS') {
        setRoleToAdd(role as SignupRole)
        setLoginMessage('This account already exists. Sign in to add your selected role.')
        setMode('login')
      } else {
        notifyError(error instanceof Error ? error.message : c.messages.genericFailure)
      }
    } finally {
      setRequestingCode(null)
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isSubmitting) return
    setIsSubmitting(true)
    const normalizedUsername = username.trim().toLowerCase()
    try {
      if (mode === 'role-choice') {
        if (roleToAdd) await authApi.addRole(roleToAdd)
        const response = await authApi.selectRole(role)
        const selectedUser = normalizeAuthUser(response.user)
        signIn(selectedUser, useAuthStore.getState().accessToken ?? undefined)
        trackEvent('auth.login', { role: selectedUser.role, sessionId: sessionStorage.getItem('urban-tanker-analytics-session') ?? '' })
        openWorkspace(selectedUser.role, { replace: true })
        setRoleToAdd(null)
        return
      }
      if (mode === 'signup') {
        const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedUsername)
        if (name.trim().length < 2 || name.trim().length > 60 || !/^[6-9]\d{9}$/.test(phone) || !validEmail || password.length < 8) {
          notifyError(c.messages.incompleteSignUp)
          return
        }
        if (!phoneChallengeId || !/^\d{6}$/.test(phoneOtp) || !emailChallengeId || !/^\d{6}$/.test(emailOtp)) {
          notifyError('Request and enter the 6-digit codes for both your mobile and email.')
          return
        }
        const response = await authApi.signup({
          email: normalizedUsername,
          password,
          name: name.trim(),
          phone,
          role: toApiAuthRole(role) as 'customer' | 'vendor' | 'driver' | 'admin',
          phoneChallengeId,
          phoneOtp,
          emailChallengeId,
          emailOtp,
        })
        if (!response.accessToken || !response.user?.role) throw new Error(c.messages.accountCreatedNoRole)
        const signedInUser = normalizeAuthUser(response.user)
        signIn(signedInUser, response.accessToken)
        openWorkspace(signedInUser.role, { replace: true })
        return
      }
      if (mode === 'reset') {
        if (!normalizedUsername) { notifyError(c.messages.enterEmailFirst); return }
        await authApi.passwordReset(normalizedUsername)
        notifySuccess(c.messages.resetRequested)
        return
      }
      if (mode === 'set-password') {
        if (password.length < 8) { notifyError(c.messages.passwordTooShort); return }
        if (password !== confirmPassword) { notifyError(c.messages.passwordMismatch); return }
        await authApi.passwordUpdate(recoveryAccessToken, password)
        setPassword('')
        setConfirmPassword('')
        setRecoveryAccessToken('')
        setMode('login')
        notifySuccess(c.messages.passwordUpdated)
        return
      }
      if (!normalizedUsername || !password) { notifyError(c.messages.enterCredentials); return }
      const testLogin = authenticateTestAccount(normalizedUsername, password)
      if (testLogin.kind === 'invalid-password') {
        notifyError('The test account password is incorrect.')
        return
      }
      if (testLogin.kind === 'authenticated') {
        signIn(testLogin.user)
        trackEvent('auth.login', { role: testLogin.user.role, sessionId: sessionStorage.getItem('urban-tanker-analytics-session') ?? '' })
        openWorkspace(testLogin.user.role, { replace: true })
        return
      }
      const response = await authApi.login(normalizedUsername, password)
      if (!('user' in response)) {
        setAdminMfaChallenge(response)
        return
      }
      completeSignIn(response)
    } catch (submissionError) {
      if (mode === 'signup' && submissionError instanceof ApiError && submissionError.status === 409 && submissionError.code === 'ACCOUNT_EXISTS') {
        setRoleToAdd(role as SignupRole)
        setLoginMessage('This account already exists. Sign in to add your selected role.')
        setMode('login')
      } else if (submissionError instanceof ApiError && ['ADMIN_ACCESS_PENDING', 'ADMIN_ACCESS_REJECTED', 'ADMIN_ACCESS_DEACTIVATED'].includes(submissionError.code ?? '')) {
        notifyError(submissionError.serverMessage ?? submissionError.message)
      } else {
        notifyError(submissionError instanceof Error ? submissionError.message : c.messages.genericFailure)
      }
    } finally {
      setIsSubmitting(false)
    }
  }

  const isSignup = mode === 'signup'
  const isReset = mode === 'reset'
  const isRoleChoice = mode === 'role-choice'
  const story = isSignup ? c.story.signUp : c.story.signIn
  if (isRoleChoice) return <section className="auth-screen">
    <div className="auth-story">
      <button className="auth-story-brand" onClick={() => navigate('home')} aria-label={c.shared.homeAriaLabel}>
        <img className="brand-mark" src="/urban-tanker-mark.png" width={512} height={512} decoding="async" alt="" aria-hidden="true" />
        <span>{c.shared.brandPrefix}<b>{c.shared.brandName}</b></span>
      </button>
      <div className="auth-story-content"><p className="eyebrow">{c.shared.eyebrow}</p><h1>{c.story.signIn.titleLead}<em>{c.story.signIn.titleEmphasis}</em></h1><p>{c.story.signIn.copy}</p></div>
      <div className="auth-orbit" aria-hidden="true" />
    </div>
    <div className="auth-panel"><div className="auth-panel-inner">
      <p className="eyebrow">CHOOSE A WORKSPACE</p><h2>Where would you like to go?</h2><p className="auth-intro">This account has access to more than one role. Select the workspace you want to open.</p>
      <form className="auth-form" onSubmit={submit}>
        <div className="signup-role-grid" role="group" aria-label="Available workspaces">
          {roleChoices.map((availableRole) => {
            const option = signupRoles.find((candidate) => candidate.role === availableRole)
            const label = option?.label ?? 'Dispatcher'
            return <button key={availableRole} type="button" className={`signup-role-card${role === availableRole ? ' is-selected' : ''}`} aria-pressed={role === availableRole} onClick={() => setRole(availableRole)}><strong>{label}</strong><span>{option?.description ?? 'Coordinate deliveries and dispatch.'}</span></button>
          })}
        </div>
        <button className="button button-primary button-large" type="submit" disabled={isSubmitting}>{isSubmitting ? 'Please wait…' : 'Continue'} <ArrowRight size={15} /></button>
      </form>
    </div></div>
  </section>
  if (mode === 'set-password') {
    return <PasswordResetForm
      onSubmit={submit}
      onBack={() => {
        setRecoveryAccessToken('')
        setPassword('')
        setConfirmPassword('')
        changeMode('login')
      }}
      password={password}
      setPassword={setPassword}
      confirmPassword={confirmPassword}
      setConfirmPassword={setConfirmPassword}
      showPassword={showPassword}
      setShowPassword={setShowPassword}
    />
  }
  return (
    <section className="auth-screen">
      <div className="auth-story">
        <button className="auth-story-brand" onClick={() => navigate('home')} aria-label={c.shared.homeAriaLabel}>
          <img className="brand-mark" src="/urban-tanker-mark.png" width={512} height={512} decoding="async" alt="" aria-hidden="true" />
          <span>{c.shared.brandPrefix}<b>{c.shared.brandName}</b></span>
        </button>
        <div className="auth-story-content">
          <p className="eyebrow">{c.shared.eyebrow}</p>
          <h1>{story.titleLead}<em>{story.titleEmphasis}</em></h1>
          <p>{story.copy}</p>
          <div className="auth-proof"><ShieldCheck size={18} /><span>{c.shared.proof}</span></div>
        </div>
        <div className="auth-orbit" aria-hidden="true" />
      </div>
      <div className="auth-panel">
        <button className="back-link" onClick={() => navigate('home')}><ArrowLeft size={14} /> {c.shared.backToHome}</button>
        <div className="auth-panel-inner">
          <p className="eyebrow">{isSignup ? c.panel.eyebrow.signUp : isReset ? 'PASSWORD RECOVERY' : c.panel.eyebrow.signIn}</p>
          <h2>{isSignup ? c.panel.title.signUp : isReset ? c.panel.title.reset : c.panel.title.signIn}</h2>
          <p className="auth-intro">{isSignup ? c.panel.intro.signUp : isReset ? c.panel.intro.reset : c.panel.intro.signIn}</p>
          {loginMessage && <p className="login-message" role="status">{loginMessage}</p>}
          {!isSignup && !isReset && googleSignInEnabled && <>
            <button className="google-button" onClick={() => notifyInfo(c.google.note)}>{c.google.button} <span aria-hidden="true">{c.google.mark}</span></button>
            <p className="provider-note">{c.google.note}</p>
            <div className="or-divider"><span>{c.google.divider}</span></div>
          </>}
          <form className="auth-form" onSubmit={submit} noValidate>
            {isSignup && <>
              <label htmlFor="signup-name">{c.fields.fullName.label}</label>
              <input id="signup-name" value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" placeholder={c.fields.fullName.placeholder} maxLength={60} required />
              <label htmlFor="signup-phone">{c.fields.phone.label}</label>
              <input id="signup-phone" value={phone} onChange={(event) => { setPhone(event.target.value.replace(/\D/g, '').slice(0, 10)); setPhoneChallengeId(''); setPhoneOtp(''); setPhoneChannel(null) }} type="tel" inputMode="numeric" autoComplete="tel" placeholder={c.fields.phone.placeholder} maxLength={10} required disabled={requestingCode !== null} />
              <button className="button button-quiet signup-code-button" type="button" onClick={() => void requestPhoneCode()} disabled={requestingCode !== null || isSubmitting}>{requestingCode === 'phone' ? 'Sending mobile code…' : phoneChallengeId ? 'Resend mobile code' : 'Send mobile code'}</button>
              {phoneChallengeId && <div className="signup-code-entry">
                <p className="signup-code-status" role="status">{phoneOtp ? 'Mobile code entered. It will be checked when you create your account.' : `Code sent by ${phoneChannel === 'whatsapp' ? 'WhatsApp' : 'SMS'}.`}</p>
                <button className="signup-code-link" type="button" onClick={() => setOtpDialog({ channel: 'mobile', destination: `+91 ${phone}`, deliveryMethod: phoneChannel ?? undefined })}>{phoneOtp ? 'Change mobile code' : 'Enter mobile code'}</button>
              </div>}
              <label htmlFor="signup-role">{c.fields.accountType.label}</label>
              <select id="signup-role" className="signup-role-select" value={role} onChange={(event) => setRole(event.target.value as SignupRole)}>
                {signupRoles.map((option) => <option key={option.role} value={option.role}>{option.label}</option>)}
              </select>
              <p className="signup-role-description">{signupRoles.find((option) => option.role === role)?.description}</p>
            </>}
            <label htmlFor="login-username">{isSignup ? c.fields.email.label : isReset ? c.fields.email.label : c.fields.usernameOrEmail.label}</label>
            <input id="login-username" value={username} onChange={(event) => { setUsername(event.target.value); if (isSignup) { setEmailChallengeId(''); setEmailOtp('') } }} type={isSignup || isReset ? 'email' : 'text'} autoComplete="username" autoCapitalize="none" spellCheck="false" placeholder={isSignup || isReset ? c.fields.email.placeholder : 'Mobile number, email or username'} maxLength={isSignup ? 160 : undefined} required={isSignup || isReset} disabled={isSignup && requestingCode !== null} />
            {isSignup && <>
              <button className="button button-quiet signup-code-button" type="button" onClick={() => void requestEmailCode()} disabled={requestingCode !== null || isSubmitting}>{requestingCode === 'email' ? 'Sending email code…' : emailChallengeId ? 'Resend email code' : 'Send email code'}</button>
              {emailChallengeId && <div className="signup-code-entry">
                <p className="signup-code-status" role="status">{emailOtp ? 'Email code entered. It will be checked when you create your account.' : `Code sent to ${username.trim().toLowerCase()}.`}</p>
                <button className="signup-code-link" type="button" onClick={() => setOtpDialog({ channel: 'email', destination: username.trim().toLowerCase() })}>{emailOtp ? 'Change email code' : 'Enter email code'}</button>
              </div>}
            </>}
            {!isReset && <>
              <label htmlFor="login-password">{c.fields.password.label}</label>
              <span className="password-field">
                <input id="login-password" value={password} onChange={(event) => setPassword(event.target.value)} type={showPassword ? 'text' : 'password'} autoComplete={isSignup ? 'new-password' : 'current-password'} placeholder={isSignup ? c.fields.password.placeholderSignUp : c.fields.password.placeholderSignIn} required />
                <button type="button" onClick={() => setShowPassword((visible) => !visible)} aria-label={showPassword ? c.shared.hidePassword : c.shared.showPassword}>{showPassword ? <EyeOff size={16} /> : <Eye size={16} />}</button>
              </span>
            </>}
            <button className="button button-primary button-large" type="submit" disabled={isSubmitting}>
              {isSubmitting ? 'Please wait…' : isSignup ? c.actions.createAccount : isReset ? c.actions.sendReset : c.actions.logIn}
              {!isSubmitting && (isSignup ? <ArrowRight size={15} /> : <LogIn size={15} />)}
            </button>
          </form>
          <div className="auth-links">
            {!isSignup && !isReset && <button type="button" onClick={() => changeMode('reset')}>{c.actions.forgotPassword}</button>}
            {isReset && <button type="button" onClick={() => changeMode('login')}>{c.shared.backToLogin}</button>}
            {!isReset && <span className="auth-switch">
              <span>{c.actions.separator}</span> <span>{isSignup ? c.actions.alreadyHaveAccount : c.actions.newHere}</span>
              <button type="button" onClick={() => changeMode(isSignup ? 'login' : 'signup')}>{isSignup ? c.actions.logIn : c.actions.createAnAccount}</button>
            </span>}
            {!isSignup && !isReset && featureFlags.data?.admin_approval_required_enabled === true && <button type="button" onClick={() => navigate('request-admin-access')}>Request admin access</button>}
          </div>
        </div>
      </div>
      {otpDialog && <SignupOtpDialog
        key={`${otpDialog.channel}-${otpDialog.destination}`}
        channel={otpDialog.channel}
        destination={otpDialog.destination}
        deliveryMethod={otpDialog.deliveryMethod}
        onClose={() => setOtpDialog(null)}
        onUseCode={(code) => {
          if (otpDialog.channel === 'mobile') setPhoneOtp(code)
          else setEmailOtp(code)
          setOtpDialog(null)
        }}
      />}
      {adminMfaChallenge && <SignupOtpDialog
        key={adminMfaChallenge.challengeId}
        channel="email"
        destination={adminMfaChallenge.emailHint}
        title="Verify your admin account"
        message={`Enter the 6-digit code sent to ${adminMfaChallenge.emailHint}.`}
        note={`This code expires in ${Math.ceil(adminMfaChallenge.expiresInSeconds / 60)} minutes.`}
        submitLabel="Verify and sign in"
        busy={isSubmitting}
        onClose={() => setAdminMfaChallenge(null)}
        onUseCode={async (code) => {
          setIsSubmitting(true)
          try {
            await verifyAdminMfaCode(code)
          } finally {
            setIsSubmitting(false)
          }
        }}
      />}
    </section>
  )
}
