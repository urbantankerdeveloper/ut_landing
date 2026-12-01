import type { NextFunction, Request, Response } from 'express'
import { logger } from '../lib/logger.js'
import { supabase } from '../supabase.js'
import { config } from '../config.js'
import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose'
import type { User } from '@supabase/supabase-js'
import {
  isRoleFeatureToken,
  resolveRoleFeatureAccessToken,
  type RoleFeatureSession,
} from '../services/roleSwitchSessions.js'

let supabaseJwks: ReturnType<typeof createRemoteJWKSet> | null = null

export async function resolveAuthenticatedUser(token: string): Promise<{
  user: User | null
  error?: Error
  roleFeatureSession?: RoleFeatureSession
  issuedAt?: number
  expiresAt?: number
}> {
  if (isRoleFeatureToken(token)) {
    try {
      const roleFeatureSession = await resolveRoleFeatureAccessToken(token)
      if (!roleFeatureSession) return { user: null, error: new Error('Role feature session is expired or revoked') }
      return {
        user: {
          id: roleFeatureSession.adminId,
          aud: 'authenticated',
          role: 'authenticated',
          app_metadata: {},
          user_metadata: {},
          created_at: new Date(0).toISOString(),
        },
        roleFeatureSession,
        issuedAt: roleFeatureSession.issuedAt,
        expiresAt: Math.floor(roleFeatureSession.expiresAt / 1000),
      }
    } catch (error) {
      return { user: null, error: error instanceof Error ? error : new Error('Role feature token verification failed') }
    }
  }
  if (config.featureFlags.AUTH_LOCAL_JWT_VERIFY) {
    try {
      if (!supabaseJwks) supabaseJwks = createRemoteJWKSet(new URL(`${config.SUPABASE_URL}/auth/v1/.well-known/jwks.json`))
      const { payload } = await jwtVerify(token, supabaseJwks, {
        issuer: `${config.SUPABASE_URL.replace(/\/+$/, '')}/auth/v1`,
        audience: 'authenticated',
        requiredClaims: ['sub', 'iat', 'exp', 'aud', 'iss'],
      })
      const sub = typeof payload.sub === 'string' ? payload.sub : null
      if (!sub) throw new Error('JWT is missing sub')
      return {
        user: {
          id: sub,
          aud: typeof payload.aud === 'string' ? payload.aud : 'authenticated',
          role: typeof payload.role === 'string' ? payload.role : 'authenticated',
          email: typeof payload.email === 'string' ? payload.email : undefined,
          app_metadata: typeof payload.app_metadata === 'object' && payload.app_metadata ? payload.app_metadata as User['app_metadata'] : {},
          user_metadata: typeof payload.user_metadata === 'object' && payload.user_metadata ? payload.user_metadata as User['user_metadata'] : {},
          created_at: typeof payload.created_at === 'string' ? payload.created_at : new Date(0).toISOString(),
        },
        issuedAt: typeof payload.iat === 'number' ? payload.iat : undefined,
        expiresAt: typeof payload.exp === 'number' ? payload.exp : undefined,
      }
    } catch (error) {
      logger.warn('auth.local_jwt_verify_failed_fallback', { error: error instanceof Error ? error.message : 'Unknown JWT error' })
    }
  }
  const { data, error } = await supabase.auth.getUser(token)
  let issuedAt: number | undefined
  let expiresAt: number | undefined
  try {
    const payload = decodeJwt(token)
    issuedAt = typeof payload.iat === 'number' ? payload.iat : undefined
    expiresAt = typeof payload.exp === 'number' ? payload.exp : undefined
  } catch {
    issuedAt = undefined
  }
  return { user: data.user ?? null, error: error ?? undefined, issuedAt, expiresAt }
}

// Only these keys are copied into audit metadata. Anything else, including free text and contact details, is replaced.
const auditSafeKeys = new Set([
  'action', 'amount', 'appVersion', 'capacity', 'channel', 'couponCode', 'currency', 'deliveryDate', 'enabled', 'isActive', 'is_active',
  'kind', 'limit', 'offset', 'orderId', 'page', 'pageSize', 'paymentMethod', 'planId', 'platform', 'preferredTime', 'priority',
  'quantity', 'rating', 'reason', 'role', 'scheduledFor', 'serviceId', 'serviceType', 'status', 'subscriptionId', 'template',
  'themeMode', 'tankerCount', 'type', 'verification', 'vendorId', 'waterType',
])

export function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (depth >= 5) return '[nested value omitted]'
  if (typeof value === 'string') return value.length > 500 ? `${value.slice(0, 500)}…` : value
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeAuditValue(item, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 50).map(([key, item]) => [
      key,
      auditSafeKeys.has(key) ? sanitizeAuditValue(item, depth + 1) : '[omitted]',
    ]))
  }
  return value
}

// Raw buffers (for example webhook payloads) are never copied into the audit log.
export function auditBodySnapshot(body: unknown) {
  if (!body || typeof body !== 'object' || Buffer.isBuffer(body)) return undefined
  return sanitizeAuditValue(body)
}

async function attachAuthenticatedContext(
  request: Request,
  response: Response,
  authUser: User,
  issuedAt: number | undefined,
  expiresAt: number | undefined,
  roleFeatureSession?: RoleFeatureSession,
) {
  const { data: profile, error } = await supabase.from('profiles')
    .select('id,role,full_name,phone_e164,is_active,approval_status,admin_approval_status,role_version,role_session_version,auth_tokens_revoked_before')
    .eq('id', authUser.id)
    .maybeSingle()
  if (error) {
    logger.error('auth.profile_lookup_failed', { userId: authUser.id, error: error.message })
    response.status(503).json({ error: 'Session authorization could not be verified.' })
    return false
  }
  if (!profile || profile.is_active !== true) {
    response.status(401).json({ error: 'Invalid session' })
    return false
  }
  if (
    profile.role !== 'customer'
    && profile.approval_status !== 'approved'
  ) {
    response.status(403).json({
      code: 'ROLE_APPROVAL_PENDING',
      error: 'Your account role is waiting for approval.',
    })
    return false
  }
  if (profile.role === 'admin' && profile.admin_approval_status !== 'approved') {
    response.status(403).json({
      code: 'ROLE_APPROVAL_PENDING',
      error: 'Your account role is waiting for approval.',
    })
    return false
  }
  const revokedAt = profile.auth_tokens_revoked_before
    ? Date.parse(profile.auth_tokens_revoked_before)
    : Number.NaN
  if (Number.isFinite(revokedAt) && (issuedAt === undefined || issuedAt * 1000 <= revokedAt)) {
    response.status(401).json({ code: 'SESSION_REVOKED', error: 'Your session has expired. Sign in again.' })
    return false
  }
  if (roleFeatureSession && (
    profile.role !== 'admin'
    || profile.is_active !== true
    || profile.approval_status !== 'approved'
    || profile.admin_approval_status !== 'approved'
    || profile.role_session_version !== roleFeatureSession.roleSessionVersion
  )) {
    response.status(401).json({ error: 'Invalid session' })
    return false
  }

  request.authUser = authUser
  request.authTokenIssuedAt = issuedAt
  request.authTokenExpiresAt = expiresAt
  request.actualProfile = profile
  request.roleFeatureSession = roleFeatureSession
  request.profile = roleFeatureSession
    ? { id: profile.id, role: roleFeatureSession.activeRole, full_name: profile.full_name }
    : { id: profile.id, role: profile.role, full_name: profile.full_name }
  return true
}

function switchedMutationIsAllowed(request: Request) {
  return request.method === 'POST'
    && request.originalUrl.split('?')[0]?.endsWith('/api/admin/role-switch/stop') === true
}

function rejectSwitchedMutation(request: Request, response: Response) {
  if (
    request.roleFeatureSession?.switched
    && request.method !== 'GET'
    && request.method !== 'HEAD'
    && !switchedMutationIsAllowed(request)
  ) {
    response.status(403).json({
      code: 'SWITCHED_MODE_RESTRICTED',
      error: 'This action is unavailable while viewing as another role.',
    })
    return true
  }
  return false
}

export async function requireAuth(request: Request, response: Response, next: NextFunction) {
  if (request.authUser && request.profile) {
    if (rejectSwitchedMutation(request, response)) return
    return next()
  }
  const token = request.headers.authorization?.replace(/^Bearer\s+/i, '')
  if (!token) return response.status(401).json({ error: 'Authentication required' })

  const resolved = await resolveAuthenticatedUser(token)
  if (!resolved.user) return response.status(401).json({ error: 'Invalid session' })
  const authUser = resolved.user

  if (!await attachAuthenticatedContext(request, response, authUser, resolved.issuedAt, resolved.expiresAt, resolved.roleFeatureSession)) return
  if (rejectSwitchedMutation(request, response)) return

  if (!request.authAuditRegistered && request.method !== 'GET' && request.method !== 'HEAD') {
    request.authAuditRegistered = true
    response.on('finish', () => {
      const offlineId = request.header('x-offline-mutation-id')
      if (offlineId) {
        void (async () => {
          const { error: offlineError } = await supabase.from('offline_mutations').update({
            conflict_status: response.statusCode < 400 ? 'applied' : 'conflict',
            server_version: response.statusCode,
            updated_at: new Date().toISOString(),
          }).eq('id', offlineId).eq('actor_id', authUser.id)
          if (offlineError) logger.warn('offline_mutation.update_failed', { requestId: response.locals.requestId, error: offlineError.message })
        })().catch((offlineError: unknown) => {
          logger.warn('offline_mutation.update_failed', { requestId: response.locals.requestId, error: offlineError instanceof Error ? offlineError.message : String(offlineError) })
        })
      }

      const after = auditBodySnapshot(request.body)
      void (async () => {
        const { error: auditError } = await supabase.from('audit_logs').insert({
          actor_id: authUser.id,
          action: `${request.method.toLowerCase()} ${request.route?.path ?? request.path}`,
          entity_type: request.baseUrl.split('/').filter(Boolean).pop() ?? 'api',
          entity_id: typeof request.params.id === 'string' ? request.params.id : undefined,
          metadata: { status: response.statusCode, requestId: response.locals.requestId, before: null, after, offlineMutationId: offlineId },
        })
        if (auditError) logger.warn('audit.write_failed', { requestId: response.locals.requestId, error: auditError.message })
      })().catch((auditError: unknown) => {
        logger.warn('audit.write_failed', { requestId: response.locals.requestId, error: auditError instanceof Error ? auditError.message : String(auditError) })
      })
    })
  }
  return next()
}

export async function optionalAuth(request: Request, response: Response, next: NextFunction) {
  const token = request.headers.authorization?.replace(/^Bearer\s+/i, '')
  if (!token) return next()

  const resolved = await resolveAuthenticatedUser(token)
  if (!resolved.user) return response.status(401).json({ error: 'Invalid session' })

  if (!await attachAuthenticatedContext(request, response, resolved.user, resolved.issuedAt, resolved.expiresAt, resolved.roleFeatureSession)) return
  if (rejectSwitchedMutation(request, response)) return
  return next()
}

export function authenticatedRateLimitKey(request: Request, fallback: () => string): string {
  if (!config.featureFlags.RATE_LIMIT_BY_USER) return fallback()
  return request.authUser?.id ? `user:${request.authUser.id}` : `ip:${request.ip}`
}

export function requireRole(...roles: string[]) {
  return (request: Request, response: Response, next: NextFunction) => {
    if (rejectSwitchedMutation(request, response)) return
    if (!request.profile || !roles.includes(request.profile.role)) return response.status(403).json({ error: 'Insufficient permissions' })
    next()
  }
}
