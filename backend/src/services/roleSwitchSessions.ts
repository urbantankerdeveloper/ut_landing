import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { SignJWT, decodeJwt, jwtVerify } from 'jose'
import { config } from '../config.js'
import { logger } from '../lib/logger.js'
import { supabase } from '../supabase.js'

export type AdminRole = 'customer' | 'vendor' | 'dispatcher' | 'admin'
export type RoleFeatureClient = 'web' | 'android' | 'ios'
export type RoleFeaturePurpose = 'role-switch' | 'role-change' | 'role-change-undo'

export type RoleFeatureSession = {
  id: string
  adminId: string
  activeRole: AdminRole
  switched: boolean
  switchId: string | null
  expiresAt: number
  issuedAt: number
  roleSessionVersion: number
}

const issuer = 'urban-tanker-role-features'
const audience = 'urban-tanker-api'
const accessLifetimeSeconds = 30 * 60

function signingKey() {
  if (!config.ROLE_FEATURE_TOKEN_SECRET) {
    throw new Error('ROLE_FEATURE_TOKEN_SECRET is required to issue admin role feature tokens.')
  }
  return new TextEncoder().encode(config.ROLE_FEATURE_TOKEN_SECRET)
}

export function isRoleFeatureToken(token: string) {
  try {
    return decodeJwt(token).iss === issuer
  } catch {
    return false
  }
}

export function hashRoleFeatureSecret(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export async function createRoleFeatureAccessToken(input: {
  adminId: string
  activeRole: AdminRole
  switched: boolean
  client: RoleFeatureClient
  device: string | null
  roleSessionVersion: number
  adminSessionExpiresAt: number
}) {
  const sessionId = randomUUID()
  const now = Math.floor(Date.now() / 1000)
  const expiresAt = Math.min(now + accessLifetimeSeconds, input.adminSessionExpiresAt)
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    throw new Error('ADMIN_SESSION_EXPIRED')
  }
  const switchId = input.switched ? sessionId : null
  const { error } = await supabase.rpc('create_admin_role_feature_session', {
    p_session_id: sessionId,
    p_actor_admin_id: input.adminId,
    p_active_role: input.activeRole,
    p_switched: input.switched,
    p_client: input.client,
    p_device: input.device,
    p_expires_at: new Date(expiresAt * 1000).toISOString(),
  })
  if (error) throw new Error(`Could not create role feature session: ${error.message}`)

  try {
    const token = await new SignJWT({
      actualRole: 'admin',
      activeRole: input.activeRole,
      switched: input.switched,
      switchId,
      roleFeatureSession: true,
      roleSessionVersion: input.roleSessionVersion,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(input.adminId)
      .setJti(sessionId)
      .setIssuedAt(now)
      .setExpirationTime(expiresAt)
      .sign(signingKey())
    return { token, sessionId, switchId, expiresAt }
  } catch (error) {
    await supabase.from('admin_role_feature_sessions')
      .update({ revoked_at: new Date().toISOString() })
      .eq('id', sessionId)
    throw error
  }
}

export async function resolveRoleFeatureAccessToken(token: string): Promise<RoleFeatureSession | null> {
  if (!config.featureFlags.adminRoleSwitcher) return null
  const { payload } = await jwtVerify(token, signingKey(), {
    issuer,
    audience,
    algorithms: ['HS256'],
    requiredClaims: ['sub', 'iat', 'exp', 'jti'],
  })
  if (
    typeof payload.sub !== 'string'
    || typeof payload.jti !== 'string'
    || typeof payload.activeRole !== 'string'
    || !['customer', 'vendor', 'dispatcher', 'admin'].includes(payload.activeRole)
    || typeof payload.switched !== 'boolean'
    || typeof payload.roleSessionVersion !== 'number'
  ) {
    return null
  }
  const { data: session, error } = await supabase
    .from('admin_role_feature_sessions')
    .select('id,actor_admin_id,active_role,switched,switch_id,expires_at,revoked_at')
    .eq('id', payload.jti)
    .eq('actor_admin_id', payload.sub)
    .maybeSingle()
  if (error) throw new Error(`Could not validate role feature session: ${error.message}`)
  if (
    !session
    || session.revoked_at
    || Date.parse(session.expires_at) <= Date.now()
    || session.active_role !== payload.activeRole
    || session.switched !== payload.switched
    || session.switch_id !== (payload.switchId ?? null)
  ) return null

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('role,is_active,approval_status,admin_approval_status,role_session_version')
    .eq('id', payload.sub)
    .maybeSingle()
  if (profileError) throw new Error(`Could not validate role feature actor: ${profileError.message}`)
  if (
    !profile
    || profile.role !== 'admin'
    || profile.is_active !== true
    || profile.approval_status !== 'approved'
    || profile.admin_approval_status !== 'approved'
    || profile.role_session_version !== payload.roleSessionVersion
  ) return null

  return {
    id: session.id,
    adminId: payload.sub,
    activeRole: payload.activeRole as AdminRole,
    switched: payload.switched,
    switchId: session.switch_id,
    expiresAt: Date.parse(session.expires_at),
    issuedAt: payload.iat!,
    roleSessionVersion: payload.roleSessionVersion,
  }
}

export async function issueReauthProof(input: {
  adminId: string
  purpose: RoleFeaturePurpose
  client: RoleFeatureClient
}) {
  const proof = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000)
  const { error } = await supabase.from('admin_role_reauth_proofs').insert({
    actor_admin_id: input.adminId,
    purpose: input.purpose,
    client: input.client,
    proof_hash: hashRoleFeatureSecret(proof),
    expires_at: expiresAt.toISOString(),
  })
  if (error) throw new Error(`Could not issue re-auth proof: ${error.message}`)
  return { proof, expiresAt: expiresAt.toISOString() }
}

export async function consumeReauthProof(input: {
  adminId: string
  purpose: RoleFeaturePurpose
  client: RoleFeatureClient
  proof: string
}) {
  const { data, error } = await supabase.rpc('consume_admin_role_reauth_proof', {
    p_actor_admin_id: input.adminId,
    p_purpose: input.purpose,
    p_client: input.client,
    p_proof_hash: hashRoleFeatureSecret(input.proof),
  })
  if (error) throw new Error(`Could not consume re-auth proof: ${error.message}`)
  return data === true
}

export async function revokeRoleFeatureSessionsForUser(userId: string) {
  const { data, error } = await supabase.rpc('revoke_admin_role_feature_sessions', {
    p_user_id: userId,
  })
  if (error || data !== true) {
    logger.error('admin_role.session_revoke_failed', { userId, error: error?.message ?? 'Profile not found' })
    throw new Error(`Could not revoke role feature sessions: ${error?.message ?? 'Profile not found'}`)
  }
}

export async function revokeRoleFeatureSession(sessionId: string) {
  const { error } = await supabase
    .from('admin_role_feature_sessions')
    .update({ revoked_at: new Date().toISOString(), active_client_key: null })
    .eq('id', sessionId)
    .is('revoked_at', null)
  if (error) throw new Error(`Could not revoke role feature session: ${error.message}`)
}

export function roleFeatureAccessLifetimeSeconds() {
  return accessLifetimeSeconds
}

export function roleFeatureClient(value: string | undefined, userAgent = ''): RoleFeatureClient {
  if (value === 'web' || value === 'android' || value === 'ios') return value
  if (value === 'mobile') return /android/i.test(userAgent) ? 'android' : 'ios'
  return 'web'
}

export function roleFeatureDevice(value: string | undefined) {
  return value?.trim().slice(0, 200) || null
}
