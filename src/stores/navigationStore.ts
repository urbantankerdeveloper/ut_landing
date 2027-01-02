import { create } from 'zustand'

// Screens map to URLs in routing/paths.ts. The store keeps only UI state that is not part of the URL.
export type ScreenId = 'home' | 'services' | 'subscriptions' | 'booking' | 'yearly-contract' | 'coupons' | 'tracking' | 'partner' | 'terms' | 'policy' | 'account' | 'login' | 'request-admin-access' | 'about' | 'customer-workspace' | 'vendor-workspace' | 'admin-workspace' | 'dispatcher-workspace' | 'deliveryPartner-workspace'
export type WorkspaceRole = 'customer' | 'vendor' | 'admin' | 'dispatcher' | 'deliveryPartner'
type NavigationState = { mobileMenuOpen: boolean; partnerFormDirty: boolean; bookingCompleted: boolean; setMobileMenuOpen: (open: boolean) => void; setPartnerFormDirty: (dirty: boolean) => void; setBookingCompleted: (completed: boolean) => void }

export const useNavigationStore = create<NavigationState>((set) => ({
  mobileMenuOpen: false,
  partnerFormDirty: false,
  bookingCompleted: false,
  sessionDeliveryLocation: null,
  setMobileMenuOpen: (mobileMenuOpen) => set({ mobileMenuOpen }),
  setPartnerFormDirty: (partnerFormDirty) => set({ partnerFormDirty }),
  setBookingCompleted: (bookingCompleted) => set({ bookingCompleted }),
  setSessionDeliveryLocation: (sessionDeliveryLocation) => set({ sessionDeliveryLocation }),
}))
