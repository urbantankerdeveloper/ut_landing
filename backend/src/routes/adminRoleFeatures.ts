import { Router, type NextFunction, type Request, type Response } from 'express'
import { timingSafeEqual } from 'node:crypto'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { authSupabase, supabase } from '../supabase.js'
import { requireAuth } from '../middleware/auth.js'
import { logger } from '../lib/logger.js'
import { limiterStore } from '../services/scaling.js'
import { hashMpinForUser } from './auth.js'
import { notifyUser } from '../services/providers.js'
import {
  changeUserRole,
  listRoleChanges,
  listRoleFeatureUsers,
  listRoleSwitchSessions,
  previewUserRoleChange,
  undoUserRoleChange,
  writeRoleFeatureAudit,
  type RoleAuditContext,
} from '../services/roleManagement.js'
import {
  consumeReauthProof,
  createRoleFeatureAccessToken,
  issueReauthProof,
  revokeRoleFeatureSession,
  roleFeatureClient,
  roleFeatureDevice,
  type AdminRole,
  type RoleFeaturePurpose,
} from '../services/roleSwitchSessions.js'
import { config } from '../config.js'
import { disconnectRoleFeatureSockets, disconnectUserSockets, emitRealtimeToAdmins } from '../services/realtime.js'
import { invalidateAuthProfile, invalidateAuthVendor } from '../services/authCache.js'

const router = Router()
const roleSchema = z.enum(['customer', 'vendor', 'dispatcher', 'admin'])
const switchRoleSchema = z.enum(['customer', 'vendor', 'dispatcher'])
const pageSchema = z.coerce.number().int().min(1).max(10_000).default(1)
const pageSizeSchema = z.coerce.number().int().min(1).max(100).default(25)
const featureLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: limiterStore('rl:admin-role-features:'),
  message: { code: 'RATE_LIMITED', error: 'Too many role feature requests. Try again later.' },
})
const reauthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  store: limiterStore('rl:admin-role-reauth:'),
  message: { code: 'RATE_LIMITED', error: 'Too many verification attempts. Try again later.' },
})

function disabledFeature(response: Response) {
  return response.status(404).json({
    code: 'FEATURE_DISABLED',
    error: 'This feature is currently unavailable.',
  })
}

function featureEnabled(flag: 'adminRoleSwitcher' | 'adminRoleManagement') {
  return (_request: Request, response: Response, next: NextFunction) => {
    if (!config.featureFlags[flag]) return disabledFeature(response)
    next()
  }
}

function isApprovedActiveAdmin(request: Request) {
  const profile = request.actualProfile
  return Boolean(
    profile
    && profile.role === 'admin'
    && profile.is_active === true
    && profile.approval_status === 'approved'
    && profile.admin_approval_status === 'approved',
  )
}

function auditContext(request: Request): RoleAuditContext | null {
  const actorAdminId = request.actualProfile?.id
  if (!actorAdminId) return null
  return {
    actorAdminId,
    client: roleFeatureClient(
      request.header('x-client-platform') ?? request.header('x-platform'),
      request.header('user-agent') ?? '',
    ),
    ip: request.ip ?? request.socket.remoteAddress ?? 'unknown',
    device: roleFeatureDevice(request.header('x-device-name')),
    switchId: request.roleFeatureSession?.switchId,
  }
}

function targetRouteId(request: Request) {
  const value = request.params.userId ?? request.params.id
  return typeof value === 'string' ? value : null
}

async function recordDenied(request: Request, action: string, reason: string) {
  const context = auditContext(request)
  if (!context) return
  try {
    await writeRoleFeatureAudit({
      ...context,
      action,
      outcome: 'denied',
      details: { denialCode: reason },
    })
  } catch (error) {
    logger.error('admin_role.denied_audit_failed', {
      action,
      actorId: context.actorAdminId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function requireApprovedAdmin(allowSwitched = false) {
  return async (request: Request, response: Response, next: NextFunction) => {
    if (!isApprovedActiveAdmin(request)) {
      await recordDenied(request, 'admin-role-feature-access', 'ADMIN_REQUIRED')
      return response.status(403).json({
        code: 'ADMIN_REQUIRED',
        error: 'Only an approved, active admin can use this feature.',
      })
    }
    if (request.roleFeatureSession?.switched && !allowSwitched) {
      await recordDenied(request, 'admin-role-feature-access', 'SWITCHED_MODE_RESTRICTED')
      return response.status(403).json({
        code: 'SWITCHED_MODE_RESTRICTED',
        error: 'This action is unavailable while viewing as another role.',
      })
    }
    return next()
  }
}

function adminProfileFromRequest(request: Request) {
  return request.actualProfile!
}

function mapFeatureError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  const known: Array<[string, number, string]> = [
    ['ADMIN_REQUIRED', 403, 'Only an approved, active admin can use this feature.'],
    ['SWITCHED_MODE_RESTRICTED', 403, 'This action is unavailable while viewing as another role.'],
    ['REAUTH_REQUIRED', 403, 'Please verify your identity again to continue.'],
    ['INVALID_REAUTH_PROOF', 401, 'Identity verification failed. Verify again to continue.'],
    ['INVALID_ROLE', 422, 'Choose a valid role.'],
    ['INVALID_REQUEST', 400, 'Check the information and try again.'],
    ['USER_NOT_FOUND', 404, 'This user could not be found.'],
    ['ROLE_CHANGE_NOT_FOUND', 404, 'This role change could not be found.'],
    ['SELF_ROLE_CHANGE_BLOCKED', 409, 'You cannot change your own role.'],
    ['LAST_ADMIN_PROTECTED', 409, 'This change would leave no active approved admin.'],
    ['OPEN_ORDERS_BLOCK', 409, 'This user has open work. Reassign it before changing their role.'],
    ['ROLE_CHANGE_CONFLICT', 409, "This user's role changed. Refresh and try again."],
    ['UNDO_WINDOW_EXPIRED', 409, 'The 24-hour undo period has expired.'],
    ['ROLE_SWITCH_ALREADY_ACTIVE', 409, 'Switch back from the active role view before starting another.'],
    ['ROLE_APPROVAL_PENDING', 409, 'The role change is waiting for the required approval.'],
    ['SESSION_REVOKED', 401, 'Your session has expired. Sign in again.'],
    ['ADMIN_SESSION_EXPIRED', 401, 'Your admin session has expired. Sign in again.'],
    ['IDENTITY_CONFIRMATION_REQUIRED', 400, "Type the user's name or phone to confirm this admin role change."],
  ]
  for (const [code, status, userMessage] of known) {
    if (message.includes(code)) return { code, status, error: userMessage }
  }
  return { code: 'ROLE_FEATURE_REQUEST_FAILED', status: 500, error: 'The request could not be completed. Try again later.' }
}

async function reportFailure(response: Response, error: unknown, action: string, request: Request) {
  const context = auditContext(request)
  const mapped = mapFeatureError(error)
  logger.error('admin_role.request_failed', {
    action,
    actorId: context?.actorAdminId,
    targetId: targetRouteId(request),
    code: mapped.code,
    error: error instanceof Error ? error.message : String(error),
  })
  if (context) {
    try {
      await writeRoleFeatureAudit({
        ...context,
        action,
        outcome: mapped.status === 403 || mapped.status === 409 ? 'denied' : 'failed',
        targetUserId: targetRouteId(request),
        details: { failureCode: mapped.code },
      })
    } catch (auditError) {
      logger.error('admin_role.failure_audit_failed', {
        action,
        actorId: context.actorAdminId,
        error: auditError instanceof Error ? auditError.message : String(auditError),
      })
    }
  }
  return response.status(mapped.status).json({ code: mapped.code, error: mapped.error })
}

function normalizePhone(value: string) {
  return value.trim().replace(/\s+/g, ' ')
}

async function verifyReauthCredential(request: Request, method: 'password' | 'mpin', credential: string) {
  const admin = request.authUser!
  if (method === 'password') {
    if (!admin.email) return false
    const { data, error } = await authSupabase.auth.signInWithPassword({
      email: admin.email,
      password: credential,
    })
    return !error && data.user?.id === admin.id
  }
  if (!/^\d{4,6}$/.test(credential)) return false
  const { data, error } = await supabase.from('user_mpin_credentials')
    .select('pin_digest')
    .eq('user_id', admin.id)
    .maybeSingle()
  if (error) throw new Error(`Could not verify MPIN: ${error.message}`)
  if (!data?.pin_digest) return false
  const candidate = Buffer.from(hashMpinForUser(admin.id, credential))
  const stored = Buffer.from(data.pin_digest)
  return candidate.length === stored.length && cryptoTimingSafeEqual(candidate, stored)
}

function cryptoTimingSafeEqual(left: Buffer, right: Buffer) {
  return left.length === right.length && timingSafeEqual(left, right)
}

async function consumeProof(request: Request, proof: string, purpose: RoleFeaturePurpose) {
  const context = auditContext(request)
  if (!context || !await consumeReauthProof({
    adminId: context.actorAdminId,
    purpose,
    client: context.client,
    proof,
  })) {
    const error = new Error('INVALID_REAUTH_PROOF')
    error.name = 'InvalidReauthProofError'
    throw error
  }
  return context
}

async function notifyRoleChange(targetUserId: string): Promise<'queued' | 'not-queued'> {
  const [{ data: profile, error: profileError }, { data: authResult, error: authError }] = await Promise.all([
    supabase.from('profiles').select('phone_e164').eq('id', targetUserId).maybeSingle(),
    authSupabase.auth.admin.getUserById(targetUserId),
  ])
  if (profileError || authError) {
    throw new Error(`Could not load role change notification contact: ${profileError?.message ?? authError?.message}`)
  }
  const phone = profile?.phone_e164 ?? undefined
  const result = await notifyUser({
    email: authResult.user?.email ?? undefined,
    phone,
    whatsapp: phone,
  }, 'Account role updated', 'Your Urban Tanker account role was updated. Please sign in again.')
  const queued = result.some((delivery) => delivery.queued)
  if (!queued) {
    logger.warn('admin_role.user_notification_not_queued', {
      targetUserId,
      reasons: result.map((delivery) => delivery.reason),
    })
    return 'not-queued'
  }
  return 'queued'
}

router.post(
  '/role-feature-reauth',
  (request, response, next) => {
    const purpose = request.body?.purpose
    const flag = purpose === 'role-switch'
      ? 'adminRoleSwitcher'
      : purpose === 'role-change' || purpose === 'role-change-undo'
        ? 'adminRoleManagement'
        : null
    if (!flag) return response.status(400).json({ code: 'INVALID_REQUEST', error: 'Check the information and try again.' })
    return featureEnabled(flag)(request, response, next)
  },
  requireAuth,
  reauthLimiter,
  requireApprovedAdmin(),
  async (request, response) => {
    const parsed = z.object({
      purpose: z.enum(['role-switch', 'role-change', 'role-change-undo']),
      method: z.enum(['password', 'mpin']),
      credential: z.string().min(1).max(256),
    }).strict().safeParse(request.body)
    if (!parsed.success) {
      await recordDenied(request, 'role-feature-reauth', 'INVALID_REQUEST')
      return response.status(400).json({ code: 'INVALID_REQUEST', error: 'Check the information and try again.' })
    }
    try {
      if (!await verifyReauthCredential(request, parsed.data.method, parsed.data.credential)) {
        await recordDenied(request, 'role-feature-reauth', 'INVALID_REAUTH_PROOF')
        return response.status(401).json({
          code: 'INVALID_REAUTH_PROOF',
          error: 'Identity verification failed. Verify again to continue.',
        })
      }
      const context = auditContext(request)!
      const issued = await issueReauthProof({
        adminId: context.actorAdminId,
        purpose: parsed.data.purpose,
        client: context.client,
      })
      await writeRoleFeatureAudit({
        ...context,
        action: 'role-feature-reauth',
        outcome: 'success',
        details: { purpose: parsed.data.purpose, expiresAt: issued.expiresAt },
      })
      return response.json({ reauthProof: issued.proof, expiresAt: issued.expiresAt })
    } catch (error) {
      return reportFailure(response, error, 'role-feature-reauth', request)
    }
  },
)

router.post(
  '/role-switch/start',
  featureEnabled('adminRoleSwitcher'),
  requireAuth,
  featureLimiter,
  requireApprovedAdmin(),
  async (request, response) => {
    if (typeof request.body?.reauthProof !== 'string' || request.body.reauthProof.length < 32) {
      await recordDenied(request, 'role-switch-start', 'REAUTH_REQUIRED')
      return response.status(403).json({
        code: 'REAUTH_REQUIRED',
        error: 'Please verify your identity again to continue.',
      })
    }
    const parsed = z.object({
      targetRole: switchRoleSchema,
      reauthProof: z.string().min(32).max(256),
    }).strict().safeParse(request.body)
    if (!parsed.success) {
      await recordDenied(request, 'role-switch-start', 'INVALID_REQUEST')
      return response.status(400).json({ code: 'INVALID_REQUEST', error: 'Check the information and try again.' })
    }
    try {
      const context = await consumeProof(request, parsed.data.reauthProof, 'role-switch')
      const profile = adminProfileFromRequest(request)
      const session = await createRoleFeatureAccessToken({
        adminId: profile.id,
        activeRole: parsed.data.targetRole,
        switched: true,
        client: context.client,
        device: context.device,
        roleSessionVersion: profile.role_session_version!,
        adminSessionExpiresAt: request.authTokenExpiresAt ?? 0,
      })
      try {
        await writeRoleFeatureAudit({
          ...context,
          action: 'role-switch-start',
          fromRole: 'admin',
          toRole: parsed.data.targetRole,
          switchId: session.switchId,
          outcome: 'success',
          details: { expiresAt: new Date(session.expiresAt * 1000).toISOString() },
        })
      } catch (auditError) {
        await revokeRoleFeatureSession(session.sessionId)
        throw auditError
      }
      return response.json({
        accessToken: session.token,
        switchId: session.switchId,
        activeRole: parsed.data.targetRole,
        expiresAt: new Date(session.expiresAt * 1000).toISOString(),
      })
    } catch (error) {
      return reportFailure(response, error, 'role-switch-start', request)
    }
  },
)

router.post(
  '/role-switch/stop',
  featureEnabled('adminRoleSwitcher'),
  requireAuth,
  featureLimiter,
  requireApprovedAdmin(true),
  async (request, response) => {
    const session = request.roleFeatureSession
    if (!session?.switched || !session.switchId) {
      return response.status(409).json({ code: 'INVALID_REQUEST', error: 'There is no active role view to stop.' })
    }
    try {
      const context = auditContext(request)!
      await revokeRoleFeatureSession(session.id)
      const profile = adminProfileFromRequest(request)
      const adminToken = await createRoleFeatureAccessToken({
        adminId: profile.id,
        activeRole: 'admin',
        switched: false,
        client: context.client,
        device: context.device,
        roleSessionVersion: profile.role_session_version!,
        adminSessionExpiresAt: request.authTokenExpiresAt ?? 0,
      })
      await writeRoleFeatureAudit({
        ...context,
        action: 'role-switch-stop',
        fromRole: session.activeRole,
        toRole: 'admin',
        switchId: session.switchId,
        outcome: 'success',
      })
      disconnectRoleFeatureSockets(session.switchId)
      return response.json({ accessToken: adminToken.token, activeRole: 'admin' })
    } catch (error) {
      return reportFailure(response, error, 'role-switch-stop', request)
    }
  },
)

router.get(
  '/role-switch/status',
  featureEnabled('adminRoleSwitcher'),
  requireAuth,
  featureLimiter,
  requireApprovedAdmin(true),
  (request, response) => {
    const session = request.roleFeatureSession
    if (!session?.switched || !session.switchId) return response.json({ switched: false, activeRole: 'admin' })
    return response.json({
      switched: true,
      switchId: session.switchId,
      activeRole: session.activeRole,
      expiresAt: new Date(session.expiresAt).toISOString(),
    })
  },
)

router.get(
  '/role-switch/sessions',
  featureEnabled('adminRoleSwitcher'),
  requireAuth,
  featureLimiter,
  requireApprovedAdmin(),
  async (request, response) => {
    const parsed = z.object({
      page: pageSchema,
      pageSize: pageSizeSchema,
      outcome: z.enum(['success', 'denied', 'failed']).optional(),
      targetRole: switchRoleSchema.optional(),
      actorAdminId: z.string().uuid().optional(),
    }).safeParse(request.query)
    if (!parsed.success) return response.status(400).json({ code: 'INVALID_REQUEST', error: 'Check the information and try again.' })
    try {
      return response.json(await listRoleSwitchSessions({
        actorAdminId: parsed.data.actorAdminId,
        targetRole: parsed.data.targetRole,
        outcome: parsed.data.outcome,
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
      }))
    } catch (error) {
      return reportFailure(response, error, 'role-switch-sessions-list', request)
    }
  },
)

router.get(
  '/users',
  featureEnabled('adminRoleManagement'),
  requireAuth,
  featureLimiter,
  requireApprovedAdmin(),
  async (request, response) => {
    const parsed = z.object({
      search: z.string().trim().max(100).optional(),
      role: roleSchema.optional(),
      status: z.enum(['active', 'inactive', 'pending']).optional(),
      page: pageSchema,
      pageSize: pageSizeSchema,
    }).safeParse(request.query)
    if (!parsed.success) return response.status(400).json({ code: 'INVALID_REQUEST', error: 'Check the information and try again.' })
    try {
      return response.json(await listRoleFeatureUsers(parsed.data))
    } catch (error) {
      return reportFailure(response, error, 'role-users-list', request)
    }
  },
)

router.get(
  '/users/:userId/role-change/preview',
  featureEnabled('adminRoleManagement'),
  requireAuth,
  featureLimiter,
  requireApprovedAdmin(),
  async (request, response) => {
    const parsedId = z.string().uuid().safeParse(request.params.userId)
    const parsedQuery = z.object({ newRole: roleSchema }).strict().safeParse(request.query)
    if (!parsedId.success) return response.status(404).json({ code: 'USER_NOT_FOUND', error: 'This user could not be found.' })
    if (!parsedQuery.success) return response.status(400).json({ code: 'INVALID_REQUEST', error: 'Check the information and try again.' })
    try {
      const preview = await previewUserRoleChange(parsedId.data, parsedQuery.data.newRole)
      if (!preview) return response.status(404).json({ code: 'USER_NOT_FOUND', error: 'This user could not be found.' })
      return response.json(preview)
    } catch (error) {
      return reportFailure(response, error, 'role-change-preview', request)
    }
  },
)

router.post(
  '/users/:userId/role-change',
  featureEnabled('adminRoleManagement'),
  requireAuth,
  featureLimiter,
  requireApprovedAdmin(),
  async (request, response) => {
    if (typeof request.body?.reauthProof !== 'string' || request.body.reauthProof.length < 32) {
      await recordDenied(request, 'role-change', 'REAUTH_REQUIRED')
      return response.status(403).json({
        code: 'REAUTH_REQUIRED',
        error: 'Please verify your identity again to continue.',
      })
    }
    const parsed = z.object({
      newRole: roleSchema,
      reason: z.string().trim().min(3).max(1000),
      reauthProof: z.string().min(32).max(256),
      confirm: z.literal(true),
      expectedVersion: z.number().int().positive(),
      identityConfirmation: z.string().max(200).default(''),
    }).strict().safeParse(request.body)
    const userId = z.string().uuid().safeParse(request.params.userId)
    if (!parsed.success || !userId.success) {
      await recordDenied(request, 'role-change', 'INVALID_REQUEST')
      return response.status(400).json({ code: 'INVALID_REQUEST', error: 'Check the information and try again.' })
    }
    try {
      const context = await consumeProof(request, parsed.data.reauthProof, 'role-change')
      const result = await changeUserRole({
        ...context,
        targetUserId: userId.data,
        newRole: parsed.data.newRole,
        reason: parsed.data.reason,
        identityConfirmation: normalizePhone(parsed.data.identityConfirmation),
        expectedVersion: parsed.data.expectedVersion,
      })
      await Promise.all([
        invalidateAuthProfile(userId.data),
        invalidateAuthVendor(userId.data),
      ])
      disconnectUserSockets(userId.data)
      emitRealtimeToAdmins('role-management:changed', { userId: userId.data, changeId: result.changeId })
        let notificationStatus: 'queued' | 'not-queued' | 'failed' = 'queued'
        try {
          notificationStatus = await notifyRoleChange(userId.data)
        } catch (notificationError) {
          notificationStatus = 'failed'
          logger.error('admin_role.user_notification_failed', {
            targetUserId: userId.data,
            changeId: result.changeId,
            error: notificationError instanceof Error ? notificationError.message : String(notificationError),
          })
        }
        return response.json({ ...result, notificationStatus })
    } catch (error) {
      return reportFailure(response, error, 'role-change', request)
    }
  },
)

router.get(
  '/role-changes',
  featureEnabled('adminRoleManagement'),
  requireAuth,
  featureLimiter,
  requireApprovedAdmin(),
  async (request, response) => {
    const parsed = z.object({
      actorAdminId: z.string().uuid().optional(),
      targetUserId: z.string().uuid().optional(),
      fromRole: roleSchema.optional(),
      toRole: roleSchema.optional(),
      page: pageSchema,
      pageSize: pageSizeSchema,
    }).safeParse(request.query)
    if (!parsed.success) return response.status(400).json({ code: 'INVALID_REQUEST', error: 'Check the information and try again.' })
    try {
      return response.json(await listRoleChanges(parsed.data))
    } catch (error) {
      return reportFailure(response, error, 'role-changes-list', request)
    }
  },
)

router.post(
  '/role-changes/:id/undo',
  featureEnabled('adminRoleManagement'),
  requireAuth,
  featureLimiter,
  requireApprovedAdmin(),
  async (request, response) => {
    if (typeof request.body?.reauthProof !== 'string' || request.body.reauthProof.length < 32) {
      await recordDenied(request, 'role-change-undo', 'REAUTH_REQUIRED')
      return response.status(403).json({
        code: 'REAUTH_REQUIRED',
        error: 'Please verify your identity again to continue.',
      })
    }
    const parsed = z.object({
      reauthProof: z.string().min(32).max(256),
      confirm: z.literal(true),
      expectedVersion: z.number().int().positive(),
      identityConfirmation: z.string().max(200).default(''),
    }).strict().safeParse(request.body)
    const changeId = z.string().uuid().safeParse(request.params.id)
    if (!parsed.success || !changeId.success) {
      await recordDenied(request, 'role-change-undo', 'INVALID_REQUEST')
      return response.status(400).json({ code: 'INVALID_REQUEST', error: 'Check the information and try again.' })
    }
    try {
      const context = await consumeProof(request, parsed.data.reauthProof, 'role-change-undo')
      const result = await undoUserRoleChange({
        ...context,
        changeId: changeId.data,
        expectedVersion: parsed.data.expectedVersion,
        identityConfirmation: normalizePhone(parsed.data.identityConfirmation),
      })
      await Promise.all([
        invalidateAuthProfile(String(result.userId)),
        invalidateAuthVendor(String(result.userId)),
      ])
      disconnectUserSockets(String(result.userId))
      emitRealtimeToAdmins('role-management:changed', { userId: result.userId, changeId: result.changeId, undone: true })
      let notificationStatus: 'queued' | 'not-queued' | 'failed' = 'queued'
      try {
        notificationStatus = await notifyRoleChange(String(result.userId))
      } catch (notificationError) {
        notificationStatus = 'failed'
        logger.error('admin_role.user_notification_failed', {
          targetUserId: result.userId,
          changeId: result.changeId,
          error: notificationError instanceof Error ? notificationError.message : String(notificationError),
        })
      }
      return response.json({ ...result, notificationStatus })
    } catch (error) {
      return reportFailure(response, error, 'role-change-undo', request)
    }
  },
)

export default router
