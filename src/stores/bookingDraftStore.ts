import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'

export type BookingDraft = {
  services: Array<{
    id: string
    serviceId: string
    quantity: number
    capacity?: string
  }>
  customer: {
    name: string
    company: string
    email: string
    bookingFor: 'myself' | 'someone_else'
    phone: string
    phoneVerified: boolean
  }
  site: {
    address: string
    latitude?: number
    longitude?: number
    siteType: 'Home' | 'Apartment' | 'Business' | 'Project' | ''
    bookingType: 'normal' | 'priority'
    date: string
    timeSlot: string
    notes: string
  }
  couponCode: string
  paymentMethod: 'upi' | 'card' | 'netbanking' | 'wallet' | 'cod'
  activeStep: 1 | 2 | 3 | 4
}

type BookingDraftState = {
  draft: BookingDraft
  setDraft: (draft: Partial<BookingDraft>) => void
  resetDraft: () => void
}

export const emptyBookingDraft: BookingDraft = {
  services: [],
  customer: {
    name: '',
    company: '',
    email: '',
    bookingFor: 'myself',
    phone: '',
    phoneVerified: false,
  },
  site: {
    address: '',
    siteType: '',
    bookingType: 'normal',
    date: '',
    timeSlot: '',
    notes: '',
  },
  couponCode: '',
  paymentMethod: 'upi',
  activeStep: 1,
}

export const useBookingDraftStore = create<BookingDraftState>()(
  persist(
    (set) => ({
      draft: emptyBookingDraft,
      setDraft: (draft) => set((state) => ({ draft: { ...state.draft, ...draft } })),
      resetDraft: () => set({ draft: emptyBookingDraft }),
    }),
    {
      name: 'urban-tanker-booking-draft',
      storage: createJSONStorage(() => sessionStorage),
      version: 1,
    },
  ),
)
