import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { AuthUser } from '../api/auth'
import type { WorkspaceRole } from './navigationStore'

export type AuthUserHint = { id?: string; role: WorkspaceRole }
type PersistedAuthState = { userHint: AuthUserHint | null }
type AuthState = {
  user: AuthUser | null
  userHint: AuthUserHint | null
  accessToken: string | null
  hasHydrated: boolean
  isRestoringProfile: boolean
  signIn: (user: AuthUser, accessToken?: string) => void
  setUser: (user: AuthUser) => void
  setAccessToken: (accessToken: string | null) => void
  setHasHydrated: (hasHydrated: boolean) => void
  setProfileRestoring: (isRestoringProfile: boolean) => void
  signOut: () => void
}

function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return value === 'customer' || value === 'vendor' || value === 'admin' || value === 'dispatcher' || value === 'super_admin' || value === 'ops' || value === 'finance'
}

function migratePersistedAuth(value: unknown): PersistedAuthState {
  if (typeof value !== 'object' || value === null) return { userHint: null }
  const persisted = value as { user?: Partial<AuthUser>; userHint?: Partial<AuthUserHint> }
  const role = persisted.userHint?.role ?? persisted.user?.role
  if (!isWorkspaceRole(role)) return { userHint: null }
  const id = persisted.userHint?.id ?? persisted.user?.id
  return { userHint: { role, ...(typeof id === 'string' ? { id } : {}) } }
}

export function persistedAuthState(
  state: Pick<AuthState, 'user' | 'userHint'>,
): PersistedAuthState {
  return {
    userHint: state.user
      ? { ...(state.user.id ? { id: state.user.id } : {}), role: state.user.role }
      : state.userHint,
  }
}

export const useAuthStore = create<AuthState>()(persist<AuthState, [], [], PersistedAuthState>((set) => ({
  user: null,
  userHint: null,
  accessToken: null,
  hasHydrated: false,
  isRestoringProfile: false,
  signIn: (user, accessToken) => set({
    user,
    userHint: { ...(user.id ? { id: user.id } : {}), role: user.role },
    accessToken: accessToken ?? null,
    isRestoringProfile: false,
  }),
  setUser: (user) => set({
    user,
    userHint: { ...(user.id ? { id: user.id } : {}), role: user.role },
  }),
  setAccessToken: (accessToken) => set({ accessToken }),
  setHasHydrated: (hasHydrated) => set({ hasHydrated }),
  setProfileRestoring: (isRestoringProfile) => set({ isRestoringProfile }),
  signOut: () => set({ user: null, userHint: null, accessToken: null, isRestoringProfile: false }),
}), {
  name: 'urban-tanker-auth',
  storage: createJSONStorage(() => sessionStorage),
  version: 1,
  migrate: migratePersistedAuth,
  partialize: persistedAuthState,
  onRehydrateStorage: () => (state) => {
    if (!state) return
    state.setHasHydrated(true)
    if (state.userHint && !state.user) state.setProfileRestoring(true)
  },
}))

export function updateStoredUserProfile(profile: Pick<AuthUser, 'name' | 'email' | 'phone' | 'phoneVerified'>) {
  const current = useAuthStore.getState().user
  if (!current) return
  useAuthStore.getState().setUser({
    ...current,
    name: profile.name,
    email: profile.email ?? current.email,
    phone: profile.phone ?? current.phone,
    phoneVerified: profile.phoneVerified ?? current.phoneVerified,
  })
}
