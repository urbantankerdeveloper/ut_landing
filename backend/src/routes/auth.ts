import { Router, type NextFunction, type Request, type Response } from 'express'
import crypto from 'node:crypto'
import { decodeJwt } from 'jose'
import { z } from 'zod'
import rateLimit from 'express-rate-limit'
import { authSupabase, supabase } from '../supabase.js'
import { requireAuth } from '../middleware/auth.js'
import { toE164IndianMobile } from '../lib/phone.js'
import { clientPlatformFromHeader, credentialsSchema, themeModeSchema } from '../lib/schemas.js'
import { isEmailConfigured, sendEmail } from '../services/providers.js'
import { sendTemplateWhatsApp } from '../services/whatsapp.js'
import { sendTemplateSms } from '../services/sms.js'
import { emailCodeEmail, passwordResetEmail } from '../services/signupEmail.js'
import { sendTemplateEmail } from '../services/emailTemplates.js'
import { hashOtp, otpMatches } from '../services/otp.js'
import { config } from '../config.js'
import { logger } from '../lib/logger.js'
import { isAllowedCorsOrigin } from '../lib/corsOrigins.js'
import { limiterStore } from '../services/scaling.js'
import { isPhoneVerificationRequired, isPhoneVerified, logPhoneVerificationAudit } from '../services/phoneVerification.js'
import { invalidateAuthProfile } from '../services/authCache.js'
import { signedDriverProfilePhotoUrl, signedProfileAvatarUrl } from '../services/profileAvatar.js'

const router = Router()
const minute = 60 * 1000
// Conservative send caps: 10 codes per phone and 30 requests per IP in a 24-hour window.
const phoneVerificationDailyPhoneLimit = 10
const phoneVerificationDailyIpLimit = 30
const bcryptPasswordMaxBytes = 72
const unmatchedLoginEmail = 'no-account@login.urbantanker.local'
const invalidCodeMessage = 'This verification code is invalid or expired.'
const incorrectCodeMessage = 'The verification code is incorrect.'
const verificationFailedMessage = 'The verification could not be completed. Try again shortly.'
const adminApprovalPendingMessage = 'Your account is waiting for approval from an existing admin.'
const signupFailedMessage = 'Registration could not be completed. Check your details or sign in to an existing account.'

export function createAuthRateLimit(
  options: NonNullable<Parameters<typeof rateLimit>[0]>,
  environment = config.NODE_ENV,
) {
  if (environment === 'development') {
    return (_request: Request, _response: Response, next: NextFunction) => next()
  }
  return rateLimit(options)
}

const otpRequestLimit = createAuthRateLimit({ windowMs: 10 * minute, limit: 5, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:otp-request:', 'memory'), message: { error: 'Too many OTP requests. Try again later.' } })
const otpPhoneLimit = createAuthRateLimit({ windowMs: 10 * minute, limit: 3, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:otp-phone:', 'memory'), keyGenerator: (request) => `phone:${phoneLimitKey(request.body?.phone)}`, message: { error: 'Too many OTP requests for this number. Try again later.' } })
const loginLimit = createAuthRateLimit({ windowMs: 15 * minute, limit: 20, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:login:', 'memory'), message: { error: 'Too many login attempts. Try again later.' } })
const loginAccountLimit = createAuthRateLimit({ windowMs: 15 * minute, limit: 10, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:login-account:', 'memory'), keyGenerator: (request) => `account:${loginAccountKey(request.body)}`, message: { error: 'Too many login attempts for this account. Try again later.' } })
const signupLimit = createAuthRateLimit({ windowMs: 15 * minute, limit: 5, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:signup:', 'memory'), message: { error: 'Too many registration attempts. Try again later.' } })
const signupPhoneLimit = createAuthRateLimit({ windowMs: 60 * minute, limit: 3, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:signup-phone:', 'memory'), keyGenerator: (request) => `signup:${phoneLimitKey(request.body?.phone)}`, message: { error: 'Too many registration attempts for this mobile number. Try again later.' } })
const passwordResetLimit = createAuthRateLimit({ windowMs: 15 * minute, limit: 5, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:password-reset:', 'memory'), message: { error: 'Too many password reset requests. Try again later.' } })
const passwordResetEmailLimit = createAuthRateLimit({ windowMs: 60 * minute, limit: 3, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:password-reset-email:', 'memory'), keyGenerator: (request) => `reset:${normalizeIdentifier(request.body?.email)}`, handler: (_request, response) => { response.status(202).json({ accepted: true }) } })
const passwordUpdateLimit = createAuthRateLimit({ windowMs: 15 * minute, limit: 10, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:password-update:', 'memory'), message: { error: 'Too many password update attempts. Try again later.' } })
const phoneOtpVerifyLimit = createAuthRateLimit({ windowMs: 15 * minute, limit: 20, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:phone-otp-verify:', 'memory'), message: { error: 'Too many verification attempts. Try again later.' } })
const phoneVerifyUserRequestLimit = createAuthRateLimit({ windowMs: 10 * minute, limit: 3, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:phone-verify-user:', 'memory'), keyGenerator: (request) => `user:${request.authUser!.id}`, message: { error: 'Too many phone verification codes requested. Try again later.' } })
const phoneVerifyUserConfirmLimit = createAuthRateLimit({ windowMs: 15 * minute, limit: 20, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:phone-verify-confirm-user:', 'memory'), keyGenerator: (request) => `user:${request.authUser!.id}`, message: { error: 'Too many phone verification attempts. Try again later.' } })
const phoneVerifyDailyPhoneLimit = createAuthRateLimit({ windowMs: 24 * 60 * minute, limit: phoneVerificationDailyPhoneLimit, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:phone-verify-daily-phone:', 'memory'), keyGenerator: (request) => `phone:${phoneLimitKey(request.body?.phone)}`, message: { error: 'Daily phone verification code limit reached. Try again tomorrow.' } })
const phoneVerifyDailyIpLimit = createAuthRateLimit({ windowMs: 24 * 60 * minute, limit: phoneVerificationDailyIpLimit, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:phone-verify-daily-ip:', 'memory'), message: { error: 'Daily phone verification request limit reached. Try again tomorrow.' } })
const emailOtpRequestLimit = createAuthRateLimit({ windowMs: 10 * minute, limit: 10, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:email-otp-request:', 'memory'), message: { error: 'Too many code requests. Try again later.' } })
const emailOtpEmailLimit = createAuthRateLimit({ windowMs: 15 * minute, limit: 5, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:email-otp-email:', 'memory'), keyGenerator: (request) => `email:${normalizeIdentifier(request.body?.email)}`, message: { error: 'Too many codes requested for this email. Try again later.' } })
const emailOtpVerifyLimit = createAuthRateLimit({ windowMs: 15 * minute, limit: 20, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:email-otp-verify:', 'memory'), message: { error: 'Too many verification attempts. Try again later.' } })
const resendConfirmationLimit = createAuthRateLimit({ windowMs: 60 * minute, limit: 3, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:auth:resend-confirmation:', 'memory'), keyGenerator: (request) => `resend:${normalizeIdentifier(request.body?.email)}`, handler: (_request, response) => { response.status(202).json({ accepted: true }) } })

const authApiLimit = createAuthRateLimit({
  windowMs: 15 * minute,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  store: limiterStore('rl:auth:api:', 'memory'),
  message: { error: 'Too many authentication requests. Try again later.' },
})
router.use(authApiLimit)

function normalizeIdentifier(value: unknown) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}
function phoneLimitKey(value: unknown) {
  const raw = typeof value === 'string' ? value : ''
  return toE164IndianMobile(raw) ?? raw.replace(/\D/g, '')
}
function loginAccountKey(body: unknown) {
  const source = (typeof body === 'object' && body ? body : {}) as { email?: unknown; phone?: unknown; username?: unknown }
  return normalizeIdentifier(source.email) || phoneLimitKey(source.phone) || normalizeIdentifier(source.username)
}
export function escapeIlike(value: string) {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}
export function passwordWithinBcryptLimit(value: string) {
  return Buffer.byteLength(value, 'utf8') <= bcryptPasswordMaxBytes
}
export function adminRegistrationKeyMatches(candidate: string | undefined) {
  if (!candidate || !config.ADMIN_REGISTRATION_KEY) return false
  const candidateBuffer = Buffer.from(candidate)
  const configuredBuffer = Buffer.from(config.ADMIN_REGISTRATION_KEY)
  return candidateBuffer.length === configuredBuffer.length
    && crypto.timingSafeEqual(candidateBuffer, configuredBuffer)
}
export function hashMpinForUser(userId: string, pin: string) {
  return crypto.createHmac('sha256', config.OTP_HMAC_SECRET)
    .update(`urban-tanker:mpin:v1:${userId}:${pin}`)
    .digest('hex')
}
export function refreshTokenForClient(platform: string | undefined, refreshToken: string): { refreshToken?: string } {
  return platform === 'mobile' ? { refreshToken } : {}
}
export function hasRecoveryClaim(accessToken: string) {
  const segment = accessToken.split('.')[1]
  if (!segment) return false
  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
  } catch {
    return false
  }
  const amr = (claims as { amr?: unknown } | null)?.amr
  return Array.isArray(amr) && amr.some((entry) => entry === 'recovery' || (typeof entry === 'object' && entry !== null && (entry as { method?: unknown }).method === 'recovery'))
}

function parseCookies(header: string | undefined) { return Object.fromEntries((header ?? '').split(';').map((part) => part.trim().split('=').map(decodeURIComponent)).filter(([key, value]) => key && value)) }
const refreshCookieSecurity = config.NODE_ENV === 'production' ? '; Secure' : ''
const refreshCookieSameSite = config.NODE_ENV === 'production' ? 'None' : 'Lax'
function setRefreshCookie(response: Response, token: string) { response.setHeader('Set-Cookie', `refresh_token=${encodeURIComponent(token)}; HttpOnly; Path=/api/auth; SameSite=${refreshCookieSameSite}; Max-Age=2592000${refreshCookieSecurity}`) }
function clearRefreshCookie(response: Response) { response.setHeader('Set-Cookie', `refresh_token=; HttpOnly; Path=/api/auth; SameSite=${refreshCookieSameSite}; Max-Age=0${refreshCookieSecurity}`) }
function originAllowed(request: Request) {
  const origin = request.header('origin')
  return isAllowedCorsOrigin(origin, [config.FRONTEND_ORIGIN, ...config.CORS_ORIGINS], config.NODE_ENV)
}
function refreshTokenFromRequest(request: Request) {
  const bodyToken = typeof request.body?.refreshToken === 'string' ? request.body.refreshToken : undefined
  return bodyToken || parseCookies(request.headers.cookie).refresh_token
}
function bearerToken(request: Request) {
  return request.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]
}
function logFailure(event: string, requestId: unknown, detail?: string) {
  logger.error(event, { requestId, error: detail })
}
function mailErrorCode(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : 'unknown'
}
function mailFailureFields(error: unknown) {
  const details = error && typeof error === 'object'
    ? error as { responseCode?: unknown; command?: unknown }
    : {}
  const usingResend = config.EMAIL_PROVIDER === 'resend'
  return {
    deliveryProvider: usingResend ? 'resend' : 'smtp',
    ...(!usingResend ? {
      smtpHost: config.SMTP_HOST,
      smtpPort: config.SMTP_PORT,
      smtpSecure: config.SMTP_SECURE,
    } : {}),
    errorCode: mailErrorCode(error),
    providerResponseCode: typeof details.responseCode === 'number' ? details.responseCode : undefined,
    smtpCommand: !usingResend && typeof details.command === 'string' ? details.command : undefined,
  }
}

const phoneSchema = z.string().regex(/^[6-9]\d{9}$/)
const duplicatePhoneMessage = 'This mobile number is already registered. Try signing in instead.'
const phoneVerificationExpiredSeconds = 5 * 60
const publicSignupRoleSchema = z.enum(['customer', 'vendor', 'driver', 'admin'])
const selectableRoleSchema = z.enum(['customer', 'vendor', 'driver', 'admin', 'dispatcher'])
export const signupSchema = z.object({
  name: z.string().trim().min(2).max(60),
  phone: phoneSchema,
  email: z.string().trim().toLowerCase().email().max(160),
  password: z.string().min(8).refine(passwordWithinBcryptLimit, 'Password must be 72 bytes or fewer.'),
  role: publicSignupRoleSchema,
  phoneChallengeId: z.string().uuid(),
  phoneOtp: z.string().regex(/^\d{6}$/),
  emailChallengeId: z.string().uuid().optional(),
  emailOtp: z.string().regex(/^\d{6}$/).optional(),
}).refine(
  (signup) => Boolean(signup.emailChallengeId) === Boolean(signup.emailOtp),
  { message: 'Provide both email verification fields or omit both.' },
)

async function fetchProfileRoles(response: Response, userId: string): Promise<string[] | null> {
  const { data, error } = await supabase
    .from('profile_roles')
    .select('role')
    .eq('profile_id', userId)
  if (error) {
    logFailure('auth.roles_lookup_failed', response.locals.requestId, error.message)
    response.status(500).json({ error: 'Account roles are unavailable.' })
    return null
  }
  const roleOrder = ['customer', 'vendor', 'driver', 'admin', 'dispatcher']
  return [...new Set((data ?? []).map((item) => item.role))]
    .sort((left, right) => roleOrder.indexOf(left) - roleOrder.indexOf(right))
}

function requirePhoneVerifyDialogEnabled(_request: Request, response: Response, next: NextFunction) {
  if (!config.PHONE_VERIFY_DIALOG_ENABLED) {
    return response.status(404).json({ error: 'Phone verification is disabled.' })
  }
  return next()
}

function phoneVerificationAudit(request: Request, action: string, phone?: string, details: Record<string, unknown> = {}) {
  logPhoneVerificationAudit({
    action,
    userId: request.authUser!.id,
    ip: request.ip,
    phone,
    details,
  })
}

async function findVerifiedPhoneOwner(phone: string, exceptUserId?: string) {
  let query = supabase
    .from('profiles')
    .select('id')
    .eq('phone_e164', phone)
    .not('phone_verified_at', 'is', null)
  if (exceptUserId) query = query.neq('id', exceptUserId)
  return query.maybeSingle()
}

type OtpTemplate = 'booking_verification_otp' | 'user_registration_otp'
type PhoneOtpChannel = 'whatsapp' | 'sms'

async function claimOtpChallenge(
  phone: string,
  template: OtpTemplate,
  otp: string,
  options: { userId?: string; expiresInSeconds?: number } = {},
) {
  const { data, error } = await supabase.rpc('claim_guest_otp_challenge', {
    p_phone_e164: phone,
    p_template_key: template,
    p_otp_hash: hashOtp(otp),
    p_expires_at: new Date(Date.now() + (options.expiresInSeconds ?? 10 * 60) * 1000).toISOString(),
    p_resend_after_seconds: emailCodeResendAfterSeconds,
    p_user_id: options.userId ?? null,
  })
  const challenge = (data as Array<{
    challenge_id: string
    delivery_channel: string | null
    created_at: string
    expires_at: string
    is_new: boolean
  }> | null)?.[0]
  return { challenge, error }
}

async function sendPhoneOtp(phone: string, template: OtpTemplate, otp: string): Promise<PhoneOtpChannel | null> {
  try {
    const whatsapp = await sendTemplateWhatsApp(template, phone, { otp })
    if (whatsapp.queued) return 'whatsapp'
  } catch {
    logger.warn('otp.whatsapp_submission_exception')
  }
  if (!config.featureFlags.otp_sms_fallback_enabled) return null

  try {
    const sms = await sendTemplateSms(template, phone, { otp })
    return sms.queued ? 'sms' : null
  } catch {
    logger.warn('otp.sms_fallback_exception')
    return null
  }
}

async function issueOtpChallenge(
  response: Response,
  phone: string,
  template: OtpTemplate,
  options: { userId?: string; expiresInSeconds?: number } = {},
) {
  const otp = config.USE_DEFAULT_VERIFICATION_CODE ? config.DEFAULT_VERIFICATION_CODE : crypto.randomInt(100000, 1000000).toString()
  const { challenge, error } = await claimOtpChallenge(phone, template, otp, options)
  if (error || !challenge) {
    logFailure('otp.challenge_lookup_failed', response.locals.requestId)
    return response.status(500).json({ error: 'OTP could not be created.' })
  }
  if (!challenge.is_new) {
    if (challenge.delivery_channel !== 'whatsapp' && challenge.delivery_channel !== 'sms') {
      return response.status(503).json({ error: 'OTP delivery is still being processed. Try again shortly.' })
    }
    const expiresInSeconds = Math.max(0, Math.ceil((Date.parse(challenge.expires_at) - Date.now()) / 1000))
    const resendAfterSeconds = Math.max(0, emailCodeResendAfterSeconds - Math.floor((Date.now() - Date.parse(challenge.created_at)) / 1000))
    return response.status(202).json({
      challengeId: challenge.challenge_id,
      channel: challenge.delivery_channel,
      expiresInSeconds,
      resendAfterSeconds,
    })
  }

  let channel: PhoneOtpChannel | null = 'whatsapp'
  if (!config.USE_DEFAULT_VERIFICATION_CODE) {
    channel = await sendPhoneOtp(phone, template, otp)
    if (!channel) {
      await supabase.from('guest_otp_challenges').delete().eq('id', challenge.challenge_id)
      logFailure('otp.delivery_failed', response.locals.requestId)
      return response.status(503).json({ error: 'OTP delivery failed.' })
    }
  }
  const { error: channelError } = await supabase
    .from('guest_otp_challenges')
    .update({ delivery_channel: channel })
    .eq('id', challenge.challenge_id)
  if (channelError) {
    logFailure('otp.delivery_channel_update_failed', response.locals.requestId)
    return response.status(500).json({ error: 'OTP delivery could not be confirmed.' })
  }
  return response.status(202).json({
    challengeId: challenge.challenge_id,
    channel,
    expiresInSeconds: Math.max(0, Math.ceil((Date.parse(challenge.expires_at) - Date.now()) / 1000)),
    resendAfterSeconds: emailCodeResendAfterSeconds,
  })
}

// Signup never fails because phone delivery is unavailable; email verification can continue.
async function sendPhoneOtpBestEffort(
  requestId: unknown,
  phone: string,
  template: OtpTemplate = 'user_registration_otp',
  userId?: string,
): Promise<{ sent: boolean; challengeId: string | null; channel: PhoneOtpChannel | null }> {
  const otp = config.USE_DEFAULT_VERIFICATION_CODE ? config.DEFAULT_VERIFICATION_CODE : crypto.randomInt(100000, 1000000).toString()
  const { challenge, error } = await claimOtpChallenge(phone, template, otp, { userId })
  if (error || !challenge) {
    logFailure('signup.phone_challenge_lookup_failed', requestId)
    return { sent: false, challengeId: null, channel: null }
  }
  if (!challenge.is_new) {
    if (challenge.delivery_channel !== 'whatsapp' && challenge.delivery_channel !== 'sms') {
      return { sent: false, challengeId: null, channel: null }
    }
    return {
      sent: true,
      challengeId: challenge.challenge_id,
      channel: challenge.delivery_channel,
    }
  }

  const channel = config.USE_DEFAULT_VERIFICATION_CODE
    ? 'whatsapp'
    : await sendPhoneOtp(phone, template, otp)
  if (channel) {
    const { error: channelError } = await supabase
      .from('guest_otp_challenges')
      .update({ delivery_channel: channel })
      .eq('id', challenge.challenge_id)
    if (!channelError) return { sent: true, challengeId: challenge.challenge_id, channel }
    logFailure('signup.phone_delivery_channel_update_failed', requestId)
  }
  await supabase.from('guest_otp_challenges').delete().eq('id', challenge.challenge_id)
  logFailure('signup.phone_delivery_failed', requestId)
  return { sent: false, challengeId: null, channel: null }
}

// The attempt counter is incremented atomically in SQL before the code is compared, so guesses cannot race past the limit.
async function passesChallengeAttempt(
  response: Response,
  challengeId: string,
  phone: string,
  otp: string,
  userId?: string,
): Promise<boolean> {
  const { data, error } = await supabase.rpc(
    userId ? 'consume_user_phone_otp_attempt' : 'consume_guest_otp_attempt',
    userId
      ? { p_challenge_id: challengeId, p_phone: phone, p_user_id: userId }
      : { p_challenge_id: challengeId, p_phone: phone },
  )
  if (error) {
    logFailure('otp.attempt_failed', response.locals.requestId, error.message)
    response.status(500).json({ error: verificationFailedMessage })
    return false
  }
  const row = (data as Array<{ otp_hash: string }> | null)?.[0]
  if (!row) {
    response.status(400).json({ error: invalidCodeMessage })
    return false
  }
  if (!otpMatches(row.otp_hash, otp)) {
    response.status(400).json({ error: incorrectCodeMessage })
    return false
  }
  return true
}

async function markChallengeVerified(response: Response, challengeId: string, userId?: string): Promise<boolean> {
  let query = supabase
    .from('guest_otp_challenges')
    .update({ verified_at: new Date().toISOString() })
    .eq('id', challengeId)
    .is('verified_at', null)
    .gt('expires_at', new Date().toISOString())
  query = userId ? query.eq('user_id', userId) : query.is('user_id', null)
  const { data, error } = await query.select('id').maybeSingle()
  if (error) {
    logFailure('otp.consume_failed', response.locals.requestId, error.message)
    response.status(500).json({ error: verificationFailedMessage })
    return false
  }
  if (!data) {
    response.status(400).json({ error: invalidCodeMessage })
    return false
  }
  return true
}

type EmailCodePurpose = 'sign_in' | 'signup' | 'link' | 'booking' | 'admin_mfa'
type EmailChallengeRow = { otp_hash: string; purpose: EmailCodePurpose; user_id: string | null }
type AuthUserLookup = { user: { id: string; email_confirmed: boolean } | null; error: string | null }

const emailCodeExpiresInSeconds = 600
const emailCodeResendAfterSeconds = 30
const emailSchema = z.string().trim().toLowerCase().email()
const emailCodeSchema = z.string().regex(/^\d{6}$/)

async function authUserForEmail(email: string): Promise<AuthUserLookup> {
  const { data, error } = await supabase.rpc('auth_user_by_email', { p_email: email })
  if (error) return { user: null, error: error.message }
  return { user: (data as Array<{ id: string; email_confirmed: boolean }> | null)?.[0] ?? null, error: null }
}

type IssuedEmailCode = { ok: true; challengeId: string } | { ok: false; status: number; error: string }

async function issueEmailCode(requestId: unknown, email: string, purpose: EmailCodePurpose, userId: string | null): Promise<IssuedEmailCode> {
  if (!isEmailConfigured()) return { ok: false, status: 503, error: 'Email delivery is not configured. Set RESEND_API_KEY and MAIL_FROM, or SMTP_USER, SMTP_PASSWORD, and MAIL_FROM.' }
  const otp = config.USE_DEFAULT_VERIFICATION_CODE ? config.DEFAULT_VERIFICATION_CODE : crypto.randomInt(100000, 1000000).toString()
  const { data: challenge, error } = await supabase
    .from('email_otp_challenges')
    .insert({ email, purpose, user_id: userId, otp_hash: hashOtp(otp), expires_at: new Date(Date.now() + emailCodeExpiresInSeconds * 1000).toISOString() })
    .select('id')
    .single()
  if (error || !challenge) {
    logFailure('email.challenge_create_failed', requestId, error?.message)
    return { ok: false, status: 500, error: 'The verification code could not be created.' }
  }
  // Same as WhatsApp: the default-code mode skips real delivery (local and test only, enforced in config).
  if (config.USE_DEFAULT_VERIFICATION_CODE) return { ok: true, challengeId: challenge.id }
  try {
    let delivery
    if (purpose === 'signup') {
      delivery = await sendTemplateEmail('user_registration_otp', email, { otp })
    } else {
      const template = emailCodeEmail(otp, purpose)
      delivery = await sendEmail(email, template.subject, template.html)
    }
    if (!delivery.queued) throw new Error(delivery.reason)
  } catch (deliveryError) {
    const { error: cleanupError } = await supabase.from('email_otp_challenges').delete().eq('id', challenge.id)
    if (cleanupError) {
      logger.error('email.challenge_cleanup_failed', {
        requestId,
        errorCode: typeof cleanupError.code === 'string' ? cleanupError.code : 'unknown',
      })
    }
    logger.error('email.delivery_failed', {
      requestId,
      ...mailFailureFields(deliveryError),
    })
    return { ok: false, status: 502, error: 'The verification email could not be sent. Try again shortly.' }
  }
  return { ok: true, challengeId: challenge.id }
}

function isElevatedAdmin(profile: ProfileRow) {
  return profile.role === 'admin' && (
    profile.admin_role === 'super_admin' || profile.admin_role === 'finance'
  )
}

function maskEmail(email: string) {
  const [name, domain] = email.split('@')
  if (!name || !domain) return 'your registered email'
  return `${name.slice(0, 1)}***@${domain}`
}

async function issueAdminMfaChallenge(response: Response, profile: ProfileRow, email: string) {
  if (!email || !profile.admin_role) {
    return response.status(403).json({ error: 'Admin access is not configured for this account.' })
  }

  const issued = await issueEmailCode(response.locals.requestId, email, 'admin_mfa', profile.id)
  if (!issued.ok) return response.status(issued.status).json({ error: issued.error })
  return response.status(202).json({
    mfaRequired: true,
    challengeId: issued.challengeId,
    emailHint: maskEmail(email),
    expiresInSeconds: emailCodeExpiresInSeconds,
    resendAfterSeconds: emailCodeResendAfterSeconds,
  })
}

async function adminMfaSession(request: Request, response: Response, email: string, userId: string) {
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('id,role,admin_role,admin_approval_status,is_active,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,avatar_path')
    .eq('id', userId)
    .single()
  if (error || !profile) {
    logFailure('admin_mfa.profile_lookup_failed', response.locals.requestId, error?.message)
    return response.status(403).json({ error: 'Admin access is no longer available.' })
  }
  const currentProfile = profile as ProfileRow
  if (!isElevatedAdmin(currentProfile) || !(await adminAccessAllowed(response, currentProfile))) return

  const lookup = await authUserForEmail(email)
  if (lookup.error || !lookup.user || lookup.user.id !== userId) {
    logFailure('admin_mfa.user_lookup_failed', response.locals.requestId, lookup.error ?? 'email_user_mismatch')
    return response.status(403).json({ error: 'The admin sign-in challenge is no longer valid.' })
  }

  const session = await magicLinkSession(response, email)
  if (!session) return
  let claims: ReturnType<typeof decodeJwt>
  try {
    claims = decodeJwt(session.accessToken)
  } catch (error) {
    logFailure('admin_mfa.session_claims_invalid', response.locals.requestId, error instanceof Error ? error.message : String(error))
    const { error: revokeError } = await authSupabase.auth.admin.signOut(session.accessToken)
    if (revokeError) logFailure('admin_mfa.untracked_session_revoke_failed', response.locals.requestId, revokeError.message)
    return response.status(500).json({ error: 'A verified admin session could not be created.' })
  }
  const sessionId = typeof claims.session_id === 'string' ? claims.session_id : null
  const expiryMillis = typeof claims.exp === 'number' ? claims.exp * 1000 : Number.NaN
  const expiresAt = Number.isFinite(expiryMillis) ? new Date(expiryMillis).toISOString() : null
  if (!sessionId || !z.string().uuid().safeParse(sessionId).success || !expiresAt) {
    logFailure('admin_mfa.session_claims_missing', response.locals.requestId)
    const { error: revokeError } = await authSupabase.auth.admin.signOut(session.accessToken)
    if (revokeError) logFailure('admin_mfa.untracked_session_revoke_failed', response.locals.requestId, revokeError.message)
    return response.status(500).json({ error: 'A verified admin session could not be created.' })
  }
  const { error: mfaSessionError } = await supabase.from('admin_mfa_sessions').insert({
    session_id: sessionId,
    user_id: userId,
    expires_at: expiresAt,
  })
  if (mfaSessionError) {
    logFailure('admin_mfa.session_record_failed', response.locals.requestId, mfaSessionError.message)
    const { error: revokeError } = await authSupabase.auth.admin.signOut(session.accessToken)
    if (revokeError) logFailure('admin_mfa.untracked_session_revoke_failed', response.locals.requestId, revokeError.message)
    return response.status(500).json({ error: 'A verified admin session could not be created.' })
  }
  return sendSignedInUser(request, response, session, session.user, currentProfile, email)
}

// Same atomic attempt counting as the phone code. The purpose list is checked in SQL, so a signup code cannot be used for linking and the reverse.
async function consumeEmailChallenge(response: Response, challengeId: string, email: string, purposes: EmailCodePurpose[], otp: string): Promise<EmailChallengeRow | null> {
  const { data, error } = await supabase.rpc('consume_email_otp_attempt', { p_challenge_id: challengeId, p_email: email, p_purposes: purposes })
  if (error) {
    logFailure('email.attempt_failed', response.locals.requestId, error.message)
    response.status(500).json({ error: verificationFailedMessage })
    return null
  }
  const row = (data as EmailChallengeRow[] | null)?.[0]
  if (!row) {
    response.status(400).json({ error: invalidCodeMessage })
    return null
  }
  if (!otpMatches(row.otp_hash, otp)) {
    response.status(400).json({ error: incorrectCodeMessage })
    return null
  }
  return row
}

async function consumeAdminMfaChallenge(
  response: Response,
  challengeId: string,
  otp: string,
): Promise<{ email: string; user_id: string } | null> {
  const { data, error } = await supabase.rpc('consume_admin_mfa_otp_attempt', {
    p_challenge_id: challengeId,
  })
  if (error) {
    logFailure('admin_mfa.attempt_failed', response.locals.requestId, error.message)
    response.status(500).json({ error: verificationFailedMessage })
    return null
  }
  const row = (data as Array<{ otp_hash: string; email: string; user_id: string | null }> | null)?.[0]
  if (!row) {
    response.status(400).json({ error: invalidCodeMessage })
    return null
  }
  if (!otpMatches(row.otp_hash, otp)) {
    response.status(400).json({ error: incorrectCodeMessage })
    return null
  }
  if (!row.user_id) {
    response.status(400).json({ error: invalidCodeMessage })
    return null
  }
  if (!(await markEmailChallengeVerified(response, challengeId))) return null
  return { email: row.email, user_id: row.user_id }
}

async function markEmailChallengeVerified(response: Response, challengeId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('email_otp_challenges')
    .update({ verified_at: new Date().toISOString() })
    .eq('id', challengeId)
    .is('verified_at', null)
    .gt('expires_at', new Date().toISOString())
    .select('id')
    .maybeSingle()
  if (error) {
    logFailure('email.consume_failed', response.locals.requestId, error.message)
    response.status(500).json({ error: verificationFailedMessage })
    return false
  }
  if (!data) {
    response.status(400).json({ error: invalidCodeMessage })
    return false
  }
  return true
}

async function magicLinkSession(response: Response, email: string): Promise<{ accessToken: string; refreshToken: string; user: { id: string; email?: string | null } } | null> {
  const { data: link, error: linkError } = await authSupabase.auth.admin.generateLink({ type: 'magiclink', email })
  const tokenHash = link?.properties?.hashed_token
  if (linkError || !tokenHash) {
    logFailure('email.magiclink_failed', response.locals.requestId, linkError?.message)
    response.status(500).json({ error: 'A sign-in session could not be created.' })
    return null
  }
  const { data: verified, error: verifyError } = await authSupabase.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' })
  if (verifyError || !verified.session || !verified.user) {
    logFailure('email.magiclink_verify_failed', response.locals.requestId, verifyError?.message)
    response.status(500).json({ error: 'A sign-in session could not be created.' })
    return null
  }
  return { accessToken: verified.session.access_token, refreshToken: verified.session.refresh_token, user: { id: verified.user.id, email: verified.user.email } }
}

async function sendSignedInUser(request: Request, response: Response, session: { accessToken: string; refreshToken: string }, authUser: { id: string; email?: string | null }, profile: ProfileRow, fallbackUsername: string) {
  const roles = await fetchProfileRoles(response, profile.id)
  if (!roles) return
  const email = authUser.email?.endsWith('@phone.urbantanker.local') ? undefined : authUser.email ?? undefined
  const avatarField = await profileAvatarField(profile)
  setRefreshCookie(response, session.refreshToken)
  return response.json({
    accessToken: session.accessToken,
    ...refreshTokenForClient(request.header('x-client-platform'), session.refreshToken),
    user: {
      id: authUser.id,
      email,
      username: profile.username ?? email ?? fallbackUsername,
      name: profile.full_name,
      role: profile.role,
      roles,
      ...(profile.role === 'admin' ? { adminRole: profile.admin_role } : {}),
      themeMode: profile.theme_mode ?? 'system',
      selfieRequired: profile.selfie_required === true,
      ...phoneProfileFields(profile),
      ...avatarField,
    },
  })
}

type ProfileRow = {
  id: string
  role: string
  admin_role?: string | null
  full_name: string
  username: string | null
  phone_e164: string | null
  phone_verified: boolean | null
  phone_verified_at: string | null
  theme_mode: string | null
  selfie_required: boolean | null
  avatar_path?: string | null
  approval_status: string | null
  admin_approval_status?: string | null
  is_active?: boolean | null
}

async function profileAvatarField(profile: Pick<ProfileRow, 'id' | 'role' | 'avatar_path'>) {
  const avatarUrl = await signedProfileAvatarUrl(profile.avatar_path)
  if (avatarUrl) return { avatarUrl }
  if (profile.role !== 'driver') return {}
  const driverAvatarUrl = await signedDriverProfilePhotoUrl(profile.id)
  return driverAvatarUrl ? { avatarUrl: driverAvatarUrl } : {}
}

function blockUnapprovedAdminAccess(response: Response, profile: Pick<ProfileRow, 'role' | 'admin_role'> & { admin_approval_status?: string | null; is_active?: boolean | null }) {
  if (profile.role !== 'admin') return false
  if (profile.is_active === false) {
    response.status(403).json({
      code: 'ADMIN_ACCESS_DEACTIVATED',
      error: 'Your admin access has been deactivated',
    })
    return true
  }
  if (!profile.admin_role) return false
  if (profile.admin_approval_status === 'approved') return false
  const rejected = profile.admin_approval_status === 'rejected'
  response.status(403).json({
    code: rejected ? 'ADMIN_ACCESS_REJECTED' : 'ADMIN_ACCESS_PENDING',
    error: rejected
      ? 'Your admin access request was rejected'
      : 'Your admin access request is pending approval',
  })
  return true
}

async function adminAccessAllowed(response: Response, profile: ProfileRow) {
  if (profile.role !== 'admin') return true
  const { data, error } = await supabase
    .from('profiles')
    .select('admin_role,admin_approval_status,is_active')
    .eq('id', profile.id)
    .maybeSingle()
  if (error) {
    logFailure('auth.admin_approval_lookup_failed', response.locals.requestId, error.message)
    response.status(500).json({ error: verificationFailedMessage })
    return false
  }
  profile.admin_approval_status = data?.admin_approval_status ?? null
  profile.admin_role = data?.admin_role ?? null
  profile.is_active = data?.is_active ?? null
  return !blockUnapprovedAdminAccess(response, {
    role: profile.role,
    admin_role: data?.admin_role,
    admin_approval_status: data?.admin_approval_status,
    is_active: data?.is_active,
  })
}

async function driverAccessAllowed(response: Response, userId: string) {
  const { data: driver, error: driverError } = await supabase
    .from('drivers')
    .select('id,is_active,verification')
    .eq('profile_id', userId)
    .is('vendor_id', null)
    .maybeSingle()
  if (driverError) {
    logFailure('auth.driver_approval_lookup_failed', response.locals.requestId, driverError.message)
    response.status(500).json({ error: verificationFailedMessage })
    return false
  }
  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('approval_status')
    .eq('id', userId)
    .maybeSingle()
  if (profileError) {
    logFailure('auth.driver_profile_lookup_failed', response.locals.requestId, profileError.message)
    response.status(500).json({ error: verificationFailedMessage })
    return false
  }
  if (
    profile?.approval_status !== 'approved' ||
    driver?.verification !== 'approved' ||
    driver.is_active !== true
  ) {
    response.status(403).json({ error: 'Your delivery partner account is awaiting approval.' })
    return false
  }
  return true
}

function phoneProfileFields(profile: Pick<ProfileRow, 'phone_e164' | 'phone_verified' | 'phone_verified_at'>) {
  const phone = toE164IndianMobile(profile.phone_e164 ?? '')
  return {
    phone: phone?.slice(-10) ?? '',
    phoneVerified: profile.phone_verified === true || Boolean(profile.phone_verified_at),
  }
}

async function ensureVendorProfile(response: Response, profile: ProfileRow): Promise<boolean> {
  if (profile.role !== 'vendor' || !profile.phone_e164) return true
  const { data: vendor, error: lookupError } = await supabase
    .from('vendors')
    .select('id')
    .eq('owner_profile_id', profile.id)
    .maybeSingle()
  if (lookupError) {
    logFailure('auth.vendor_lookup_failed', response.locals.requestId, lookupError.message)
    response.status(500).json({ error: 'Vendor profile could not be checked.' })
    return false
  }
  if (vendor) return true
  const { error } = await supabase.from('vendors').insert({
    owner_profile_id: profile.id,
    business_name: profile.full_name.trim() || 'Vendor account setup required',
    phone_e164: profile.phone_e164,
    service_zone: 'Unassigned',
    verification: 'pending',
    is_online: false,
  })
  if (error) {
    logFailure('auth.vendor_create_failed', response.locals.requestId, error.message)
    response.status(500).json({ error: 'Vendor profile could not be created.' })
    return false
  }
  return true
}

router.post('/guest/request-otp', otpRequestLimit, otpPhoneLimit, async (request, response) => {
  const parsed = z.object({ phone: phoneSchema, email: emailSchema.optional() }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
  const phone = toE164IndianMobile(parsed.data.phone)
  if (!phone) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
  if (!parsed.data.email) return issueOtpChallenge(response, phone, 'booking_verification_otp')

  // With an email, the code goes to both channels. When WhatsApp is off, the email code alone verifies the booking.
  const phoneCode = await sendPhoneOtpBestEffort(response.locals.requestId, phone, 'booking_verification_otp')
  const emailCode = await issueEmailCode(response.locals.requestId, parsed.data.email, 'booking', null)
  if (!phoneCode.sent && !emailCode.ok) {
    return response.status(503).json({ error: 'Verification codes could not be sent. Check your mobile number and email, then try again.' })
  }
  return response.status(202).json({
    challengeId: phoneCode.challengeId,
    phoneOtpSent: phoneCode.sent,
    phoneOtpChannel: phoneCode.channel,
    emailChallengeId: emailCode.ok ? emailCode.challengeId : null,
    emailOtpSent: emailCode.ok,
    expiresInSeconds: emailCodeExpiresInSeconds,
  })
})

router.post('/partner/request-otp', otpRequestLimit, otpPhoneLimit, async (request, response) => {
  const parsed = z.object({ phone: phoneSchema }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
  const phone = toE164IndianMobile(parsed.data.phone)
  if (!phone) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
  return issueOtpChallenge(response, phone, 'user_registration_otp')
})

router.post('/partner/verify-otp', phoneOtpVerifyLimit, async (request, response) => {
  const parsed = z.object({
    challengeId: z.string().uuid(),
    phone: phoneSchema,
    otp: z.string().regex(/^\d{6}$/),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter the verification code sent to your mobile.' })
  const phone = toE164IndianMobile(parsed.data.phone)
  if (!phone) return response.status(400).json({ error: 'Enter the verification code sent to your mobile.' })
  if (!(await passesChallengeAttempt(response, parsed.data.challengeId, phone, parsed.data.otp))) return
  if (!(await markChallengeVerified(response, parsed.data.challengeId))) return
  response.json({ verified: true })
})

router.post('/booking/email-fallback', requireAuth, otpRequestLimit, otpPhoneLimit, async (request, response) => {
  const parsed = z.object({ phone: phoneSchema }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
  const phone = toE164IndianMobile(parsed.data.phone)
  if (!phone) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })

  const user = request.authUser!
  const email = user.email?.trim().toLowerCase()
  if (!email || !user.email_confirmed_at || email.endsWith('@guest.urbantanker.local')) {
    return response.status(403).json({ error: 'Email verification is unavailable for this account.' })
  }
  const issued = await issueEmailCode(response.locals.requestId, email, 'booking', user.id)
  if (!issued.ok) return response.status(issued.status).json({ error: issued.error })
  return response.status(202).json({
    emailChallengeId: issued.challengeId,
    emailOtpSent: true,
    expiresInSeconds: emailCodeExpiresInSeconds,
    resendAfterSeconds: emailCodeResendAfterSeconds,
  })
})

router.post('/guest/verify-otp', phoneOtpVerifyLimit, async (request, response) => {
  const parsed = z.object({
    challengeId: z.string().uuid().optional(),
    phone: phoneSchema,
    otp: z.string().regex(/^\d{6}$/).optional(),
    email: emailSchema.optional(),
    emailChallengeId: z.string().uuid().optional(),
    emailOtp: emailCodeSchema.optional(),
    name: z.string().min(2).max(60).optional(),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter the verification code sent to your mobile or email.' })
  if (!parsed.data.challengeId && !parsed.data.emailChallengeId) return response.status(400).json({ error: 'Enter the verification code sent to your mobile or email.' })
  if (parsed.data.challengeId && !parsed.data.otp) return response.status(400).json({ error: 'Enter the verification code sent to your mobile.' })
  if (parsed.data.emailChallengeId && (!parsed.data.email || !parsed.data.emailOtp)) return response.status(400).json({ error: 'Enter the verification code sent to your email.' })
  const phone = toE164IndianMobile(parsed.data.phone)
  if (!phone) return response.status(400).json({ error: 'Enter the verification code sent to your mobile.' })
  const verifiedBookingEmail = parsed.data.emailChallengeId ? parsed.data.email!.trim().toLowerCase() : undefined
  if (parsed.data.challengeId && !(await passesChallengeAttempt(response, parsed.data.challengeId, phone, parsed.data.otp!))) return
  if (parsed.data.emailChallengeId && !(await consumeEmailChallenge(response, parsed.data.emailChallengeId, parsed.data.email!, ['booking'], parsed.data.emailOtp!))) return
  if (parsed.data.challengeId && !(await markChallengeVerified(response, parsed.data.challengeId))) return
  if (parsed.data.emailChallengeId && !(await markEmailChallengeVerified(response, parsed.data.emailChallengeId))) return

  const name = parsed.data.name ?? 'Guest customer'
  if (parsed.data.challengeId) {
    const { data: matchedProfile, error: profileLookupError } = await supabase
      .from('profiles')
      .select('id,role,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,avatar_path')
      .eq('phone_e164', phone)
      .maybeSingle()
    if (profileLookupError) {
      logFailure('guest.profile_lookup_failed', response.locals.requestId, profileLookupError.message)
      return response.status(500).json({ error: 'The phone account could not be checked.' })
    }

    if (matchedProfile) {
      const profile = matchedProfile as ProfileRow
      if (profile.role !== 'customer') {
        return response.status(409).json({ error: 'This phone number is linked to a non-customer account.' })
      }

      if (!profile.phone_verified || !profile.phone_verified_at) {
        const { data: verifiedProfile, error: verifyProfileError } = await supabase
          .from('profiles')
          .update({ phone_verified: true, phone_verified_at: new Date().toISOString() })
          .eq('id', profile.id)
          .select('id,role,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,avatar_path')
          .single()
        if (verifyProfileError || !verifiedProfile) {
          logFailure('guest.profile_verify_failed', response.locals.requestId, verifyProfileError?.message)
          return response.status(500).json({ error: 'The phone account could not be verified.' })
        }
        Object.assign(profile, verifiedProfile)
      }

      const { data: existingUser, error: userError } = await authSupabase.auth.admin.getUserById(profile.id)
      if (userError || !existingUser.user?.email) {
        logFailure('guest.user_lookup_failed', response.locals.requestId, userError?.message)
        return response.status(403).json({ error: 'The phone account is unavailable.' })
      }
      if (verifiedBookingEmail && existingUser.user.email.toLowerCase().endsWith('@guest.urbantanker.local')) {
        const { error: bookingEmailError } = await authSupabase.auth.admin.updateUserById(profile.id, {
          app_metadata: { ...existingUser.user.app_metadata, booking_email: verifiedBookingEmail },
        })
        if (bookingEmailError) {
          logFailure('guest.booking_email_save_failed', response.locals.requestId, bookingEmailError.message)
          return response.status(500).json({ error: 'The verified booking email could not be saved.' })
        }
      }
      const { data: link, error: linkError } = await authSupabase.auth.admin.generateLink({
        type: 'magiclink',
        email: existingUser.user.email,
      })
      const tokenHash = link?.properties?.hashed_token
      if (linkError || !tokenHash) {
        logFailure('guest.magiclink_failed', response.locals.requestId, linkError?.message)
        return response.status(500).json({ error: 'A phone sign-in session could not be created.' })
      }
      const { data: verified, error: verifyError } = await authSupabase.auth.verifyOtp({
        token_hash: tokenHash,
        type: 'magiclink',
      })
      if (verifyError || !verified.session || !verified.user) {
        logFailure('guest.magiclink_verify_failed', response.locals.requestId, verifyError?.message)
        return response.status(500).json({ error: 'A phone sign-in session could not be created.' })
      }
      setRefreshCookie(response, verified.session.refresh_token)
      return response.json({
        accessToken: verified.session.access_token,
        ...refreshTokenForClient(request.header('x-client-platform'), verified.session.refresh_token),
        user: {
          id: profile.id,
          email: verified.user.email,
          username: profile.username ?? profile.phone_e164 ?? parsed.data.phone,
          name: profile.full_name,
          role: 'customer',
          themeMode: profile.theme_mode ?? 'system',
          selfieRequired: profile.selfie_required === true,
          ...phoneProfileFields(profile),
          ...(await profileAvatarField(profile)),
        },
      })
    }
  }

  const password = crypto.randomBytes(24).toString('base64url')
  const email = `guest-${parsed.data.phone}-${crypto.randomBytes(6).toString('hex')}@guest.urbantanker.local`
  const phoneVerified = Boolean(parsed.data.challengeId)
  const username = `guest_${parsed.data.phone}_${crypto.randomBytes(3).toString('hex')}`
  const { data: created, error: createError } = await authSupabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: name, ...(phoneVerified ? { phone } : {}) },
    app_metadata: { role: 'customer', ...(verifiedBookingEmail ? { booking_email: verifiedBookingEmail } : {}) },
  })
  if (createError || !created.user) {
    logFailure('guest.user_create_failed', response.locals.requestId, createError?.message)
    return response.status(500).json({ error: 'Guest account could not be created.' })
  }
  const { error: profileError } = await supabase.from('profiles').upsert({ id: created.user.id, full_name: name, phone_e164: phoneVerified ? phone : null, phone_verified: phoneVerified, phone_verified_at: phoneVerified ? new Date().toISOString() : null, username, role: 'customer' })
  if (!profileError) await invalidateAuthProfile(created.user.id)
  if (profileError) {
    logFailure('guest.profile_failed', response.locals.requestId, profileError.message)
    const { error: rollbackError } = await authSupabase.auth.admin.deleteUser(created.user.id)
    if (rollbackError) logFailure('guest.rollback_failed', response.locals.requestId, rollbackError.message)
    return response.status(500).json({ error: 'Guest account could not be created.' })
  }
  const { data: session, error: sessionError } = await authSupabase.auth.signInWithPassword({ email, password })
  if (sessionError || !session.session) {
    logFailure('guest.session_failed', response.locals.requestId, sessionError?.message)
    return response.status(500).json({ error: 'Guest session could not be created.' })
  }
  setRefreshCookie(response, session.session.refresh_token)
  response.json({ accessToken: session.session.access_token, ...refreshTokenForClient(request.header('x-client-platform'), session.session.refresh_token), user: { username, name, role: 'customer' } })
})

router.post('/guest/verify-phone', requireAuth, async (request, response) => {
  // Accepts the SMS code, the booking email code, or both. At least one pair is required, and every pair sent must verify.
  const parsed = z.object({
    challengeId: z.string().uuid().optional(),
    phone: phoneSchema,
    otp: z.string().regex(/^\d{6}$/).optional(),
    email: emailSchema.optional(),
    emailChallengeId: z.string().uuid().optional(),
    emailOtp: emailCodeSchema.optional(),
  }).safeParse(request.body)
  const invalid = 'Enter the verification code sent to this mobile number or email.'
  if (!parsed.success) return response.status(400).json({ error: invalid })
  if (!parsed.data.challengeId && !parsed.data.emailChallengeId) return response.status(400).json({ error: invalid })
  if (parsed.data.challengeId && !parsed.data.otp) return response.status(400).json({ error: 'Enter the verification code sent to this mobile number.' })
  if (parsed.data.emailChallengeId && (!parsed.data.email || !parsed.data.emailOtp)) return response.status(400).json({ error: 'Enter the verification code sent to your email.' })
  const phone = toE164IndianMobile(parsed.data.phone)
  if (!phone) return response.status(400).json({ error: 'Enter the verification code sent to this mobile number.' })
  if (parsed.data.emailChallengeId && parsed.data.email?.trim().toLowerCase() !== request.authUser!.email?.trim().toLowerCase()) {
    return response.status(403).json({ error: 'Only the registered account email can verify this booking.' })
  }
  if (parsed.data.challengeId && !(await passesChallengeAttempt(response, parsed.data.challengeId, phone, parsed.data.otp!))) return
  if (parsed.data.emailChallengeId && !(await consumeEmailChallenge(response, parsed.data.emailChallengeId, parsed.data.email!, ['booking'], parsed.data.emailOtp!))) return
  if (parsed.data.challengeId && !(await markChallengeVerified(response, parsed.data.challengeId))) return
  if (parsed.data.emailChallengeId && !(await markEmailChallengeVerified(response, parsed.data.emailChallengeId))) return
  response.json({ verified: true })
})

router.post('/phone/request-otp', otpRequestLimit, otpPhoneLimit, async (request, response) => {
  const parsed = z.object({ phone: phoneSchema }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
  const phone = toE164IndianMobile(parsed.data.phone)
  if (!phone) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
  return issueOtpChallenge(response, phone, 'user_registration_otp')
})

router.post(
  '/phone/verify/request',
  requireAuth,
  requirePhoneVerifyDialogEnabled,
  otpRequestLimit,
  phoneVerifyUserRequestLimit,
  otpPhoneLimit,
  phoneVerifyDailyPhoneLimit,
  phoneVerifyDailyIpLimit,
  async (request, response) => {
    const parsed = z.object({ phone: phoneSchema }).safeParse(request.body)
    if (!parsed.success) {
      phoneVerificationAudit(request, 'request_failure', undefined, { reason: 'invalid_request' })
      return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
    }
    const phone = toE164IndianMobile(parsed.data.phone)
    if (!phone) {
      phoneVerificationAudit(request, 'request_failure', undefined, { reason: 'invalid_phone' })
      return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
    }
    const userId = request.authUser!.id
    phoneVerificationAudit(request, 'request', phone)
    const { data: lockout, error: lockoutError } = await supabase
      .from('user_phone_verification_lockouts')
      .select('locked_until')
      .eq('user_id', userId)
      .maybeSingle()
    if (lockoutError) {
      logFailure('phone_verification.lockout_lookup_failed', response.locals.requestId)
      return response.status(500).json({ error: verificationFailedMessage })
    }
    const retryAfterSeconds = lockout?.locked_until
      ? Math.ceil((Date.parse(lockout.locked_until) - Date.now()) / 1000)
      : 0
    if (retryAfterSeconds > 0) {
      phoneVerificationAudit(request, 'lockout', phone, { retryAfterSeconds })
      return response.status(423).json({
        code: 'PHONE_VERIFY_LOCKED',
        error: `Phone verification is temporarily locked. Try again in ${retryAfterSeconds} seconds.`,
        retryAfterSeconds,
      })
    }
    const issued = await issueOtpChallenge(response, phone, 'user_registration_otp', {
      userId,
      expiresInSeconds: phoneVerificationExpiredSeconds,
    })
    if (issued.statusCode >= 400) {
      phoneVerificationAudit(request, 'request_failure', phone, { statusCode: issued.statusCode })
    }
    return issued
  },
)

router.post(
  '/phone/verify/confirm',
  requireAuth,
  requirePhoneVerifyDialogEnabled,
  phoneVerifyUserConfirmLimit,
  async (request, response) => {
    const parsed = z.object({
      phone: phoneSchema,
      code: z.string().regex(/^\d{6}$/),
    }).safeParse(request.body)
    if (!parsed.success) {
      phoneVerificationAudit(request, 'confirm_failure', undefined, { reason: 'invalid_request' })
      return response.status(400).json({ error: 'Enter the 6-digit verification code.' })
    }
    const phone = toE164IndianMobile(parsed.data.phone)
    if (!phone) {
      phoneVerificationAudit(request, 'confirm_failure', undefined, { reason: 'invalid_phone' })
      return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
    }
    const userId = request.authUser!.id
    const { data: attempts, error: attemptsError } = await supabase.rpc('begin_user_phone_verification_attempt', {
      p_phone: phone,
      p_user_id: userId,
    })
    if (attemptsError) {
      logFailure('phone_verification.attempt_failed', response.locals.requestId)
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'verification_unavailable' })
      return response.status(500).json({ error: verificationFailedMessage })
    }
    const attempt = (attempts as Array<{
      challenge_id: string | null
      otp_hash: string | null
      outcome: 'check' | 'invalid' | 'locked'
      retry_after_seconds: number | null
    }> | null)?.[0]
    if (attempt?.outcome === 'locked') {
      const retryAfterSeconds = Math.max(1, attempt.retry_after_seconds ?? 10 * 60)
      phoneVerificationAudit(request, 'lockout', phone, { retryAfterSeconds })
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'locked' })
      return response.status(423).json({
        code: 'PHONE_VERIFY_LOCKED',
        error: `Phone verification is temporarily locked. Try again in ${retryAfterSeconds} seconds.`,
        retryAfterSeconds,
      })
    }
    if (!attempt?.challenge_id || !attempt.otp_hash || attempt.outcome !== 'check') {
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'invalid_or_expired' })
      return response.status(400).json({ error: invalidCodeMessage })
    }
    const codeMatches = otpMatches(attempt.otp_hash, parsed.data.code)
    const { data: results, error: resultError } = await supabase.rpc('finish_user_phone_verification_attempt', {
      p_challenge_id: attempt.challenge_id,
      p_user_id: userId,
      p_is_correct: codeMatches,
    })
    if (resultError) {
      logFailure('phone_verification.result_failed', response.locals.requestId)
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'verification_unavailable' })
      return response.status(500).json({ error: verificationFailedMessage })
    }
    const result = (results as Array<{ outcome: 'valid' | 'incorrect' | 'invalid' | 'locked'; locked_until: string | null }> | null)?.[0]
    if (result?.outcome === 'locked') {
      const retryAfterSeconds = result.locked_until
        ? Math.max(1, Math.ceil((Date.parse(result.locked_until) - Date.now()) / 1000))
        : 10 * 60
      phoneVerificationAudit(request, 'lockout', phone, { retryAfterSeconds })
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'locked' })
      return response.status(423).json({
        code: 'PHONE_VERIFY_LOCKED',
        error: `Phone verification is temporarily locked. Try again in ${retryAfterSeconds} seconds.`,
        retryAfterSeconds,
      })
    }
    if (result?.outcome === 'incorrect') {
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'incorrect_code' })
      return response.status(400).json({ error: incorrectCodeMessage })
    }
    if (result?.outcome !== 'valid') {
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'invalid_or_expired' })
      return response.status(400).json({ error: invalidCodeMessage })
    }

    const { data: owner, error: ownerError } = await findVerifiedPhoneOwner(phone, userId)
    if (ownerError) {
      logFailure('phone_verification.owner_lookup_failed', response.locals.requestId)
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'verification_unavailable' })
      return response.status(500).json({ error: verificationFailedMessage })
    }
    if (owner) {
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'duplicate_phone' })
      return response.status(409).json({ error: duplicatePhoneMessage })
    }
    const { data: existingProfile, error: existingProfileError } = await supabase
      .from('profiles')
      .select('phone_e164')
      .eq('id', userId)
      .single()
    if (existingProfileError) {
      logFailure('phone_verification.profile_lookup_failed', response.locals.requestId)
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'verification_unavailable' })
      return response.status(500).json({ error: verificationFailedMessage })
    }
    const verifiedAt = new Date().toISOString()
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .update({ phone_e164: phone, phone_verified: true, phone_verified_at: verifiedAt })
      .eq('id', userId)
      .select('phone_e164,phone_verified,phone_verified_at')
      .single()
    if (profileError?.code === '23505') {
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'duplicate_phone' })
      return response.status(409).json({ error: duplicatePhoneMessage })
    }
    if (profileError || !profile) {
      logFailure('phone_verification.profile_update_failed', response.locals.requestId)
      phoneVerificationAudit(request, 'confirm_failure', phone, { reason: 'profile_update_failed' })
      return response.status(500).json({ error: verificationFailedMessage })
    }
    phoneVerificationAudit(request, 'confirm_success', phone)
    if (existingProfile.phone_e164 !== phone) phoneVerificationAudit(request, 'number_change', phone)
    return response.json({
      verified: true,
      ...phoneProfileFields(profile as Pick<ProfileRow, 'phone_e164' | 'phone_verified' | 'phone_verified_at'>),
      challengeId: attempt.challenge_id,
    })
  },
)

router.post('/phone/verify-otp', phoneOtpVerifyLimit, async (request, response) => {
  const parsed = z.object({
    challengeId: z.string().uuid(),
    phone: phoneSchema,
    otp: z.string().regex(/^\d{6}$/),
  }).safeParse(request.body)
  if (!parsed.success) {
    return response.status(400).json({ error: 'Enter the verification code sent to this mobile number.' })
  }
  const phone = toE164IndianMobile(parsed.data.phone)
  if (!phone) {
    return response.status(400).json({ error: 'Enter the verification code sent to this mobile number.' })
  }
  if (!(await passesChallengeAttempt(response, parsed.data.challengeId, phone, parsed.data.otp))) return

  const { data: matchedProfile, error: lookupError } = await supabase
    .from('profiles')
    .select('id,role,admin_role,admin_approval_status,is_active,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,avatar_path')
    .eq('phone_e164', phone)
    .maybeSingle()
  if (lookupError) {
    logFailure('phone.profile_lookup_failed', response.locals.requestId, lookupError.message)
    return response.status(500).json({ error: 'The phone account could not be checked.' })
  }
  const existingProfile = matchedProfile as ProfileRow | null
  if (!existingProfile) {
    return response.status(409).json({
      code: 'SIGNUP_REQUIRED',
      error: 'Create an account and verify both your mobile and email before signing in.',
    })
  }
  if (!(await markChallengeVerified(response, parsed.data.challengeId))) return

  const profile = existingProfile
  if (!(await adminAccessAllowed(response, profile))) return
  const { data: existingUser, error: userError } = await authSupabase.auth.admin.getUserById(profile.id)
  if (userError || !existingUser.user?.email) {
    return response.status(403).json({ error: 'The phone account is unavailable.' })
  }
  if (isElevatedAdmin(profile)) {
    return issueAdminMfaChallenge(response, profile, existingUser.user.email)
  }
  const { data: link, error: linkError } = await authSupabase.auth.admin.generateLink({
    type: 'magiclink',
    email: existingUser.user.email,
  })
  const tokenHash = link?.properties?.hashed_token
  if (linkError || !tokenHash) {
    logFailure('phone.magiclink_failed', response.locals.requestId, linkError?.message)
    return response.status(500).json({ error: 'A phone sign-in session could not be created.' })
  }
  const { data: verified, error: verifyError } = await authSupabase.auth.verifyOtp({
    token_hash: tokenHash,
    type: 'magiclink',
  })
  if (verifyError || !verified.session || !verified.user) {
    logFailure('phone.magiclink_verify_failed', response.locals.requestId, verifyError?.message)
    return response.status(500).json({ error: 'A phone sign-in session could not be created.' })
  }
  const session = {
    access_token: verified.session.access_token,
    refresh_token: verified.session.refresh_token,
  }
  const authUser = { id: verified.user.id, email: verified.user.email }

  const roles = await fetchProfileRoles(response, profile.id)
  if (!roles) return
  const publicEmail = authUser.email?.endsWith('@phone.urbantanker.local') ? undefined : authUser.email ?? undefined
  setRefreshCookie(response, session.refresh_token)
  return response.json({
    accessToken: session.access_token,
    ...refreshTokenForClient(request.header('x-client-platform'), session.refresh_token),
    user: {
      id: authUser.id,
      email: publicEmail,
      username: profile.username ?? publicEmail ?? parsed.data.phone,
      name: profile.full_name,
      role: profile.role,
      roles,
      ...(profile.role === 'admin' ? { adminRole: profile.admin_role } : {}),
      themeMode: profile.theme_mode ?? 'system',
      selfieRequired: profile.selfie_required === true,
      ...phoneProfileFields(profile),
      ...(await profileAvatarField(profile)),
    },
  })
})

router.post('/email/request-otp', emailOtpRequestLimit, emailOtpEmailLimit, async (request, response) => {
  const parsed = z.object({ email: emailSchema }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter a valid email address.' })
  const lookup = await authUserForEmail(parsed.data.email)
  if (lookup.error) {
    logFailure('email.user_lookup_failed', response.locals.requestId, lookup.error)
    return response.status(500).json({ error: verificationFailedMessage })
  }
  if (lookup.user) {
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', lookup.user.id)
      .maybeSingle()
    if (profileError) {
      logFailure('email.profile_lookup_failed', response.locals.requestId, profileError.message)
      return response.status(500).json({ error: verificationFailedMessage })
    }
    if (profile?.role === 'admin') {
      return response.status(403).json({ error: 'Admin accounts must sign in with their password and email verification.' })
    }
  }
  const issued = await issueEmailCode(response.locals.requestId, parsed.data.email, 'sign_in', lookup.user?.id ?? null)
  if (!issued.ok) return response.status(issued.status).json({ error: issued.error })
  response.status(202).json({ challengeId: issued.challengeId, expiresInSeconds: emailCodeExpiresInSeconds, resendAfterSeconds: emailCodeResendAfterSeconds })
})

router.post('/email/signup/request-otp', signupLimit, emailOtpRequestLimit, emailOtpEmailLimit, async (request, response) => {
  const parsed = z.object({ email: emailSchema }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter a valid email address.' })
  const lookup = await authUserForEmail(parsed.data.email)
  if (lookup.error) {
    logFailure('signup.email_lookup_failed', response.locals.requestId, lookup.error)
    return response.status(500).json({ error: 'The email account could not be checked.' })
  }
  if (lookup.user?.email_confirmed) {
    return response.status(409).json({
      code: 'ACCOUNT_EXISTS',
      error: 'This mobile number or email already exists. Sign in to add this role.',
    })
  }
  const issued = await issueEmailCode(response.locals.requestId, parsed.data.email, 'signup', lookup.user?.id ?? null)
  if (!issued.ok) return response.status(issued.status).json({ error: issued.error })
  return response.status(202).json({
    challengeId: issued.challengeId,
    expiresInSeconds: emailCodeExpiresInSeconds,
    resendAfterSeconds: emailCodeResendAfterSeconds,
  })
})

router.post('/email/admin-mfa/verify-otp', emailOtpVerifyLimit, async (request, response) => {
  const parsed = z.object({
    challengeId: z.string().uuid(),
    otp: emailCodeSchema,
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter the verification code sent to your email.' })

  const challenge = await consumeAdminMfaChallenge(
    response,
    parsed.data.challengeId,
    parsed.data.otp,
  )
  if (!challenge) return
  return adminMfaSession(request, response, challenge.email, challenge.user_id)
})

// A code for an unknown email creates a new customer account, which needs a name. Existing accounts sign in without one.
router.post('/email/verify-otp', emailOtpVerifyLimit, async (request, response) => {
  const parsed = z.object({
    challengeId: z.string().uuid(),
    email: emailSchema,
    otp: emailCodeSchema,
    phone: phoneSchema.optional(),
    phoneChallengeId: z.string().uuid().optional(),
    phoneOtp: emailCodeSchema.optional(),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter the verification code sent to your email.' })
  const { challengeId, email, otp, phone, phoneChallengeId, phoneOtp } = parsed.data
  if ((phoneChallengeId || phoneOtp) && (!phone || !phoneChallengeId || !phoneOtp)) {
    return response.status(400).json({ error: 'Enter the verification code sent to this mobile number.' })
  }
  const phoneE164 = phone ? toE164IndianMobile(phone) : null
  if (phone && !phoneE164) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
  const row = await consumeEmailChallenge(response, challengeId, email, ['sign_in', 'signup'], otp)
  if (!row) return

  if (row.user_id) {
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('id,role,admin_role,admin_approval_status,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,approval_status,avatar_path')
      .eq('id', row.user_id)
      .maybeSingle()
    if (profileError) {
      logFailure('email.profile_lookup_failed', response.locals.requestId, profileError.message)
      return response.status(500).json({ error: verificationFailedMessage })
    }
    let existing = profile as ProfileRow | null
    if (existing?.role === 'admin' && row.purpose !== 'signup') {
      return response.status(403).json({ error: 'Admin accounts must sign in with their password and email verification.' })
    }
    const phoneChallengeProvided = Boolean(phoneChallengeId || phoneOtp)
    if (
      phoneChallengeProvided && (!phoneChallengeId || !phoneE164 || !phoneOtp) ||
      (!existing || !isPhoneVerified(existing)) &&
        (!phoneChallengeId || !phoneE164 || !phoneOtp) &&
        !(row.purpose === 'signup' && existing)
    ) {
      return response.status(400).json({ error: 'Enter the verification code sent to this mobile number.' })
    }
    if (existing && row.purpose !== 'signup' && !(await adminAccessAllowed(response, existing))) return
    const pendingApproval = existing !== null && (
      (existing.role === 'admin' && existing.admin_approval_status !== 'approved') ||
      (['vendor', 'driver'].includes(existing.role) && existing.approval_status !== 'approved')
    )
    if (
      !existing ||
      !['customer', 'vendor', 'driver', 'admin'].includes(existing.role)
    ) {
      return response.status(403).json({ error: 'This account cannot sign in here.' })
    }
    if (phoneChallengeId && phoneE164 && phoneOtp) {
      if (!(await passesChallengeAttempt(response, phoneChallengeId, phoneE164, phoneOtp, row.user_id))) return
      if (config.featureFlags.duplicate_phone_check_enabled) {
        const { data: owner, error: ownerError } = await findVerifiedPhoneOwner(phoneE164, row.user_id)
        if (ownerError) {
          logFailure('signup.phone_lookup_failed', response.locals.requestId, ownerError.message)
          return response.status(500).json({ error: verificationFailedMessage })
        }
        if (owner) return response.status(409).json({ error: duplicatePhoneMessage })
      }
      if (!(await markChallengeVerified(response, phoneChallengeId, row.user_id))) return
      const verifiedAt = new Date().toISOString()
      const { error: phoneUpdateError } = await supabase
        .from('profiles')
        .update({ phone_e164: phoneE164, phone_verified: true, phone_verified_at: verifiedAt })
        .eq('id', row.user_id)
      if (phoneUpdateError?.code === '23505') {
        return response.status(409).json({ error: duplicatePhoneMessage })
      }
      if (phoneUpdateError) {
        logFailure('signup.phone_update_failed', response.locals.requestId, phoneUpdateError.message)
        return response.status(500).json({ error: verificationFailedMessage })
      }
      if (existing) {
        existing = {
          ...existing,
          phone_e164: phoneE164,
          phone_verified: true,
          phone_verified_at: verifiedAt,
        }
      }
    }
    if (!(await markEmailChallengeVerified(response, challengeId))) return
    const { data: confirmed, error: confirmError } = await authSupabase.auth.admin.updateUserById(row.user_id, { email_confirm: true })
    if (confirmError || !confirmed.user) {
      logFailure('email.confirm_failed', response.locals.requestId, confirmError?.message)
      return response.status(500).json({ error: verificationFailedMessage })
    }
    if (pendingApproval) {
      return response.status(202).json({ approvalPending: true, message: adminApprovalPendingMessage })
    }
    const session = await magicLinkSession(response, confirmed.user.email ?? email)
    if (!session) return
    return sendSignedInUser(request, response, session, session.user, existing, email)
  }

  return response.status(409).json({
    code: 'SIGNUP_REQUIRED',
    error: 'Create an account and verify both your mobile and email before signing in.',
  })
})

// Always 202 so the reply does not reveal whether the account exists. The code is sent after the reply.
router.post('/resend-confirmation', resendConfirmationLimit, async (request, response) => {
  response.status(202).json({ accepted: true })
  const parsed = z.object({ email: emailSchema }).safeParse(request.body)
  if (!parsed.success) return
  const requestId = response.locals.requestId
  const lookup = await authUserForEmail(parsed.data.email)
  if (lookup.error) return logFailure('email.resend_lookup_failed', requestId, lookup.error)
  if (!lookup.user || lookup.user.email_confirmed) return
  const issued = await issueEmailCode(requestId, parsed.data.email, 'signup', lookup.user.id)
  if (!issued.ok) logFailure('email.resend_failed', requestId, issued.error)
})

router.post('/email/link/request-otp', requireAuth, emailOtpRequestLimit, emailOtpEmailLimit, async (request, response) => {
  const parsed = z.object({ email: emailSchema }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter a valid email address.' })
  const userId = request.authUser!.id
  const lookup = await authUserForEmail(parsed.data.email)
  if (lookup.error) {
    logFailure('email.user_lookup_failed', response.locals.requestId, lookup.error)
    return response.status(500).json({ error: verificationFailedMessage })
  }
  if (lookup.user && lookup.user.id !== userId) return response.status(400).json({ error: 'This email address cannot be used.' })
  const issued = await issueEmailCode(response.locals.requestId, parsed.data.email, 'link', userId)
  if (!issued.ok) return response.status(issued.status).json({ error: issued.error })
  response.status(202).json({ challengeId: issued.challengeId, expiresInSeconds: emailCodeExpiresInSeconds, resendAfterSeconds: emailCodeResendAfterSeconds })
})

router.post('/email/link/verify-otp', requireAuth, emailOtpVerifyLimit, async (request, response) => {
  const parsed = z.object({ challengeId: z.string().uuid(), email: emailSchema, otp: emailCodeSchema }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Enter the verification code sent to your email.' })
  const userId = request.authUser!.id
  const { challengeId, email, otp } = parsed.data
  const row = await consumeEmailChallenge(response, challengeId, email, ['link'], otp)
  if (!row) return
  if (row.user_id !== userId) return response.status(400).json({ error: invalidCodeMessage })
  const lookup = await authUserForEmail(email)
  if (lookup.error) {
    logFailure('email.user_lookup_failed', response.locals.requestId, lookup.error)
    return response.status(500).json({ error: verificationFailedMessage })
  }
  if (lookup.user && lookup.user.id !== userId) return response.status(400).json({ error: 'This email address cannot be used.' })
  if (!(await markEmailChallengeVerified(response, challengeId))) return
  response.json({ email, challengeId })
})

router.post('/login', loginLimit, loginAccountLimit, async (request, response) => {
  const parsed = credentialsSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid credentials', details: parsed.error.flatten() })
  const credential = (parsed.data.email ?? parsed.data.username ?? parsed.data.phone!).trim().toLowerCase()
  let email = credential
  let username = credential
  const phone = parsed.data.phone ?? (/^\d{10}$/.test(credential) ? credential : null)
  if (phone) {
    const phoneE164 = toE164IndianMobile(phone)
    const { data: phoneProfile, error: phoneLookupError } = await supabase
      .from('profiles')
      .select('id,username')
      .eq('phone_e164', phoneE164)
      .maybeSingle()
    if (phoneLookupError) {
      logFailure('login.phone_lookup_failed', response.locals.requestId, phoneLookupError.message)
      return response.status(500).json({ error: 'The mobile account could not be checked.' })
    }
    let matchedEmail: string | undefined
    if (phoneProfile) {
      const { data: authUser, error: authUserError } = await authSupabase.auth.admin.getUserById(phoneProfile.id)
      if (authUserError) {
        logFailure('login.phone_user_lookup_failed', response.locals.requestId, authUserError.message)
        return response.status(500).json({ error: 'The mobile account could not be checked.' })
      }
      matchedEmail = authUser.user?.email ?? undefined
      username = phoneProfile.username ?? phone
    }
    email = matchedEmail ?? unmatchedLoginEmail
  } else if (!credential.includes('@')) {
    const { data: usernameProfile, error: usernameLookupError } = await supabase.from('profiles').select('id,username').ilike('username', escapeIlike(credential)).maybeSingle()
    if (usernameLookupError) {
      logFailure('login.username_lookup_failed', response.locals.requestId, usernameLookupError.message)
      return response.status(500).json({ error: 'The account could not be checked.' })
    }
    let matchedEmail: string | undefined
    if (usernameProfile) {
      const { data: authUser, error: authUserError } = await authSupabase.auth.admin.getUserById(usernameProfile.id)
      if (authUserError) {
        logFailure('login.username_user_lookup_failed', response.locals.requestId, authUserError.message)
        return response.status(500).json({ error: 'The account could not be checked.' })
      }
      matchedEmail = authUser.user?.email ?? undefined
      username = usernameProfile.username ?? credential
    }
    // An unknown username still goes through the password check so both cases take similar time.
    email = matchedEmail ?? unmatchedLoginEmail
  }
  const { data, error } = await authSupabase.auth.signInWithPassword({ email, password: parsed.data.password })
  if (error || !data.session || !data.user) {
    const lookup = await authUserForEmail(email)
    if (lookup.error) {
      logFailure('login.email_verification_lookup_failed', response.locals.requestId, lookup.error)
      return response.status(500).json({ error: 'The account could not be checked.' })
    }
    if (lookup.user && !lookup.user.email_confirmed) {
      return response.status(403).json({
        code: 'EMAIL_VERIFICATION_REQUIRED',
        error: 'Verify your email before signing in.',
      })
    }
    return response.status(401).json({ error: 'Invalid credentials' })
  }
  const { data: profile, error: profileError } = await supabase.from('profiles').select('id,role,admin_role,admin_approval_status,is_active,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,approval_status,avatar_path').eq('id', data.user.id).single()
  if (profileError || !profile) return response.status(403).json({ error: 'Account profile is unavailable.' })
  const adminProfile = profile as ProfileRow
  if (!(await adminAccessAllowed(response, adminProfile))) return
  if (
    (['vendor', 'driver'].includes(profile.role) ||
      (profile.role === 'admin' && adminProfile.admin_role !== null)) &&
    profile.approval_status !== 'approved'
  ) {
    return response.status(403).json({ error: adminApprovalPendingMessage })
  }
  if (profile.role === 'admin' && isElevatedAdmin(adminProfile)) {
    return issueAdminMfaChallenge(response, adminProfile, data.user.email ?? email)
  }
  if (!(await ensureVendorProfile(response, adminProfile))) return
  const roles = await fetchProfileRoles(response, data.user.id)
  if (!roles) return
  setRefreshCookie(response, data.session.refresh_token)
  const publicEmail = data.user.email?.endsWith('@phone.urbantanker.local') ? undefined : data.user.email
  const user = { id: data.user.id, email: publicEmail, username: profile.username ?? username ?? publicEmail, name: profile.full_name ?? publicEmail, role: profile.role ?? 'customer', roles, ...(profile.role === 'admin' ? { adminRole: profile.admin_role } : {}), themeMode: profile.theme_mode ?? 'system', selfieRequired: profile.selfie_required === true, ...phoneProfileFields(profile as ProfileRow), ...(await profileAvatarField(profile as ProfileRow)) }
  return response.json({ accessToken: data.session.access_token, ...refreshTokenForClient(request.header('x-client-platform'), data.session.refresh_token), user })
})

router.post('/roles', requireAuth, async (request, response) => {
  const parsed = publicSignupRoleSchema.safeParse(request.body?.role)
  if (!parsed.success) return response.status(400).json({ error: 'Choose a valid account role.' })
  const userId = request.authUser!.id
  const { error } = await supabase
    .from('profile_roles')
    .upsert(
      { profile_id: userId, role: parsed.data },
      { onConflict: 'profile_id,role', ignoreDuplicates: true },
    )
  if (error) {
    logFailure('auth.role_add_failed', response.locals.requestId, error.message)
    return response.status(500).json({ error: 'The account role could not be added.' })
  }
  if (parsed.data === 'admin') {
    const { error: adminStatusError } = await supabase
      .from('profiles')
      .update({ admin_approval_status: 'pending' })
      .eq('id', userId)
    if (adminStatusError) {
      logFailure('auth.admin_role_status_failed', response.locals.requestId, adminStatusError.message)
      return response.status(500).json({ error: 'The Admin role could not be prepared.' })
    }
  }
  const roles = await fetchProfileRoles(response, userId)
  if (!roles) return
  return response.status(201).json({ roles })
})

router.post('/select-role', requireAuth, async (request, response) => {
  const parsed = selectableRoleSchema.safeParse(request.body?.role)
  if (!parsed.success) return response.status(400).json({ error: 'Choose a valid account role.' })
  const userId = request.authUser!.id
  const { data: membership, error: membershipError } = await supabase
    .from('profile_roles')
    .select('role')
    .eq('profile_id', userId)
    .eq('role', parsed.data)
    .maybeSingle()
  if (membershipError) {
    logFailure('auth.role_select_lookup_failed', response.locals.requestId, membershipError.message)
    return response.status(500).json({ error: 'The account role could not be checked.' })
  }
  if (!membership) return response.status(403).json({ error: 'This role is not attached to your account.' })
  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .update({ role: parsed.data })
    .eq('id', userId)
    .select('id,role,admin_role,admin_approval_status,is_active,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,approval_status,avatar_path')
    .single()
  if (profileError || !profile) {
    logFailure('auth.role_select_update_failed', response.locals.requestId, profileError?.message)
    return response.status(500).json({ error: 'The account role could not be selected.' })
  }
  await invalidateAuthProfile(userId)
  const currentProfile = profile as ProfileRow
  if (!(await adminAccessAllowed(response, currentProfile))) return
  if (!(await ensureVendorProfile(response, currentProfile))) return
  const roles = await fetchProfileRoles(response, userId)
  if (!roles) return
  const email = request.authUser!.email?.endsWith('@phone.urbantanker.local')
    ? undefined
    : request.authUser!.email ?? undefined
  return response.json({
    user: {
      id: userId,
      email,
      username: currentProfile.username ?? email ?? '',
      name: currentProfile.full_name,
      role: currentProfile.role,
      roles,
      ...(currentProfile.role === 'admin' ? { adminRole: currentProfile.admin_role ?? null } : {}),
      themeMode: currentProfile.theme_mode ?? 'system',
      selfieRequired: currentProfile.selfie_required === true,
      ...phoneProfileFields(currentProfile),
      ...(await profileAvatarField(currentProfile)),
    },
  })
})

router.post('/signup', signupLimit, signupPhoneLimit, async (request, response) => {
  const parsed = signupSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid registration', details: parsed.error.flatten() })
  const phone = toE164IndianMobile(parsed.data.phone)
  if (!phone) return response.status(400).json({ error: 'Enter a valid 10-digit mobile number.' })
  const role = parsed.data.role
  const signupPlatform = clientPlatformFromHeader(request.header('x-client-platform'))

  const emailVerified = Boolean(parsed.data.emailChallengeId && parsed.data.emailOtp)
  if (!emailVerified && signupPlatform !== 'mobile') {
    return response.status(400).json({
      error: 'Email verification is required to create an account on this platform.',
    })
  }
  if (emailVerified) {
    const emailChallenge = await consumeEmailChallenge(
      response,
      parsed.data.emailChallengeId!,
      parsed.data.email,
      ['signup'],
      parsed.data.emailOtp!,
    )
    if (!emailChallenge) return
    if (emailChallenge.user_id !== null) {
      return response.status(400).json({ error: invalidCodeMessage })
    }
  }
  if (!(await passesChallengeAttempt(response, parsed.data.phoneChallengeId, phone, parsed.data.phoneOtp))) return

  const { data: phoneOwner, error: phoneLookupError } = await supabase
    .from('profiles')
    .select('id')
    .eq('phone_e164', phone)
    .maybeSingle()
  if (phoneLookupError) {
    logFailure('signup.phone_lookup_failed', response.locals.requestId, phoneLookupError.message)
    return response.status(500).json({ error: 'The mobile account could not be checked.' })
  }
  if (phoneOwner) {
    return response.status(409).json({
      code: 'ACCOUNT_EXISTS',
      error: 'This mobile number or email already exists. Sign in to add this role.',
    })
  }

  const emailOwner = await authUserForEmail(parsed.data.email)
  if (emailOwner.error) {
    logFailure('signup.email_lookup_failed', response.locals.requestId, emailOwner.error)
    return response.status(500).json({ error: 'The email account could not be checked.' })
  }
  if (emailOwner.user) {
    return response.status(409).json({
      code: 'ACCOUNT_EXISTS',
      error: 'This mobile number or email already exists. Sign in to add this role.',
    })
  }

  if (!(await markChallengeVerified(response, parsed.data.phoneChallengeId))) return
  if (emailVerified && !(await markEmailChallengeVerified(response, parsed.data.emailChallengeId!))) return

  const authEmail = parsed.data.email
  const username = parsed.data.email?.split('@')[0] ?? `user_${crypto.randomBytes(5).toString('hex')}`
  const { data: created, error: createError } = await authSupabase.auth.admin.createUser({
    email: authEmail,
    password: parsed.data.password,
    email_confirm: emailVerified,
    user_metadata: {
      full_name: parsed.data.name,
      phone,
      role,
      username,
    },
    app_metadata: { role, roles: [role] },
  })
  if (createError || !created.user) {
    logFailure('signup.user_create_failed', response.locals.requestId, createError?.message)
    if (createError?.code === 'email_exists' || createError?.code === 'user_already_exists') {
      return response.status(409).json({
        code: 'ACCOUNT_EXISTS',
        error: 'This mobile number or email already exists. Sign in to add this role.',
      })
    }
    return response.status(500).json({ error: 'The account could not be created. Try again.' })
  }
  const userId = created.user.id
  const { data: createdProfile, error: profileError } = await supabase
    .from('profiles')
    .upsert({
      id: userId,
      full_name: parsed.data.name,
      username,
      phone_e164: phone,
      phone_verified: true,
      phone_verified_at: new Date().toISOString(),
      role,
      ...(role === 'admin' ? { admin_role: null, admin_approval_status: 'pending' } : {}),
      approval_status: 'approved',
      signup_platform: signupPlatform,
      theme_mode: 'system',
      selfie_required: false,
      is_active: true,
    })
    .select('id,role,admin_role,admin_approval_status,is_active,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,approval_status')
    .single()
  if (profileError || !createdProfile) {
    logFailure('signup.profile_failed', response.locals.requestId, profileError?.message)
    const { error: deleteError } = await authSupabase.auth.admin.deleteUser(userId)
    if (deleteError) logFailure('signup.rollback_failed', response.locals.requestId, deleteError.message)
    if (profileError?.code === '23505') {
      return response.status(409).json({
        code: 'ACCOUNT_EXISTS',
        error: 'This mobile number or email already exists. Sign in to add this role.',
      })
    }
    return response.status(500).json({ error: signupFailedMessage })
  }
  await invalidateAuthProfile(userId)

  const { error: membershipError } = await supabase
    .from('profile_roles')
    .upsert(
      { profile_id: userId, role },
      { onConflict: 'profile_id,role', ignoreDuplicates: true },
    )
  if (membershipError) {
    logFailure('signup.role_membership_failed', response.locals.requestId, membershipError.message)
    const { error: deleteError } = await authSupabase.auth.admin.deleteUser(userId)
    if (deleteError) logFailure('signup.rollback_failed', response.locals.requestId, deleteError.message)
    return response.status(500).json({ error: signupFailedMessage })
  }

  const profile = createdProfile as ProfileRow
  if (!(await ensureVendorProfile(response, profile))) {
    const { error: deleteUserError } = await authSupabase.auth.admin.deleteUser(userId)
    if (deleteUserError) logFailure('signup.rollback_failed', response.locals.requestId, deleteUserError.message)
    return
  }

  if (!emailVerified) {
    return response.status(202).json({
      emailVerificationRequired: true,
      user: {
        id: userId,
        email: authEmail,
        username,
        name: parsed.data.name,
        role,
        roles: [role],
        ...(role === 'admin' ? { adminRole: null } : {}),
        themeMode: 'system',
        selfieRequired: false,
        phone: parsed.data.phone,
        phoneVerified: true,
      },
    })
  }

  const { data: signedIn, error: signInError } = await authSupabase.auth.signInWithPassword({
    email: authEmail,
    password: parsed.data.password,
  })
  if (signInError || !signedIn.session || !signedIn.user) {
    logFailure('signup.session_failed', response.locals.requestId, signInError?.message)
    if (role === 'vendor') {
      const { error: vendorDeleteError } = await supabase
        .from('vendors')
        .delete()
        .eq('owner_profile_id', userId)
      if (vendorDeleteError) logFailure('signup.rollback_vendor_failed', response.locals.requestId, vendorDeleteError.message)
    }
    const { error: deleteUserError } = await authSupabase.auth.admin.deleteUser(userId)
    if (deleteUserError) logFailure('signup.rollback_failed', response.locals.requestId, deleteUserError.message)
    return response.status(500).json({ error: 'The account was created but could not be signed in.' })
  }

  const publicEmail = parsed.data.email
  setRefreshCookie(response, signedIn.session.refresh_token)
  return response.status(201).json({
    accessToken: signedIn.session.access_token,
    ...refreshTokenForClient(request.header('x-client-platform'), signedIn.session.refresh_token),
    user: {
      id: userId,
      email: publicEmail,
      username,
      name: parsed.data.name,
      role,
      roles: [role],
      ...(role === 'admin' ? { adminRole: null } : {}),
      themeMode: 'system',
      selfieRequired: false,
      phone: parsed.data.phone,
      phoneVerified: true,
    },
  })
})

// Sends the reset email after the response, so the reply never depends on whether the account exists or the mail went out.
function deliverPasswordReset(email: string, requestId: unknown) {
  void (async () => {
    try {
      const { data, error } = await authSupabase.auth.admin.generateLink({ type: 'recovery', email, options: { redirectTo: `${config.FRONTEND_ORIGIN}/login` } })
      const actionLink = data?.properties?.action_link
      if (error || !actionLink) {
        logFailure('auth.password_reset_link_failed', requestId, error?.message)
        return
      }
      const reset = passwordResetEmail(actionLink)
      const delivery = await sendEmail(email, reset.subject, reset.html)
      if (!delivery.queued) throw new Error(delivery.reason)
    } catch (deliveryError) {
      logger.error('auth.password_reset_email_failed', {
        requestId,
        ...mailFailureFields(deliveryError),
      })
    }
  })()
}

router.post('/password-reset', passwordResetLimit, passwordResetEmailLimit, async (request, response) => {
  const parsed = z.object({ email: z.string().email() }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Valid email is required' })
  if (!isEmailConfigured()) return response.status(503).json({ error: 'Password reset email is unavailable. Configure RESEND_API_KEY and MAIL_FROM, or SMTP_USER, SMTP_PASSWORD, and MAIL_FROM on the backend, then try again.' })
  deliverPasswordReset(parsed.data.email, response.locals.requestId)
  response.status(202).json({ accepted: true })
})

router.post('/password-update', passwordUpdateLimit, async (request, response) => {
  const parsed = z.object({
    accessToken: z.string().min(20).max(4096),
    password: z.string().min(8).max(128).refine(passwordWithinBcryptLimit, 'Password must be 72 bytes or fewer.'),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'A valid recovery link and password are required.' })

  const { data, error } = await authSupabase.auth.getUser(parsed.data.accessToken)
  if (error || !data.user || !hasRecoveryClaim(parsed.data.accessToken)) return response.status(401).json({ error: 'The password reset link is invalid or expired.' })

  const { error: updateError } = await authSupabase.auth.admin.updateUserById(data.user.id, {
    password: parsed.data.password,
  })
  if (updateError) {
    logFailure('auth.password_update_failed', response.locals.requestId, updateError.message)
    return response.status(500).json({ error: 'The password could not be updated. Please try again.' })
  }
  const { error: signOutError } = await authSupabase.auth.admin.signOut(parsed.data.accessToken, 'others')
  if (signOutError) logFailure('auth.password_update_signout_failed', response.locals.requestId, signOutError.message)
  return response.json({ updated: true })
})

router.post('/refresh', async (request, response) => {
  if (!originAllowed(request)) return response.status(403).json({ error: 'Request origin is not allowed.' })
  const refreshToken = refreshTokenFromRequest(request)
  if (!refreshToken) return response.status(401).json({ error: 'Refresh token required' })
  const { data, error } = await authSupabase.auth.refreshSession({ refresh_token: refreshToken })
  if (error || !data.session) return response.status(401).json({ error: 'Session expired' })
  if (data.user) {
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('id,role,admin_role,admin_approval_status,is_active,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,approval_status')
      .eq('id', data.user.id)
      .maybeSingle()
    if (profileError || !profile) return response.status(403).json({ error: 'Account profile is unavailable.' })
    if (!(await adminAccessAllowed(response, profile as ProfileRow))) return
  }
  setRefreshCookie(response, data.session.refresh_token)
  return response.json({ accessToken: data.session.access_token, ...refreshTokenForClient(request.header('x-client-platform'), data.session.refresh_token) })
})

router.post('/mobile-refresh', async (request, response) => {
  const parsed = z.object({ refreshToken: z.string().min(20).max(4096) }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Refresh token required' })
  const { data, error } = await authSupabase.auth.refreshSession({ refresh_token: parsed.data.refreshToken })
  if (error || !data.session || !data.user) return response.status(401).json({ error: 'Session expired' })
  const { data: profile, error: profileError } = await supabase.from('profiles').select('id,role,admin_role,admin_approval_status,is_active,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,approval_status,avatar_path').eq('id', data.user.id).single()
  if (profileError || !profile) return response.status(403).json({ error: 'Account profile is unavailable.' })
  if (!(await adminAccessAllowed(response, profile as ProfileRow))) return
  const roles = await fetchProfileRoles(response, data.user.id)
  if (!roles) return
  const publicEmail = data.user.email?.endsWith('@phone.urbantanker.local') ? undefined : data.user.email
  return response.json({ accessToken: data.session.access_token, ...refreshTokenForClient(request.header('x-client-platform'), data.session.refresh_token), user: { id: data.user.id, email: publicEmail, username: profile.username ?? publicEmail, name: profile.full_name ?? publicEmail, role: profile.role ?? 'customer', roles, ...(profile.role === 'admin' ? { adminRole: profile.admin_role } : {}), themeMode: profile.theme_mode ?? 'system', selfieRequired: profile.selfie_required === true, ...phoneProfileFields(profile as ProfileRow), ...(await profileAvatarField(profile as ProfileRow)) } })
})

router.get('/me', requireAuth, async (request, response) => {
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('id,role,admin_role,admin_approval_status,is_active,full_name,username,phone_e164,phone_verified,phone_verified_at,theme_mode,selfie_required,avatar_path')
    .eq('id', request.authUser!.id)
    .single()
  if (error || !profile) {
    logFailure('auth.profile_lookup_failed', response.locals.requestId, error?.message)
    return response.status(404).json({ error: 'Profile not found.' })
  }
  if (!(await adminAccessAllowed(response, profile as ProfileRow))) return
  const roles = await fetchProfileRoles(response, request.authUser!.id)
  if (!roles) return
  const publicEmail = request.authUser!.email?.endsWith('@phone.urbantanker.local')
    ? undefined
    : request.authUser!.email ?? undefined
  return response.json({
    user: {
      id: request.authUser!.id,
      email: publicEmail,
      username: profile.username ?? publicEmail,
      name: profile.full_name,
      role: profile.role,
      roles,
      ...(profile.role === 'admin' ? { adminRole: profile.admin_role } : {}),
      themeMode: profile.theme_mode ?? 'system',
      selfieRequired: profile.selfie_required === true,
      ...(config.PHONE_VERIFY_DIALOG_ENABLED
        ? { phoneVerificationRequired: isPhoneVerificationRequired() }
        : {}),
      ...phoneProfileFields(profile as ProfileRow),
      ...(await profileAvatarField(profile as ProfileRow)),
    },
  })
})

router.get('/preferences', requireAuth, async (request, response) => {
  const { data, error } = await supabase.from('profiles').select('theme_mode').eq('id', request.authUser!.id).single()
  if (error || !data) return response.status(404).json({ error: 'Profile not found' })
  return response.json({ themeMode: data.theme_mode ?? 'system' })
})
router.patch('/preferences', requireAuth, async (request, response) => {
  const parsed = z.object({ themeMode: themeModeSchema }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Invalid preferences' })
  const { data, error } = await supabase.from('profiles').update({ theme_mode: parsed.data.themeMode }).eq('id', request.authUser!.id).select('theme_mode').single()
  if (error || !data) return response.status(400).json({ error: 'Preferences could not be saved' })
  return response.json({ themeMode: data.theme_mode })
})

router.put('/mpin', requireAuth, async (request, response) => {
  const parsed = z.object({ pin: z.string().regex(/^\d{4,6}$/) }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'MPIN must be 4 to 6 digits.' })
  const userId = request.authUser!.id
  const { error } = await supabase.from('user_mpin_credentials').upsert({
    user_id: userId,
    pin_digest: hashMpinForUser(userId, parsed.data.pin),
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id' })
  if (error) {
    logFailure('auth.mpin_save_failed', response.locals.requestId, error.message)
    return response.status(500).json({ error: 'MPIN could not be saved.' })
  }
  return response.status(204).send()
})

router.delete('/mpin', requireAuth, async (request, response) => {
  const { error } = await supabase.from('user_mpin_credentials')
    .delete()
    .eq('user_id', request.authUser!.id)
  if (error) {
    logFailure('auth.mpin_delete_failed', response.locals.requestId, error.message)
    return response.status(500).json({ error: 'MPIN could not be removed.' })
  }
  return response.status(204).send()
})

// Revokes every session for the user. Without an access token, the refresh cookie or body token is exchanged for one first.
router.post('/logout', async (request, response) => {
  if (!originAllowed(request)) return response.status(403).json({ error: 'Request origin is not allowed.' })
  let accessToken = bearerToken(request)
  if (!accessToken) {
    const refreshToken = refreshTokenFromRequest(request)
    if (refreshToken) {
      const { data } = await authSupabase.auth.refreshSession({ refresh_token: refreshToken })
      accessToken = data.session?.access_token
    }
  }
  if (accessToken) {
    const { error } = await authSupabase.auth.admin.signOut(accessToken, 'global').catch((signOutError: unknown) => ({ error: { message: signOutError instanceof Error ? signOutError.message : 'unknown' } }))
    if (error) {
      logFailure('auth.logout_failed', response.locals.requestId, error.message)
      return response.status(502).json({ error: 'Sign-out could not be completed. Please try again.' })
    }
  }
  clearRefreshCookie(response)
  return response.status(204).send()
})

export default router
