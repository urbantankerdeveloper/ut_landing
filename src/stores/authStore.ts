import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { AuthUser } from '../api/auth'

type AuthState = {
  user: AuthUser | null
  accessToken: string | null
  normalAccessToken: string | null
  switched: boolean
  switchId: string | null
  activeRole: 'customer' | 'vendor' | 'dispatcher' | 'admin' | null
  switchedExpiresAt: string | null
  hasHydrated: boolean
  signIn: (user: AuthUser, accessToken?: string) => void
  setUser: (user: AuthUser) => void
  setAccessToken: (accessToken: string | null) => void
  setSwitchedSession: (input: { accessToken: string; switchId: string; activeRole: 'customer' | 'vendor' | 'dispatcher'; expiresAt: string }) => void
  stopSwitchedSession: () => string | null
  setHasHydrated: (hasHydrated: boolean) => void
  signOut: () => void
}

export const useAuthStore = create<AuthState>()(persist((set) => ({
  user: null, accessToken: null, normalAccessToken: null, switched: false, switchId: null, activeRole: null, switchedExpiresAt: null, hasHydrated: false,
  signIn: (user, accessToken) => set({ user, accessToken: accessToken ?? null }),
  setUser: (user) => set({ user }),
  setAccessToken: (accessToken) => set({ accessToken }),
  setSwitchedSession: (input) => set((state) => ({
    normalAccessToken: state.normalAccessToken ?? state.accessToken,
    accessToken: input.accessToken,
    switched: true,
    switchId: input.switchId,
    activeRole: input.activeRole,
    switchedExpiresAt: input.expiresAt,
  })),
  stopSwitchedSession: () => {
    let token: string | null = null
    set((state) => {
      token = state.normalAccessToken
      return {
        accessToken: state.normalAccessToken,
        normalAccessToken: null,
        switched: false,
        switchId: null,
        activeRole: 'admin',
        switchedExpiresAt: null,
      }
    })
    return token
  },
  setHasHydrated: (hasHydrated) => set({ hasHydrated }),
  signOut: () => set({ user: null, accessToken: null, normalAccessToken: null, switched: false, switchId: null, activeRole: null, switchedExpiresAt: null }),
}), {
  name: 'urban-tanker-auth',
  storage: createJSONStorage(() => sessionStorage),
  partialize: (state) => ({ user: state.user }),
  onRehydrateStorage: () => (state) => state?.setHasHydrated(true),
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
