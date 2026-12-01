import type { User } from '@supabase/supabase-js'
declare global {
  namespace Express {
    interface Request {
      authUser?: User
      profile?: { id: string; role: string; full_name: string }
      actualProfile?: {
        id: string
        role: string
        full_name: string
        phone_e164?: string | null
        is_active?: boolean
        approval_status?: string | null
        admin_approval_status?: string | null
        role_version?: number
        role_session_version?: number
        auth_tokens_revoked_before?: string | null
      }
      roleFeatureSession?: {
        id: string
        adminId: string
        activeRole: 'customer' | 'vendor' | 'dispatcher' | 'admin'
        switched: boolean
        switchId: string | null
        expiresAt: number
        issuedAt: number
        roleSessionVersion: number
      }
      authTokenIssuedAt?: number
      authTokenExpiresAt?: number
      authAuditRegistered?: boolean
    }
  }
}
export {}
