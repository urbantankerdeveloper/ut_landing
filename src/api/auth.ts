import { apiFetch } from './client'
import { feedbackContent } from '../content/feedback'
import type { WorkspaceRole } from '../stores/navigationStore'

export type ApiAuthRole = WorkspaceRole | 'driver'
export type ApiAuthUser = { id?: string; username?: string; email?: string; name: string; role: ApiAuthRole; roles?: ApiAuthRole[]; adminRole?: 'super_admin' | 'operations' | 'finance' | null; phone?: string; phoneVerified?: boolean; phoneVerificationRequired?: boolean; themeMode?: string; selfieRequired?: boolean }
export type AuthUser = Omit<ApiAuthUser, 'role' | 'roles' | 'username'> & { username: string; role: WorkspaceRole; roles?: WorkspaceRole[] }
export type AuthResponse = { accessToken?: string; refreshToken?: string; token?: string; user: AuthUser }
export type ApiAuthResponse = Omit<AuthResponse, 'user'> & { user: ApiAuthUser }
export type AdminMfaChallenge = { mfaRequired: true; challengeId: string; emailHint: string; expiresInSeconds: number; resendAfterSeconds?: number }
export type LoginResponse = AuthResponse | AdminMfaChallenge
export type PhoneVerifyChallenge = { challengeId: string; channel: 'whatsapp' | 'sms'; expiresInSeconds: number; resendAfterSeconds: number }
export type PhoneVerifyResult = { verified: true; phone: string; phoneVerified: true; challengeId: string }
export type SignupResponse = ApiAuthResponse
export type SignupVerificationResponse = { accessToken?: string; token?: string; approvalPending?: boolean; message?: string; user?: AuthResponse['user'] }
export type SignupPhoneChallenge = { challengeId: string; channel: 'whatsapp' | 'sms'; expiresInSeconds: number; resendAfterSeconds: number }
export type SignupEmailChallenge = { challengeId: string; expiresInSeconds: number; resendAfterSeconds: number }
export function toApiAuthRole(role: WorkspaceRole): ApiAuthRole {
  return role === 'deliveryPartner' ? 'driver' : role
}

export function normalizeAuthUser(user: ApiAuthUser): AuthUser {
  const role = user.role === 'driver' ? 'deliveryPartner' : user.role
  return {
    ...user,
    username: user.username ?? user.email ?? user.phone ?? user.id ?? '',
    role,
    roles: user.roles?.map((candidate) => candidate === 'driver' ? 'deliveryPartner' : candidate),
  }
}
export const authApi = {
  login: async (username: string, password: string) => {
    const response = await apiFetch<ApiAuthResponse | AdminMfaChallenge>('/auth/login', { method: 'POST', silent: true, successMessage: feedbackContent.success.signedIn, body: JSON.stringify(username.includes('@') ? { email: username, password } : { username, password }) })
    if ('mfaRequired' in response && response.mfaRequired) return response
    if (!('user' in response) || !response.user?.role) throw new Error('The server did not return a valid account role.')
    return { ...response, user: normalizeAuthUser(response.user) }
  },
  verifyAdminMfa: async (payload: { challengeId: string; otp: string }) => {
    const response = await apiFetch<ApiAuthResponse>('/auth/email/admin-mfa/verify-otp', { method: 'POST', silent: true, body: JSON.stringify(payload) })
    if (!response.user?.role) throw new Error('The server did not return a valid account role.')
    return { ...response, user: normalizeAuthUser(response.user) }
  },
  me: async () => {
    const response = await apiFetch<ApiAuthResponse>('/auth/me', { method: 'GET', silent: true })
    return { ...response, user: normalizeAuthUser(response.user) }
  },
  profileSelfie: () => apiFetch<{ url: string; expiresInSeconds: number }>('/customer/profile/selfie', { method: 'GET', silent: true }),
  requestPhoneVerification: (phone: string) => apiFetch<PhoneVerifyChallenge>('/auth/phone/verify/request', { method: 'POST', silent: true, body: JSON.stringify({ phone }) }),
  confirmPhoneVerification: (phone: string, code: string) => apiFetch<PhoneVerifyResult>('/auth/phone/verify/confirm', { method: 'POST', silent: true, body: JSON.stringify({ phone, code }) }),
  requestEmailLinkCode: (email: string) => apiFetch<{ challengeId: string }>('/auth/email/link/request-otp', { method: 'POST', silent: true, body: JSON.stringify({ email }) }),
  confirmEmailLinkCode: (payload: { email: string; challengeId: string; otp: string }) => apiFetch<{ email: string; challengeId: string }>('/auth/email/link/verify-otp', { method: 'POST', silent: true, body: JSON.stringify(payload) }),
  uploadProfileSelfie: (photo: Uint8Array) => {
    const body = new ArrayBuffer(photo.byteLength)
    new Uint8Array(body).set(photo)
    return apiFetch<{ capturedAt: string }>('/customer/profile/selfie', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body })
  },
  requestSignupPhoneCode: (phone: string) => apiFetch<SignupPhoneChallenge>('/auth/phone/request-otp', { method: 'POST', silent: true, body: JSON.stringify({ phone }) }),
  requestSignupEmailCode: (email: string) => apiFetch<SignupEmailChallenge>('/auth/email/signup/request-otp', { method: 'POST', silent: true, body: JSON.stringify({ email }) }),
  signup: (payload: { email: string; password: string; name: string; phone: string; role: 'customer' | 'vendor' | 'driver' | 'admin'; phoneChallengeId: string; phoneOtp: string; emailChallengeId: string; emailOtp: string }) => apiFetch<SignupResponse>('/auth/signup', { method: 'POST', timeoutMs: 30_000, body: JSON.stringify(payload) }),
  addRole: (role: WorkspaceRole) => apiFetch<{ roles: ApiAuthRole[] }>('/auth/roles', { method: 'POST', silent: true, body: JSON.stringify({ role: toApiAuthRole(role) }) }),
  selectRole: async (role: WorkspaceRole) => {
    const response = await apiFetch<{ user: ApiAuthUser }>('/auth/select-role', { method: 'POST', silent: true, body: JSON.stringify({ role: toApiAuthRole(role) }) })
    return { ...response, user: normalizeAuthUser(response.user) }
  },
  verifySignupEmail: (payload: { email: string; challengeId: string; otp: string; name: string; phone?: string; phoneChallengeId?: string; phoneOtp?: string }) => apiFetch<SignupVerificationResponse>('/auth/email/verify-otp', { method: 'POST', silent: true, body: JSON.stringify(payload) }),
  passwordReset: (email: string) => apiFetch<{ accepted: boolean }>('/auth/password-reset', { method: 'POST', body: JSON.stringify({ email }) }),
  passwordUpdate: (accessToken: string, password: string) => apiFetch<{ updated: boolean }>('/auth/password-update', { method: 'POST', body: JSON.stringify({ accessToken, password }) }),
  refresh: async () => {
    const response = await apiFetch<ApiAuthResponse>('/auth/refresh', { method: 'POST', silent: true })
    return { ...response, user: normalizeAuthUser(response.user) }
  },
  logout: () => apiFetch<void>('/auth/logout', { method: 'POST', silent: true }),
}
