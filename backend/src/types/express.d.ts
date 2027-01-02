import type { User } from '@supabase/supabase-js'
declare global { namespace Express { interface Request { authUser?: User; profile?: { id: string; role: string; full_name: string; admin_role?: string | null; is_active?: boolean | null }; authSessionId?: string; adminMfaVerified?: boolean; authAuditRegistered?: boolean } } }
export {}
