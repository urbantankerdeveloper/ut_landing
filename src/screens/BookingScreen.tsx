import { Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { lazyWithRetry } from '../utils/lazyWithRetry'
import { Controller, useForm, useWatch } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { ArrowLeft, ArrowRight, Banknote, Check, CheckCircle2, CreditCard, Crosshair, MapPin, Phone, Plus, Trash2, Wallet } from 'lucide-react'
import { useAppNavigation } from '../routing/useAppNavigation'
import { useCreateCustomerAddress, useCreateCustomerBooking, useCreateMultiServiceOrder, useCustomerAddresses, useCustomerOffers, useCustomerPhoneVerification, useCustomerPricing, useCustomerServices } from '../hooks/useCustomerData'
import { useCouponValidation, useRazorpayPayment } from '../hooks/useFrontendFeatures'
import { useFeatureFlags } from '../hooks/useFeatureFlags'
import { CheckoutError } from '../utils/razorpayCheckout'
import { PaymentReceiptCard } from '../components/PaymentReceiptCard'
import { PhoneVerifyDialog } from '../components/PhoneVerifyDialog'
import { BookingPhoneCodeDialog } from '../components/BookingPhoneCodeDialog'
import { authApi } from '../api/auth'
import { useAuthStore } from '../stores/authStore'
import { customerApi, type BookingPaymentMethod, type BookingServiceDetails, type CustomerBooking, type CustomerService, type SavedAddress } from '../api/customer'
import { customerDemoDataEnabled } from '../constants/demo'
import { isMultiServiceOrdersEnabled } from '../constants/multiServiceOrders'
import { useNavigationStore } from '../stores/navigationStore'
import { trackEvent } from '../services/analytics'
import type { LatLngLiteral } from 'leaflet'
import { isChennaiDeliveryAddress, lookupDeliveryPoint } from '../services/geocoding'
import { BOOKING_DRAFT_KEY, REPEAT_BOOKING_KEY } from '../constants/bookingDraft'
import { BookingServiceItem, type BookingServiceDraft, type BookingServiceEntry, type BookingServiceField, type BookingServiceFieldErrors } from '../components/booking/BookingServiceItem'
import { BookingHero, BookingProgress, BookingSection, BookingSummary, type BookingSummaryItem } from '../components/booking/BookingPageSections'
import { bookingContent as c } from '../content/booking'

const LocationPickerModal = lazyWithRetry(() => import('../components/LocationPickerModal').then((module) => ({ default: module.LocationPickerModal })))

type Step = 'details' | 'review' | 'payment' | 'success'

type CouponRecord = { discount_type?: string; discount_value?: number | string; discount?: number | string }
type ServiceFieldErrors = BookingServiceFieldErrors & { deliveryDate?: string; location?: string }
type ServiceDraft = BookingServiceDraft & { deliveryDate: string; location: string; latitude?: number; longitude?: number }
const bookingFormSchema = z.object({
  selectedServices: z.array(z.string()).min(1, c.validation.selectService),
  capacity: z.string().optional(),
  phone: z.string().regex(/^\d{10}$/, c.validation.phone),
  notes: z.string().max(500, c.validation.accessNotesMax).optional(),
  paymentMethod: z.enum(['wallet', 'gateway', 'cod']).optional(),
  couponCode: z.string().optional(),
  guestName: z.string().trim().max(60, c.validation.guestNameMax).optional(),
  notificationEmail: z.string().trim().max(160).email(c.validation.email).or(z.literal('')).optional(),
})
type BookingFormValues = z.infer<typeof bookingFormSchema>
type BookingDraft = {
  idempotencyKey?: string
  selectedServices: string[]
  serviceEntries?: BookingServiceEntry[]
  serviceItemsInitialized?: boolean
  serviceDetails: Record<string, ServiceDraft>
  capacity: string
  step: Step
  detailsStage?: number
  details: { location?: string; deliveryDate?: string; notes: string }
  locationAddress?: string
  coordinates?: { latitude: number; longitude: number } | null
  locationStatus?: string | null
  paymentMethod?: BookingPaymentMethod
  couponCode: string
  couponDiscount: number
  phone?: string
  guestName: string
  notificationEmail?: string
  customerName?: string
  sharedDate?: string
  preferredTime?: string
  addressLabel?: string
  addressCity?: string
  addressPincode?: string
  locationEdited?: boolean
  region?: string
  savedAddressId?: string
  saveAddress?: boolean
  phoneChallenges?: Record<string, string>
  guestChallengeId?: string | null
  bookingId: string | null
  paymentBookingId?: string | null
  quotedTotal: number | null
}
type CompletedBooking = {
  id: string | null
  reference: string | null
  taskCount: number
  services: BookingServiceDetails[]
  location: string
  deliveryDate: string
  preferredTime: string
  customerName: string
  phone: string
  notes: string
  paymentMethod?: BookingPaymentMethod
  paymentBookingId?: string
  total: number
}

function emptyServiceDraft(): ServiceDraft {
  return { capacity: '', waterType: 'Domestic water', tankerCount: '1', serviceType: '', quantity: '1', depth: '', grade: 'M10', pump: 'No', pickupLocation: '', materialType: '', notes: '', deliveryDate: '', location: '' }
}

function serviceDraftFor(serviceId: string, minimumQuantity?: number): ServiceDraft {
  const draft = emptyServiceDraft()
  if (serviceId === 'water_tanker') return { ...draft, capacity: '3 KL', serviceType: 'Domestic water' }
  if (serviceId === 'sewage_tanker') return { ...draft, capacity: '3 KL', serviceType: 'Septic tank cleaning' }
  if (serviceId === 'drinking_water') return { ...draft, serviceType: '20 L water cans' }
  if (serviceId === 'emergency_water') return { ...draft, capacity: '3 KL', serviceType: 'Emergency water' }
  if (serviceId === 'tank_cleaning') return { ...draft, serviceType: 'Overhead tank' }
  if (serviceId === 'borewell_service') return { ...draft, serviceType: 'New drilling' }
  if (serviceId === 'empty_tanker') return { ...draft, capacity: '6 KL' }
  if (minimumQuantity !== undefined) draft.quantity = String(minimumQuantity)
  return draft
}

function serviceItemErrors(serviceId: string, values: ServiceDraft, serviceOption?: CustomerService): ServiceFieldErrors {
  const errors: ServiceFieldErrors = {}
  if (serviceId === 'water_tanker') {
    if (!values.capacity) errors.capacity = c.validation.capacity
    if (!values.waterType) errors.waterType = c.validation.waterType
    if (!values.tankerCount || Number(values.tankerCount) < 1 || Number(values.tankerCount) > 5) errors.tankerCount = c.validation.tankerCount
  } else if (['sewage_tanker', 'emergency_water'].includes(serviceId)) {
    if (!values.serviceType) errors.serviceType = c.validation.serviceType
    if (!values.capacity) errors.capacity = c.validation.capacity
    if (!values.tankerCount || Number(values.tankerCount) < 1 || Number(values.tankerCount) > 5) errors.tankerCount = c.validation.tankerCount
  } else if (['drinking_water', 'tank_cleaning'].includes(serviceId)) {
    if (!values.serviceType) errors.serviceType = c.validation.serviceType
    if (!values.quantity || Number(values.quantity) < 1) errors.quantity = c.validation.quantity
  } else if (serviceId === 'borewell_service') {
    if (!values.serviceType) errors.serviceType = c.validation.borewellService
  } else if (serviceId === 'rmc_mix') {
    if (!values.grade) errors.grade = c.validation.grade
    if (!values.quantity || Number(values.quantity) < 1) errors.quantity = c.validation.concreteQuantity
    if (!values.pump) errors.pump = c.validation.pump
  } else if (serviceId === 'empty_tanker') {
    if (!values.capacity) errors.capacity = c.validation.capacity
    if (!values.tankerCount || Number(values.tankerCount) < 1 || Number(values.tankerCount) > 5) errors.tankerCount = c.validation.tankerCount
    if (!values.pickupLocation.trim()) errors.pickupLocation = c.validation.pickupAddress
    if (!values.materialType.trim()) errors.materialType = c.validation.materialType
  } else {
    if (serviceOption?.min_quantity !== undefined || serviceOption?.max_quantity !== undefined) {
      const quantity = Number(values.quantity)
      if (!values.quantity || !Number.isFinite(quantity)
        || quantity < (serviceOption.min_quantity ?? 1)
        || quantity > (serviceOption.max_quantity ?? Number.MAX_SAFE_INTEGER)) {
        errors.quantity = c.validation.quantity
      }
    }
    if (values.notes.trim().length < 3) errors.notes = c.validation.serviceNotesMin
  }
  if (values.notes.length > 1000) errors.notes = c.validation.serviceNotesMax
  return errors
}

function loadBookingDraft(): Partial<BookingDraft> {
  try {
    const query = new URLSearchParams(window.location.search)
    const repeatedBooking = sessionStorage.getItem(REPEAT_BOOKING_KEY)
    if (repeatedBooking) {
      const booking = JSON.parse(repeatedBooking) as CustomerBooking
      if (Array.isArray(booking.services) && booking.services.length > 0) {
        const serviceEntries = booking.services.map((service, index) => ({ id: `${service.serviceId}-${index + 1}`, serviceId: service.serviceId }))
        const serviceDetails = Object.fromEntries(booking.services.map((service, index) => [
          serviceEntries[index].id,
          { ...emptyServiceDraft(), capacity: service.capacity ?? '', waterType: service.waterType ?? serviceDraftFor(service.serviceId).waterType, tankerCount: service.tankerCount ?? '1', serviceType: service.serviceType ?? serviceDraftFor(service.serviceId).serviceType, quantity: service.quantity ?? '1', depth: service.depth ?? '', grade: service.grade ?? 'M10', pump: service.pump ?? 'No', pickupLocation: service.pickupLocation ?? '', materialType: service.materialType ?? '', notes: service.details ?? '', deliveryDate: service.deliveryDate ?? booking.scheduledAt?.slice(0, 10) ?? '', location: service.location ?? booking.location ?? '', latitude: service.latitude ?? booking.latitude, longitude: service.longitude ?? booking.longitude},
        ]))
        return {
          selectedServices: serviceEntries.map((entry) => entry.serviceId),
          serviceEntries,
          serviceDetails,
          capacity: booking.services[0]?.capacity ?? '',
          step: 'details',
          details: { location: '', notes: booking.notes ?? '' },
          locationAddress: booking.location ?? booking.services[0]?.location ?? '',
          phone: booking.phone?.replace(/\D/g, '').slice(-10) ?? '',
          paymentMethod: booking.paymentMethod ?? 'wallet',
          couponCode: '',
          couponDiscount: 0,
          guestName: '',
          sharedDate: booking.services[0]?.deliveryDate ?? currentDateInputValue(),
          preferredTime: booking.services[0]?.preferredTime ?? '07:00',
          phoneChallenges: {},
          bookingId: null,
          quotedTotal: null,
        }
      }
    }
    const stored = sessionStorage.getItem(BOOKING_DRAFT_KEY)
    if (!stored) {
      const aliases: Record<string, string> = { water: 'water_tanker', sewage: 'sewage_tanker', drinking: 'drinking_water', cleaning: 'tank_cleaning', borewell: 'borewell_service', rmc: 'rmc_mix', empty: 'empty_tanker', emergency: 'emergency_water' }
      const requestedService = query.get('service') ?? ''
      const serviceId = aliases[requestedService] ?? requestedService
      return {
        selectedServices: serviceId ? [serviceId] : [],
        serviceEntries: serviceId ? [{ id: 'query-entry-1', serviceId }] : [],
        serviceDetails: serviceId ? { 'query-entry-1': serviceDraftFor(serviceId) } : {},
        couponCode: query.get('coupon') ?? '',
        sharedDate: query.get('date') ?? currentDateInputValue(),
        preferredTime: '07:00',
        savedAddressId: query.get('address') ?? '',
      }
    }
    const parsed = JSON.parse(stored) as Partial<BookingDraft>
    if (parsed.step === 'success') return {}
    const savedServiceDetails = parsed.serviceDetails ?? {}
    const serviceEntries = parsed.serviceEntries ?? (parsed.selectedServices ?? []).map((serviceId, index) => ({ id: `${serviceId}-${index + 1}`, serviceId }))
    return {
      ...parsed,
      serviceEntries,
      serviceDetails: Object.fromEntries(serviceEntries.map((entry) => {
        const service = savedServiceDetails[entry.id] ?? savedServiceDetails[entry.serviceId]
        return [entry.id, {
          ...emptyServiceDraft(),
          capacity: service?.capacity ?? '',
          waterType: service?.waterType ?? 'Domestic water',
          tankerCount: service?.tankerCount ?? '1',
          serviceType: service?.serviceType ?? '',
          quantity: service?.quantity ?? '1',
          depth: service?.depth ?? '',
          grade: service?.grade ?? 'M10',
          pump: service?.pump ?? 'No',
          pickupLocation: service?.pickupLocation ?? '',
          materialType: service?.materialType ?? '',
          notes: service?.notes ?? '',
          deliveryDate: service?.deliveryDate ?? parsed.details?.deliveryDate ?? '',
          location: service?.location ?? parsed.details?.location ?? parsed.locationAddress ?? '',
          latitude: service?.latitude ?? parsed.coordinates?.latitude,
          longitude: service?.longitude ?? parsed.coordinates?.longitude,
        }]
      })),
      sharedDate: parsed.sharedDate ?? parsed.details?.deliveryDate ?? currentDateInputValue(),
      preferredTime: parsed.preferredTime ?? '07:00',
      phoneChallenges: parsed.phoneChallenges ?? (parsed.guestChallengeId && parsed.phone
        ? { [parsed.phone.replace(/\D/g, '').slice(-10)]: parsed.guestChallengeId }
        : {}),
    }
  } catch {
    return {}
  }
}

function calculateDiscount(coupon: CouponRecord, subtotal: number) {
  const value = Number(coupon.discount_value ?? coupon.discount ?? 0)
  if (!Number.isFinite(value) || value <= 0) return 0
  const isPercentage = ['percentage', 'percent', '%'].includes(String(coupon.discount_type ?? '').toLowerCase())
  return Math.min(isPercentage ? Math.round(subtotal * value / 100) : Math.round(value), subtotal)
}

function estimatedServiceUnits(item: BookingServiceDetails) {
  const tankerServices = ['water_tanker', 'sewage_tanker', 'emergency_water', 'empty_tanker']
  const quantityServices = ['drinking_water', 'tank_cleaning', 'rmc_mix']
  return Number(tankerServices.includes(item.serviceId) ? item.tankerCount : quantityServices.includes(item.serviceId) ? item.quantity : 1) || 1
}

function estimatedServiceAmount(item: BookingServiceDetails, service: { price: number; optionSurchargesPaise?: Record<string, Record<string, number>> } | undefined, testAmountRupees: number | null = null) {
  if (testAmountRupees !== null) return testAmountRupees
  const basePrice = service?.price ?? 0
  const capacityMatch = item.capacity?.match(/^\s*([\d,.]+)\s*(kl|k l|litres?|l)?\s*$/i)
  const capacityValue = capacityMatch ? Number(capacityMatch[1].replace(/,/g, '')) : 0
  const capacityUnit = capacityMatch?.[2]?.toLowerCase().replace(/\s/g, '')
  const capacityLitres = capacityValue * (capacityUnit === 'kl' ? 1000 : 1)
  const baselineLitres = item.serviceId === 'empty_tanker' ? 6000 : 3000
  const capacityFactor = ['water_tanker', 'sewage_tanker', 'emergency_water', 'empty_tanker'].includes(item.serviceId) && capacityLitres > 0
    ? capacityLitres / baselineLitres
    : 1
  const depth = Number(item.depth)
  const depthFactor = item.serviceId === 'borewell_service' && Number.isFinite(depth) && depth > 0 ? depth / 100 : 1
  const units = estimatedServiceUnits(item)
  const optionSurchargesPaise = service?.optionSurchargesPaise ?? {}
  const surchargePaise = (['capacity', 'waterType', 'serviceType', 'grade', 'pump', 'materialType'] as const).reduce((sum, field) => {
    const selected = item[field]
    const surcharge = selected ? Number(optionSurchargesPaise[field]?.[selected] ?? 0) : 0
    return sum + (Number.isFinite(surcharge) && surcharge > 0 ? surcharge / 100 : 0)
  }, 0)
  return Math.round((basePrice * capacityFactor * depthFactor + surchargePaise) * units)
}

function formatBookingSummaryDate(value: string) {
  const date = new Date(`${value}T00:00:00`)
  if (Number.isNaN(date.getTime())) return value
  const dateLabel = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' }).format(date)
  const today = new Date()
  const isToday = date.getFullYear() === today.getFullYear()
    && date.getMonth() === today.getMonth()
    && date.getDate() === today.getDate()
  return `${isToday ? 'Today, ' : ''}${dateLabel}`
}

function formatOfferDiscount(offer: CouponRecord) {
  const value = Number(offer.discount_value ?? offer.discount ?? 0)
  if (!Number.isFinite(value) || value <= 0) return c.offers.specialOffer
  return ['percentage', 'percent', '%'].includes(String(offer.discount_type ?? '').toLowerCase())
    ? c.offers.percentOff(value)
    : c.offers.flatOff(value.toLocaleString('en-IN'))
}

function completedServiceFields(service: BookingServiceDetails): [string, string][] {
  const fields: [string, string | undefined][] = [
    [c.success.serviceFields.serviceType, service.serviceType],
    [c.success.serviceFields.waterType, service.waterType],
    [c.success.serviceFields.capacity, service.capacity],
    [c.success.serviceFields.tankerCount, service.tankerCount],
    [c.success.serviceFields.quantity, service.quantity],
    [c.success.serviceFields.depth, service.depth],
    [c.success.serviceFields.grade, service.grade],
    [c.success.serviceFields.pump, service.pump],
    [c.success.serviceFields.pickupLocation, service.pickupLocation],
    [c.success.serviceFields.materialType, service.materialType],
    [c.success.serviceFields.details, service.details],
  ]
  return fields.filter((field): field is [string, string] => Boolean(field[1]?.trim()))
}

function currentDateInputValue() {
  const date = new Date()
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset())
  return date.toISOString().slice(0, 10)
}

function uniqueAddressParts(parts: string[]) {
  const seen = new Set<string>()
  const [address, region, city, ...remaining] = parts
  const partsWithoutRepeatedCity = [address, region, ...(region?.toLowerCase().includes('chennai') ? [] : [city]), ...remaining].filter(Boolean)
  return partsWithoutRepeatedCity.flatMap((part) => part.split(',').map((token) => token.trim()).filter((token) => {
    const key = token.toLowerCase()
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })).join(', ')
}

function createServiceEntryId() {
  return `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function isValidDeliveryDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < currentDateInputValue()) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

const DRAFT_PERSIST_DELAY_MS = 300
const phoneVerifyDialogEnabled = import.meta.env.VITE_PHONE_VERIFY_DIALOG_ENABLED === 'true'
const stepperForms = import.meta.env.VITE_STEPPER_FORMS === 'true'

export default function BookingScreen() {
  const [draft] = useState(loadBookingDraft)
  const { navigate } = useAppNavigation()
  const sessionDeliveryLocation = useNavigationStore((state) => state.sessionDeliveryLocation)
  const setSessionDeliveryLocation = useNavigationStore((state) => state.setSessionDeliveryLocation)
  const setBookingCompleted = useNavigationStore((state) => state.setBookingCompleted)
  const draftLocationEdited = draft.locationEdited
    ?? Boolean(draft.locationAddress?.trim() || draft.details?.location?.trim() || draft.coordinates)
  const locationEditedByCustomer = useRef(draftLocationEdited)
  const createBooking = useCreateCustomerBooking()
  const createMultiServiceOrder = useCreateMultiServiceOrder()
  const featureFlags = useFeatureFlags()
  const multiServiceUiEnabled = isMultiServiceOrdersEnabled(featureFlags.data?.multi_service_orders_enabled)
  const groupedServiceTasksEnabled = multiServiceUiEnabled || featureFlags.data?.multi_service_tasks_enabled === true
  const walletEnabled = featureFlags.data?.wallet_enabled === true
  const onlinePaymentEnabled = featureFlags.data?.online_payment_enabled === true
  const codEnabled = featureFlags.data?.cod_enabled === true
  const servicesQuery = useCustomerServices()
  const razorpay = useRazorpayPayment()
  const [paymentFailure, setPaymentFailure] = useState<CheckoutError | null>(null)
  const couponValidation = useCouponValidation()
  const user = useAuthStore((state) => state.user)
  const setAuthUser = useAuthStore((state) => state.setUser)
  const isRegisteredCustomer = Boolean(user && !user.username.startsWith('guest_'))
  const pricingQuery = useCustomerPricing(isRegisteredCustomer)
  const gstPercentage = pricingQuery.data?.gstPercentage
  const gstRate = pricingQuery.data?.gstRate
  const gstWaived = pricingQuery.data?.gstWaived === true
  const serviceFeePaise = pricingQuery.data?.serviceFeePaise
  const serviceFee = serviceFeePaise === undefined ? undefined : serviceFeePaise / 100
  // Set only when the backend runs in test pricing mode (TEST_PRICING_ENABLED), so every line shows the test amount.
  const testAmountRupees = pricingQuery.data?.testPricingPerServicePaise == null ? null : pricingQuery.data.testPricingPerServicePaise / 100
  const phoneVerificationQuery = useCustomerPhoneVerification(isRegisteredCustomer)
  const addressesQuery = useCustomerAddresses(isRegisteredCustomer)
  const createAddress = useCreateCustomerAddress()
  const signIn = useAuthStore((state) => state.signIn)
  const offersQuery = useCustomerOffers()
  const serviceCatalog = useMemo(() => servicesQuery.data ?? [], [servicesQuery.data])
  const options = useMemo(() => serviceCatalog.map((service) => ({
    code: service.code,
    label: service.name,
    price: service.base_price_paise / 100,
    minQuantity: multiServiceUiEnabled ? service.min_quantity ?? service.service_type?.min_quantity : undefined,
    maxQuantity: multiServiceUiEnabled ? service.max_quantity ?? service.service_type?.max_quantity : undefined,
    unit: multiServiceUiEnabled ? service.unit ?? service.service_type?.unit : undefined,
    optionSurchargesPaise: service.config?.optionSurchargesPaise,
  })), [multiServiceUiEnabled, serviceCatalog])
  const { control, register, handleSubmit, setValue, getValues, watch, reset, trigger, formState: { errors } } = useForm<BookingFormValues>({
    resolver: zodResolver(bookingFormSchema),
    mode: 'onChange',
    defaultValues: {
      selectedServices: draft.selectedServices ?? [],
      capacity: draft.capacity ?? '',
      phone: draft.phone ?? '',
      notes: draft.details?.notes ?? '',
      paymentMethod: draft.paymentMethod,
      couponCode: draft.couponCode ?? '',
      guestName: draft.guestName ?? user?.name ?? '',
      notificationEmail: draft.notificationEmail ?? '',
    },
  })
  const phone = useWatch({ control, name: 'phone' }) ?? ''
  const notificationEmail = useWatch({ control, name: 'notificationEmail' }) ?? ''
  const paymentMethod = useWatch({ control, name: 'paymentMethod' })
  const capacity = getValues('capacity') ?? '5000'
  const details = { notes: getValues('notes') ?? '' }
  useEffect(() => {
    const flagsResolved = featureFlags.isSuccess || featureFlags.isError
    const selectedMethodEnabled =
      (paymentMethod === 'wallet' && walletEnabled)
      || (paymentMethod === 'gateway' && onlinePaymentEnabled)
      || (paymentMethod === 'cod' && codEnabled)
    const fallbackMethod = onlinePaymentEnabled
      ? 'gateway'
      : walletEnabled
        ? 'wallet'
        : codEnabled
          ? 'cod'
          : undefined
    if (flagsResolved && !selectedMethodEnabled && paymentMethod !== fallbackMethod) {
      setValue('paymentMethod', fallbackMethod)
    }
  }, [codEnabled, featureFlags.isError, featureFlags.isSuccess, onlinePaymentEnabled, paymentMethod, setValue, walletEnabled])
  const couponCode = getValues('couponCode') ?? ''
  const guestName = getValues('guestName') ?? ''
  const [serviceEntries, setServiceEntries] = useState<BookingServiceEntry[]>(draft.serviceEntries ?? (draft.selectedServices ?? []).map((serviceId, index) => ({ id: `item-${index + 1}`, serviceId })))
  const pendingServiceFocusId = useRef<string | null>(null)
  const [hasInitializedServiceEntries, setHasInitializedServiceEntries] = useState(draft.serviceItemsInitialized ?? Boolean(draft.serviceEntries?.length || draft.selectedServices?.length))
  const [confirmRemoveAll, setConfirmRemoveAll] = useState(false)
  const [serviceToAdd, setServiceToAdd] = useState(draft.selectedServices?.[0] ?? '')
  const [step, setStep] = useState<Step>(draft.step ?? 'details')
  const [detailsStage, setDetailsStage] = useState(() => Math.max(0, Math.min(2, draft.detailsStage ?? 0)))
  const [serviceDetails, setServiceDetails] = useState(draft.serviceDetails ?? {})
  const [sharedDate, setSharedDate] = useState(draft.sharedDate ?? currentDateInputValue())
  const [preferredTime, setPreferredTime] = useState(draft.preferredTime ?? '07:00')
  const [sharedLocation, setSharedLocation] = useState(
    draftLocationEdited
      ? draft.locationAddress ?? draft.details?.location ?? ''
      : sessionDeliveryLocation?.address ?? draft.locationAddress ?? draft.details?.location ?? '',
  )
  const [region, setRegion] = useState(draft.region ?? 'South Chennai')
  const [addressLabel, setAddressLabel] = useState(draft.addressLabel ?? '')
  const [addressCity, setAddressCity] = useState(draft.addressCity ?? 'Chennai')
  const [addressPincode, setAddressPincode] = useState(draft.addressPincode ?? '')
  const [saveAddressForFuture, setSaveAddressForFuture] = useState(draft.saveAddress ?? false)
  const [savedAddressId, setSavedAddressId] = useState(draft.savedAddressId ?? new URLSearchParams(window.location.search).get('address') ?? '')
  const hasSavedAddresses = isRegisteredCustomer && Boolean(addressesQuery.data?.length)
  const selectedSavedAddressExists = isRegisteredCustomer && Boolean(
    savedAddressId && addressesQuery.data?.some((address) => address.id === savedAddressId),
  )
  const [sharedCoordinates, setSharedCoordinates] = useState<LatLngLiteral | null>(
    draft.coordinates
      ? { lat: draft.coordinates.latitude, lng: draft.coordinates.longitude }
      : !draftLocationEdited && sessionDeliveryLocation
        && sessionDeliveryLocation.latitude !== null && sessionDeliveryLocation.longitude !== null
        ? { lat: sessionDeliveryLocation.latitude, lng: sessionDeliveryLocation.longitude }
        : null,
  )
  const [reviewConsent, setReviewConsent] = useState(false)
  const [serviceFieldErrors, setServiceFieldErrors] = useState<Record<string, ServiceFieldErrors>>({})
  const [locationModalOpen, setLocationModalOpen] = useState(false)
  const [locationStatus, setLocationStatus] = useState<Record<string, string>>({})
  const [locationToasts, setLocationToasts] = useState<Record<string, string>>({})
  const [locationEligibility, setLocationEligibility] = useState<Record<string, boolean>>({})
  const [couponDiscount, setCouponDiscount] = useState(draft.couponDiscount ?? 0)
  const [couponMessage, setCouponMessage] = useState<string | null>(null)
  const [phoneChallenges, setPhoneChallenges] = useState<Record<string, string>>(draft.phoneChallenges ?? {})
  const [phoneVerifyDialogOpen, setPhoneVerifyDialogOpen] = useState(false)
  const [otpChallenges, setOtpChallenges] = useState<Record<string, string>>({})
  const [otpMessages, setOtpMessages] = useState<Record<string, string>>({})
  const [otpPendingPhone, setOtpPendingPhone] = useState<string | null>(null)
  const [bookingCodeDialog, setBookingCodeDialog] = useState<{ phone: string; channel: 'whatsapp' | 'sms' } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draftSaveMessage, setDraftSaveMessage] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const bookingSubmitInProgress = useRef(false)
  const [bookingId, setBookingId] = useState<string | null>(draft.bookingId ?? null)
  const [paymentBookingId, setPaymentBookingId] = useState<string | null>(draft.paymentBookingId ?? draft.bookingId ?? null)
  const [bookingReference, setBookingReference] = useState<string | null>(null)
  const [quotedTotal, setQuotedTotal] = useState<number | null>(draft.quotedTotal ?? null)
  const [successBooking, setSuccessBooking] = useState<CompletedBooking | null>(null)
  const currentBookingStep = step === 'details' ? detailsStage : step === 'review' ? 3 : 4
  const activeProgressStep: 1 | 2 | 3 | 4 = step === 'details'
    ? stepperForms ? detailsStage === 0 ? 1 : 2 : serviceEntries.some((entry) => options.some((option) => option.code === entry.serviceId)) ? 2 : 1
    : step === 'review' ? 3 : 4
  const currentBookingStepRef = useRef({ step, detailsStage })
  currentBookingStepRef.current = { step, detailsStage }
  const bookingHistoryInitialized = useRef(false)
  const [idempotencyKey] = useState(() => draft.idempotencyKey ?? crypto.randomUUID())
  const selectedServices = useMemo(() => serviceEntries.map((entry) => entry.serviceId), [serviceEntries])
  const activeServiceEntries = useMemo(() => serviceEntries.filter((entry) => options.some((option) => option.code === entry.serviceId)), [serviceEntries, options])
  const availableServiceOptions = useMemo(() => options.sort((a, b) => {
      if (a.code === 'water_tanker') return -1
      if (b.code === 'water_tanker') return 1
      return 0
    })
    .filter((option) => !activeServiceEntries.some((entry) => entry.serviceId === option.code)), [activeServiceEntries, options])
  const addServiceLabel = activeServiceEntries.length ? c.selectServices.addAnotherService : c.selectServices.addService
  const selectedServiceToAdd = availableServiceOptions.some((option) => option.code === serviceToAdd)
    ? serviceToAdd
    : availableServiceOptions[0]?.code ?? ''
  const activeServices = activeServiceEntries.map((entry) => entry.serviceId)
  const servicesForQuote = activeServices.length ? activeServices : [options[0]?.code].filter((code): code is string => Boolean(code))
  const sharedDeliveryAddress = uniqueAddressParts([sharedLocation, region, addressCity, addressPincode])
  const serviceItems: BookingServiceDetails[] = activeServiceEntries.map((entry) => ({
    serviceId: entry.serviceId,
    capacity: serviceDetails[entry.id]?.capacity ?? '',
    waterType: serviceDetails[entry.id]?.waterType,
    tankerCount: serviceDetails[entry.id]?.tankerCount,
    serviceType: serviceDetails[entry.id]?.serviceType,
    quantity: serviceDetails[entry.id]?.quantity,
    depth: serviceDetails[entry.id]?.depth,
    grade: serviceDetails[entry.id]?.grade,
    pump: serviceDetails[entry.id]?.pump,
    pickupLocation: serviceDetails[entry.id]?.pickupLocation,
    materialType: serviceDetails[entry.id]?.materialType,
    details: serviceDetails[entry.id]?.notes?.trim() ?? '',
    deliveryDate: sharedDate,
    preferredTime,
    location: sharedDeliveryAddress,
    latitude: sharedCoordinates?.lat,
    longitude: sharedCoordinates?.lng,
  }))

  useEffect(() => {
    setBookingCompleted(false)
  }, [setBookingCompleted])

  useEffect(() => {
    if (locationEditedByCustomer.current || !sessionDeliveryLocation) return
    if (sessionDeliveryLocation.latitude !== null && sessionDeliveryLocation.longitude !== null) {
      setSharedCoordinates({ lat: sessionDeliveryLocation.latitude, lng: sessionDeliveryLocation.longitude })
    }
    if (sessionDeliveryLocation.address) setSharedLocation(sessionDeliveryLocation.address)
  }, [sessionDeliveryLocation])

  useEffect(() => {
    if (step === 'success') window.scrollTo({ top: 0, behavior: 'instant' })
  }, [step])

  useEffect(() => {
    if (!stepperForms || bookingHistoryInitialized.current) return
    bookingHistoryInitialized.current = true
    const current = currentBookingStepRef.current
    const initialStep = current.step === 'details' ? current.detailsStage : current.step === 'review' ? 3 : 4
    const baseState = { ...window.history.state, urbanTankerBookingStep: 0 }
    window.history.replaceState(baseState, '', window.location.href)
    for (let index = 1; index <= initialStep; index++) {
      window.history.pushState({ ...baseState, urbanTankerBookingStep: index }, '', window.location.href)
    }
    const handlePopState = (event: PopStateEvent) => {
      const historyState = event.state as { urbanTankerBookingStep?: number } | null
      const previousStep = historyState?.urbanTankerBookingStep
      if (currentBookingStepRef.current.step === 'success'
        || typeof previousStep !== 'number'
        || !Number.isInteger(previousStep)) return
      if (previousStep < 0 || previousStep > 4) return
      event.stopImmediatePropagation()
      if (previousStep < 3) {
        setStep('details')
        setDetailsStage(previousStep)
        setError(null)
      } else {
        setStep(previousStep === 3 ? 'review' : 'payment')
      }
    }
    window.addEventListener('popstate', handlePopState, true)
    return () => window.removeEventListener('popstate', handlePopState, true)
  }, [])

  function pushBookingWizardHistory(nextStep: number) {
    if (!stepperForms) return
    window.history.pushState({ ...window.history.state, urbanTankerBookingStep: nextStep }, '', window.location.href)
  }

  function goToCompletedBookingStep(targetStep: number) {
    if (targetStep >= currentBookingStep) return
    window.history.go(targetStep - currentBookingStep)
  }

  const subtotal = serviceItems.reduce((sum, item) => {
    const serviceOption = options.find((option) => option.code === item.serviceId)
    return sum + estimatedServiceAmount(item, serviceOption, testAmountRupees)
  }, 0)
  const priceBreakdownPending = gstRate === undefined || serviceFee === undefined
  const gst = gstRate === undefined || serviceFee === undefined
    ? undefined
    : Math.round(Math.max(0, subtotal + serviceFee - couponDiscount) * gstRate)
  const total = Math.max(0, subtotal + (serviceFee ?? 0) + (gst ?? 0) - couponDiscount)
  const canReviewRequest = !priceBreakdownPending
    && activeServiceEntries.length > 0
    && activeServiceEntries.length === serviceEntries.length
    && isValidDeliveryDate(sharedDate)
    && sharedLocation.trim().length >= 3
    && sharedDeliveryAddress.length <= 240
    && activeServiceEntries.every((entry) => {
      const values = serviceDetails[entry.id]
      const isChennai = locationEligibility[entry.id] === true || isChennaiDeliveryAddress(sharedLocation)
      const service = serviceCatalog.find((candidate) => candidate.code === entry.serviceId)
      const dynamicService = multiServiceUiEnabled && service
        ? { ...service, min_quantity: service.min_quantity ?? service.service_type?.min_quantity, max_quantity: service.max_quantity ?? service.service_type?.max_quantity }
        : undefined
      return Boolean(values && !Object.keys(serviceItemErrors(entry.serviceId, values, dynamicService)).length && values.capacity.trim().length <= 100 && isChennai)
    })
    && /^\d{10}$/.test(phone.replace(/\D/g, '').slice(-10))
    && isPhoneVerified(phone)

  useEffect(() => {
    if (step === 'success') {
      sessionStorage.removeItem(BOOKING_DRAFT_KEY)
      return
    }
    const timer = window.setTimeout(() => {
      const bookingDraft: BookingDraft = { idempotencyKey, selectedServices, serviceEntries, serviceItemsInitialized: hasInitializedServiceEntries, serviceDetails, capacity, step, detailsStage, details: { notes: getValues('notes') ?? '' }, locationAddress: sharedLocation, locationEdited: locationEditedByCustomer.current, coordinates: sharedCoordinates ? { latitude: sharedCoordinates.lat, longitude: sharedCoordinates.lng } : null, region, addressLabel, addressCity, addressPincode, saveAddress: saveAddressForFuture, savedAddressId, sharedDate, preferredTime, phone, paymentMethod, couponCode, couponDiscount, guestName, notificationEmail, phoneChallenges, bookingId, paymentBookingId, quotedTotal }
      sessionStorage.setItem(BOOKING_DRAFT_KEY, JSON.stringify(bookingDraft))
    }, DRAFT_PERSIST_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [idempotencyKey, selectedServices, serviceEntries, hasInitializedServiceEntries, serviceDetails, capacity, step, detailsStage, getValues, sharedLocation, sharedCoordinates, sharedDate, region, addressLabel, addressCity, addressPincode, saveAddressForFuture, savedAddressId, preferredTime, phone, paymentMethod, couponCode, couponDiscount, guestName, notificationEmail, phoneChallenges, bookingId, paymentBookingId, quotedTotal])
  useEffect(() => () => {
    sessionStorage.removeItem(BOOKING_DRAFT_KEY)
  }, [])
  useEffect(() => {
    let timer: number | undefined
    const subscription = watch((values) => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        try {
          const stored = sessionStorage.getItem(BOOKING_DRAFT_KEY)
          if (!stored) return
          const saved = JSON.parse(stored) as Partial<BookingDraft>
          sessionStorage.setItem(BOOKING_DRAFT_KEY, JSON.stringify({ ...saved, idempotencyKey, phone: values.phone, capacity: values.capacity, paymentMethod: values.paymentMethod, couponCode: values.couponCode, guestName: values.guestName, notificationEmail: values.notificationEmail, details: { ...saved.details, notes: values.notes } }))
        } catch { /* Draft persistence must not interrupt typing. */ }
      }, DRAFT_PERSIST_DELAY_MS)
    })
    return () => { window.clearTimeout(timer); subscription.unsubscribe() }
  }, [watch, idempotencyKey])
  useEffect(() => {
    sessionStorage.removeItem(REPEAT_BOOKING_KEY)
  }, [])
  useEffect(() => {
    setValue('selectedServices', serviceEntries.map((entry) => entry.serviceId), { shouldValidate: true })
  }, [serviceEntries, setValue])
  useEffect(() => {
    const entryId = pendingServiceFocusId.current
    if (!entryId) return
    pendingServiceFocusId.current = null
    const item = Array.from(document.querySelectorAll<HTMLElement>('.booking-line[data-entry-id]')).find((element) => element.dataset.entryId === entryId)
    if (!item) return
    item.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' })
    item.querySelector<HTMLSelectElement>('select')?.focus({ preventScroll: true })
  }, [serviceEntries])
  useEffect(() => {
    if (hasInitializedServiceEntries || !options.length) return
    setHasInitializedServiceEntries(true)
    const aliases: Record<string, string> = { water: 'water_tanker', sewage: 'sewage_tanker', drinking: 'drinking_water', cleaning: 'tank_cleaning', borewell: 'borewell_service', rmc: 'rmc_mix', empty: 'empty_tanker', emergency: 'emergency_water' }
    const requestedService = new URLSearchParams(window.location.search).get('service') ?? ''
    const requestedCode = aliases[requestedService] ?? requestedService
    const serviceId = options.some((option) => option.code === requestedCode) ? requestedCode : options[0].code
    const entry = { id: createServiceEntryId(), serviceId }
    setServiceToAdd(serviceId)
    setServiceEntries([entry])
    setServiceDetails((current) => ({ ...current, [entry.id]: serviceDraftFor(serviceId, options.find((option) => option.code === serviceId)?.minQuantity) }))
    const coupon = new URLSearchParams(window.location.search).get('coupon')
    if (coupon && !getValues('couponCode')) setValue('couponCode', coupon)
  }, [hasInitializedServiceEntries, options, getValues, setValue])
  useEffect(() => {
    if (!phone && phoneVerificationQuery.data?.verified && phoneVerificationQuery.data.phone) {
      setValue('phone', phoneVerificationQuery.data.phone, { shouldValidate: true })
    }
  }, [phone, phoneVerificationQuery.data, setValue])

  function addServiceEntry(serviceId = selectedServiceToAdd) {
    if (!serviceId || !availableServiceOptions.some((option) => option.code === serviceId)) return
    const entry = { id: createServiceEntryId(), serviceId }
    pendingServiceFocusId.current = entry.id
    setServiceEntries((current) => [...current, entry])
    setServiceDetails((current) => ({ ...current, [entry.id]: serviceDraftFor(serviceId, options.find((option) => option.code === serviceId)?.minQuantity) }))
    setServiceToAdd(serviceId)
    setError(null)
  }
  const changeServiceEntry = useCallback((entryId: string, serviceId: string) => {
    if (!options.some((option) => option.code === serviceId)) return
    setServiceEntries((current) => current.map((entry) => entry.id === entryId ? { ...entry, serviceId } : entry))
    setServiceDetails((current) => ({ ...current, [entryId]: serviceDraftFor(serviceId, options.find((option) => option.code === serviceId)?.minQuantity) }))
    setServiceFieldErrors((current) => { const next = { ...current }; delete next[entryId]; return next })
    setError(null)
  }, [options])
  const removeServiceEntry = useCallback((entryId: string) => {
    if (serviceEntries.length <= 1) { setError(c.errors.keepOneService); return }
    setServiceEntries((current) => current.filter((entry) => entry.id !== entryId))
    setServiceDetails((current) => { const next = { ...current }; delete next[entryId]; return next })
    setServiceFieldErrors((current) => { const next = { ...current }; delete next[entryId]; return next })
    setLocationEligibility((current) => { const next = { ...current }; delete next[entryId]; return next })
    setLocationStatus((current) => { const next = { ...current }; delete next[entryId]; return next })
    setLocationToasts((current) => { const next = { ...current }; delete next[entryId]; return next })
    setError(null)
  }, [serviceEntries.length])
  function removeAllServiceEntries() {
    setServiceEntries([])
    setServiceDetails({})
    setServiceFieldErrors({})
    setLocationEligibility({})
    setLocationStatus({})
    setLocationToasts({})
    setValue('selectedServices', [], { shouldValidate: true })
    setHasInitializedServiceEntries(true)
    setConfirmRemoveAll(false)
    setError(null)
  }
  const updateServiceDetails = useCallback((service: string, field: BookingServiceField | 'deliveryDate' | 'location', value: string) => {
    setServiceDetails((current) => ({ ...current, [service]: { ...emptyServiceDraft(), ...current[service], latitude: field === 'location' ? undefined : current[service]?.latitude, longitude: field === 'location' ? undefined : current[service]?.longitude, [field]: value } }))
    if (field === 'location') {
      setLocationEligibility((current) => { const next = { ...current }; delete next[service]; return next })
      setLocationToasts((current) => { const next = { ...current }; delete next[service]; return next })
      setLocationStatus((current) => { const next = { ...current }; delete next[service]; return next })
    }
    setServiceFieldErrors((current) => { const errors = current[service]; if (!errors?.[field]) return current; const next = { ...current, [service]: { ...errors } }; delete next[service][field]; if (!Object.keys(next[service]).length) delete next[service]; return next })
  }, [])
  function updateSharedLocation(value: string) {
    locationEditedByCustomer.current = true
    setSharedLocation(value)
    setSharedCoordinates(null)
    setSessionDeliveryLocation({ latitude: null, longitude: null, address: value })
    setLocationEligibility((current) => ({ ...current, ...Object.fromEntries(serviceEntries.map((entry) => [entry.id, false])) }))
    setLocationToasts((current) => ({ ...current, shared: '' }))
  }
  function selectSavedAddress(addressId: string) {
    locationEditedByCustomer.current = true
    setSavedAddressId(addressId)
    if (!addressId) { updateSharedLocation(''); setSaveAddressForFuture(false); return }
    const address: SavedAddress | undefined = addressesQuery.data?.find((item) => item.id === addressId)
    if (!address) return
    setSharedLocation(address.address)
    setAddressLabel(address.label)
    setAddressCity(address.city)
    setAddressPincode(address.pincode)
    setSharedCoordinates(address.latitude !== undefined && address.longitude !== undefined ? { lat: address.latitude, lng: address.longitude } : null)
    const completeAddress = [address.address, address.city, address.pincode].filter(Boolean).join(', ')
    setSessionDeliveryLocation({
      latitude: address.latitude ?? null,
      longitude: address.longitude ?? null,
      address: completeAddress,
    })
    setLocationEligibility((current) => ({ ...current, ...Object.fromEntries(serviceEntries.map((entry) => [entry.id, isChennaiDeliveryAddress(completeAddress)])) }))
    setServiceDetails((current) => ({ ...current, ...Object.fromEntries(serviceEntries.map((entry) => [entry.id, { ...emptyServiceDraft(), ...current[entry.id], location: completeAddress, latitude: address.latitude, longitude: address.longitude }])) }))
    setSaveAddressForFuture(false)
  }
  const applySavedAddressFromQuery = useEffectEvent((addressId: string) => selectSavedAddress(addressId))
  useEffect(() => {
    if (savedAddressId && addressesQuery.data && !sharedLocation) applySavedAddressFromQuery(savedAddressId)
  }, [addressesQuery.data, savedAddressId, sharedLocation])
  function validateDeliveryAddress(service: string, address: string) {
    if (address.trim().length < 3) return false
    setLocationToasts((current) => { const next = { ...current }; delete next[service]; return next })
    if (!isChennaiDeliveryAddress(address.trim())) {
      const message = c.location.outsideChennai
      setLocationEligibility((current) => ({ ...current, [service]: false }))
      setLocationStatus((current) => { const next = { ...current }; delete next[service]; return next })
      setLocationToasts((current) => ({ ...current, [service]: message }))
      setServiceFieldErrors((current) => ({ ...current, [service]: { ...current[service], location: c.location.chooseInsideChennai } }))
      return false
    }
    setLocationEligibility((current) => ({ ...current, [service]: true }))
    setLocationStatus((current) => { const next = { ...current }; delete next[service]; return next })
    setServiceFieldErrors((current) => { const next = { ...current }; if (next[service]) { delete next[service].location; if (!Object.keys(next[service]).length) delete next[service] }; return next })
    return true
  }
  function updateMapLocation(_service: string, point: LatLngLiteral, address?: string) {
    const selectedAddress = address
      ? address.includes('Chennai') ? address : `${address}, Chennai`
      : sharedLocation
    locationEditedByCustomer.current = true
    if (address) setSharedLocation(selectedAddress)
    setSharedCoordinates(point)
    setSessionDeliveryLocation({ latitude: point.lat, longitude: point.lng, address: selectedAddress })
    setServiceDetails((current) => ({ ...current, ...Object.fromEntries(serviceEntries.map((entry) => [entry.id, { ...emptyServiceDraft(), ...current[entry.id], latitude: point.lat, longitude: point.lng }])) }))
    setLocationEligibility((current) => ({ ...current, ...Object.fromEntries(serviceEntries.map((entry) => [entry.id, true])) }))
    setLocationToasts((current) => ({ ...current, shared: '' }))
    setLocationStatus((current) => ({ ...current, shared: c.location.areaSelected }))
  }
  async function updateDetectedLocation(service: string, point: LatLngLiteral) {
    setLocationStatus((current) => ({ ...current, [service]: c.location.findingNearbyArea }))
    try {
      const result = await lookupDeliveryPoint(
        point,
        featureFlags.data?.address_geocoding_enabled === true,
      )
      if (!result.isInChennai) {
        setLocationStatus((current) => { const next = { ...current }; delete next[service]; return next })
        setLocationEligibility((current) => ({ ...current, [service]: false }))
        setLocationToasts((current) => ({ ...current, [service]: c.location.outsideChennai }))
        return
      }
      updateMapLocation(service, point, result.address)
      setLocationStatus((current) => ({ ...current, [service]: c.location.currentLocationDetected }))
      setLocationToasts((current) => { const next = { ...current }; delete next[service]; return next })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      setLocationStatus((current) => { const next = { ...current }; delete next[service]; return next })
      setLocationToasts((current) => ({ ...current, [service]: c.location.unavailable }))
      console.warn(JSON.stringify({ event: 'location.reverse_geocode_failed', error: error instanceof Error ? error.message : 'Unknown error' }))
    }
  }
  function detectLocation(service: string) {
    if (!navigator.geolocation) { setLocationStatus((current) => ({ ...current, [service]: c.location.unsupported })); return }
    setLocationStatus((current) => ({ ...current, [service]: c.location.detectingLocation }))
    navigator.geolocation.getCurrentPosition((position) => { void updateDetectedLocation(service, { lat: position.coords.latitude, lng: position.coords.longitude }) }, (positionError) => { setLocationStatus((current) => ({ ...current, [service]: positionError.code === positionError.PERMISSION_DENIED ? c.location.permissionDenied : c.location.unavailable })) }, { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 })
  }
  function isPhoneVerified(phoneValue: string) {
    const normalized = phoneValue.replace(/\D/g, '').slice(-10)
    return Boolean(normalized && phoneChallenges[normalized])
  }
  async function validateCurrentBookingStage() {
    if (detailsStage === 0) {
      const selectedServicesValid = await trigger('selectedServices')
      const fieldErrors: Record<string, ServiceFieldErrors> = {}
      for (const entry of activeServiceEntries) {
        const values = serviceDetails[entry.id] ?? emptyServiceDraft()
        const service = serviceCatalog.find((candidate) => candidate.code === entry.serviceId)
        const dynamicService = multiServiceUiEnabled && service
          ? { ...service, min_quantity: service.min_quantity ?? service.service_type?.min_quantity, max_quantity: service.max_quantity ?? service.service_type?.max_quantity }
          : undefined
        const errors = serviceItemErrors(entry.serviceId, values, dynamicService)
        if (Object.keys(errors).length) fieldErrors[entry.id] = errors
      }
      setServiceFieldErrors(fieldErrors)
      if (!selectedServicesValid || activeServiceEntries.length === 0 || Object.keys(fieldErrors).length) {
        setError(c.errors.correctServiceDetails)
        return false
      }
      return true
    }

    if (detailsStage === 1) {
      const contactFields = isRegisteredCustomer
        ? ['guestName', 'phone'] as const
        : ['guestName', 'phone', 'notificationEmail'] as const
      if (!await trigger(contactFields)) {
        setError(c.submit.fallbackError)
        return false
      }
      if (!isPhoneVerified(phone)) {
        setError(c.errors.verifyPhoneBeforeContinuing)
        return false
      }
      if (!selectedSavedAddressExists && sharedLocation.trim().length < 3) {
        setError(c.errors.correctServiceDetails)
        return false
      }
      if (sharedDeliveryAddress.length > 240) {
        setError(c.errors.correctServiceDetails)
        return false
      }
      const locationInvalid = activeServiceEntries.some((entry) =>
        locationEligibility[entry.id] !== true && !isChennaiDeliveryAddress(sharedLocation),
      )
      if (locationInvalid) {
        activeServiceEntries.forEach((entry) => validateDeliveryAddress(entry.id, sharedLocation))
        setError(c.errors.correctServiceDetails)
        return false
      }
      if (saveAddressForFuture && isRegisteredCustomer && !selectedSavedAddressExists
        && (!addressLabel.trim() || addressCity.trim().length < 2 || !/^\d{4,12}$/.test(addressPincode.trim()))) {
        setError(c.errors.addressDetailsRequired)
        return false
      }
      return true
    }

    if (!await trigger('notes')) {
      setError(c.submit.fallbackError)
      return false
    }
    if (!isValidDeliveryDate(sharedDate)) {
      setError(sharedDate < currentDateInputValue() ? c.validation.deliveryDatePast : c.validation.deliveryDateInvalid)
      return false
    }
    if (!c.slot.timeSlots.some((slot) => slot.value === preferredTime)) {
      setError(c.errors.correctServiceDetails)
      return false
    }
    return true
  }

  async function nextBookingDetailsStage() {
    if (!await validateCurrentBookingStage()) return
    setError(null)
    pushBookingWizardHistory(detailsStage + 1)
    setDetailsStage((current) => Math.min(2, current + 1))
  }

  function review(values: BookingFormValues) {
    const today = currentDateInputValue()
    const fieldErrors: Record<string, ServiceFieldErrors> = {}
    const normalizedPhone = values.phone.replace(/\D/g, '').slice(-10)
    for (const entry of activeServiceEntries) {
      const values = serviceDetails[entry.id] ?? emptyServiceDraft()
      const service = serviceCatalog.find((candidate) => candidate.code === entry.serviceId)
      const dynamicService = multiServiceUiEnabled && service
        ? { ...service, min_quantity: service.min_quantity ?? service.service_type?.min_quantity, max_quantity: service.max_quantity ?? service.service_type?.max_quantity }
        : undefined
      const errors = serviceItemErrors(entry.serviceId, values, dynamicService)
      if (!isValidDeliveryDate(sharedDate)) errors.deliveryDate = sharedDate < today ? c.validation.deliveryDatePast : c.validation.deliveryDateInvalid
      if (Object.keys(errors).length) fieldErrors[entry.id] = errors
    }
    const outsideChennai = activeServiceEntries.map((entry) => {
      if (fieldErrors[entry.id]?.location || locationEligibility[entry.id] === true) return false
      return !validateDeliveryAddress(entry.id, sharedLocation)
    })
    activeServiceEntries.forEach((entry, index) => {
      if (!outsideChennai[index]) return
      fieldErrors[entry.id] = { ...fieldErrors[entry.id], location: c.location.chooseInsideChennai }
    })
    setServiceFieldErrors(fieldErrors)
    if (Object.keys(fieldErrors).length) {
      setError(c.errors.correctServiceDetails)
      return
    }
    if (isRegisteredCustomer && phoneVerifyDialogEnabled && user?.phoneVerificationRequired === true && user.phoneVerified !== true) {
      setError(null)
      setPhoneVerifyDialogOpen(true)
      return
    }
    if (!isPhoneVerified(normalizedPhone)) {
      setError(c.errors.verifyPhoneBeforeContinuing)
      return
    }
    if (!(values.guestName ?? '').trim()) {
      setError(c.errors.customerNameRequired)
      return
    }
    if (saveAddressForFuture && isRegisteredCustomer && !selectedSavedAddressExists && (!addressLabel.trim() || addressCity.trim().length < 2 || !/^\d{4,12}$/.test(addressPincode.trim()))) {
      setError(c.errors.addressDetailsRequired)
      return
    }
    trackEvent('booking.started', { service: servicesForQuote.join(','), capacity: Number(values.capacity) || 0 })
    setError(null)
    setReviewConsent(false)
    pushBookingWizardHistory(3)
    setStep('review')
  }
  async function applyCoupon(selectedCode = getValues('couponCode') ?? '') { const code = selectedCode.trim().toUpperCase(); if (!code) { setCouponMessage(c.coupon.enterCode); return }; setValue('couponCode', code); setCouponMessage(null); try { const result = await couponValidation.mutateAsync({ code, serviceCode: selectedServices[0], amount: subtotal }); const discount = calculateDiscount(result.coupon as CouponRecord, subtotal); if (!result.valid || !discount) { setCouponDiscount(0); setCouponMessage(c.coupon.notValid); return }; setCouponDiscount(discount); setCouponMessage(c.coupon.applied(discount.toLocaleString('en-IN'))) } catch (validationError) { setCouponDiscount(0); setCouponMessage(validationError instanceof Error ? validationError.message : c.coupon.validationFailed) } }
  async function requestGuestOtp() {
    const normalizedPhone = getValues('phone').replace(/\D/g, '').slice(-10)
    if (!/^\d{10}$/.test(normalizedPhone)) { setOtpMessages((current) => ({ ...current, [normalizedPhone]: c.validation.phone })); return }
    setOtpPendingPhone(normalizedPhone)
    setOtpMessages((current) => ({ ...current, [normalizedPhone]: '' }))
    try {
      const result = await customerApi.requestGuestOtp(normalizedPhone)
      setOtpChallenges((current) => ({ ...current, [normalizedPhone]: result.challengeId }))
      setOtpMessages((current) => ({ ...current, [normalizedPhone]: `We sent a code via ${result.channel === 'whatsapp' ? 'WhatsApp' : 'SMS'} to +91 ${normalizedPhone}.` }))
      setBookingCodeDialog({ phone: normalizedPhone, channel: result.channel })
    } catch (otpError) {
      setOtpMessages((current) => ({ ...current, [normalizedPhone]: otpError instanceof Error ? otpError.message : c.otp.sendFailed }))
    } finally { setOtpPendingPhone(null) }
  }
  async function verifyGuestOtp(normalizedPhone: string, otp: string) {
    const challengeId = otpChallenges[normalizedPhone]
    if (!challengeId || !/^\d{6}$/.test(otp)) throw new Error(c.otp.codeRequired)
    setOtpPendingPhone(normalizedPhone)
    setOtpMessages((current) => ({ ...current, [normalizedPhone]: '' }))
    try {
      const currentAuth = useAuthStore.getState()
      if (currentAuth.user || currentAuth.accessToken) {
        await customerApi.verifyContactPhoneOtp({ challengeId, phone: normalizedPhone, otp })
      } else {
        const session = await customerApi.verifyGuestOtp({ challengeId, phone: normalizedPhone, otp, name: guestName.trim() || undefined })
        signIn(session.user, session.accessToken)
      }
      setPhoneChallenges((current) => ({ ...current, [normalizedPhone]: challengeId }))
      setOtpMessages((current) => ({ ...current, [normalizedPhone]: c.otp.verified }))
      setBookingCodeDialog(null)
    } catch (otpError) {
      throw new Error(otpError instanceof Error ? otpError.message : c.otp.verifyFailed, { cause: otpError })
    } finally { setOtpPendingPhone(null) }
  }
  function trackBookingCreated(createdBookingId: string) {
    trackEvent('booking.created', { service: servicesForQuote.join(','), capacity: Number(capacity) || 0, paymentMethod, bookingId: createdBookingId, locationDetected: Boolean(serviceItems[0]?.latitude) })
  }

  function finishBooking(createdBookingId: string | null, paymentId: string | null, finalTotal: number, finalPaymentMethod = paymentMethod, finalReference = bookingReference) {
    setSuccessBooking({
      id: createdBookingId,
      reference: finalReference,
      taskCount: groupedServiceTasksEnabled ? activeServiceEntries.length : 1,
      services: serviceItems.map((item) => ({ ...item })),
      location: sharedDeliveryAddress,
      deliveryDate: sharedDate,
      preferredTime,
      customerName: guestName,
      phone,
      notes: details.notes,
      paymentMethod: finalPaymentMethod,
      paymentBookingId: paymentId ?? undefined,
      total: finalTotal,
    })
    setBookingCompleted(true)
    reset({ selectedServices: [], capacity: '', phone: '', notes: '', paymentMethod: undefined, couponCode: '', guestName: user?.name ?? '', notificationEmail: '' })
    setServiceEntries([])
    setServiceDetails({})
    setDetailsStage(0)
    setServiceToAdd('')
    setConfirmRemoveAll(false)
    setSharedDate(currentDateInputValue())
    setPreferredTime('07:00')
    setSharedLocation('')
    setRegion('South Chennai')
    setAddressLabel('')
    setAddressCity('Chennai')
    setAddressPincode('')
    setSaveAddressForFuture(false)
    setSavedAddressId('')
    setSharedCoordinates(null)
    setCouponDiscount(0)
    setCouponMessage(null)
    setReviewConsent(false)
    setServiceFieldErrors({})
    setLocationStatus({})
    setLocationToasts({})
    setLocationEligibility({})
    setPhoneChallenges({})
    setOtpChallenges({})
    setOtpMessages({})
    setOtpPendingPhone(null)
    setBookingId(null)
    setPaymentBookingId(null)
    setBookingReference(null)
    setQuotedTotal(null)
    setError(null)
    setPaymentFailure(null)
    sessionStorage.removeItem(BOOKING_DRAFT_KEY)
    setStep('success')
  }

  async function confirmBooking() {
    if (bookingSubmitInProgress.current) return
    setIsSubmitting(true)
    setError(null)
    setPaymentFailure(null)
    if (!paymentMethod) {
      setError(c.errors.choosePaymentMethod)
      setIsSubmitting(false)
      return
    }
    if (!featureFlags.isSuccess) {
      setError(c.payment.methodsUnavailable)
      setIsSubmitting(false)
      return
    }
    if ((paymentMethod === 'wallet' && !walletEnabled)
      || (paymentMethod === 'gateway' && !onlinePaymentEnabled)
      || (paymentMethod === 'cod' && !codEnabled)) {
      setError(c.errors.paymentMethodUnavailable)
      setIsSubmitting(false)
      return
    }
    if (paymentMethod === 'gateway' && !onlinePaymentEnabled) {
      setError(c.payment.onlineUnavailable)
      setIsSubmitting(false)
      return
    }
    bookingSubmitInProgress.current = true
    const bookingNotificationEmail = isRegisteredCustomer ? undefined : notificationEmail.trim() || undefined
    try {
      const primaryService = serviceItems[0]
      if (!primaryService) throw new Error(c.errors.selectServiceBeforeConfirm)
      const normalizedPhone = phone.replace(/\D/g, '').slice(-10)
      if (!/^\d{10}$/.test(normalizedPhone) || !isPhoneVerified(normalizedPhone)) throw new Error(c.errors.verifyPhoneBeforeConfirm)
      const primaryDeliveryDate = primaryService.deliveryDate
      if (!primaryDeliveryDate) throw new Error(c.errors.deliveryDateRequired)
      if (saveAddressForFuture && isRegisteredCustomer && !selectedSavedAddressExists && !customerDemoDataEnabled) {
        await createAddress.mutateAsync({ label: addressLabel.trim(), address: sharedLocation.trim(), city: addressCity.trim(), pincode: addressPincode.trim(), latitude: sharedCoordinates?.lat, longitude: sharedCoordinates?.lng })
        setSaveAddressForFuture(false)
      }
      let currentBookingId = bookingId
      let currentPaymentBookingId = paymentBookingId
      let currentBookingReference = bookingReference
      let payableTotal = quotedTotal ?? total
      if (!customerDemoDataEnabled && !currentBookingId) {
        const booking = multiServiceUiEnabled
          ? await createMultiServiceOrder.mutateAsync({
            idempotencyKey,
            paymentMethod,
            phone: normalizedPhone,
            notificationEmail: bookingNotificationEmail,
            phoneVerificationChallengeId: phoneChallenges[normalizedPhone],
            couponCode: couponCode || undefined,
            items: serviceItems.map((item) => {
              const serviceOption = serviceCatalog.find((service) => service.code === item.serviceId)
              const quantity = Number.parseInt(item.tankerCount ?? item.quantity ?? '1', 10)
              return {
                serviceId: item.serviceId,
                quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
                quantityUnit: serviceOption?.unit ?? serviceOption?.service_type?.unit,
                location: item.location ?? sharedDeliveryAddress,
                deliveryDate: item.deliveryDate ?? primaryDeliveryDate,
                slot: item.preferredTime,
                latitude: item.latitude,
                longitude: item.longitude,
                capacity: item.capacity,
                waterType: item.waterType,
                serviceType: item.serviceType,
                details: { ...item },
              }
            }),
          })
          : await createBooking.mutateAsync({
          idempotencyKey,
          serviceId: primaryService.serviceId,
          services: serviceItems,
          capacity: primaryService.capacity ?? capacity,
          location: primaryService.location ?? sharedDeliveryAddress,
          deliveryDate: primaryDeliveryDate,
          preferredTime,
          notes: details.notes,
          couponCode,
          phone: normalizedPhone,
          notificationEmail: bookingNotificationEmail,
          phoneVerificationChallengeId: phoneChallenges[normalizedPhone],
          latitude: sharedCoordinates?.lat,
          longitude: sharedCoordinates?.lng,
          paymentMethod,
        })
        currentBookingId = booking.id
        currentPaymentBookingId = 'legacyBookingId' in booking && typeof booking.legacyBookingId === 'string'
          ? booking.legacyBookingId
          : booking.id
        currentBookingReference = booking.reference ?? booking.order_group_reference ?? null
        setBookingReference(currentBookingReference)
        payableTotal = Number(booking.quote?.totalPaise ?? booking.quoted_amount_paise ?? 0) / 100 || total
        setQuotedTotal(payableTotal)
        setBookingId(currentBookingId)
        setPaymentBookingId(currentPaymentBookingId)
        trackBookingCreated(currentBookingId)
      }
      if (!customerDemoDataEnabled && paymentMethod === 'gateway' && currentPaymentBookingId) {
        try {
          await razorpay.pay(payableTotal, { bookingId: currentPaymentBookingId }, { name: user?.name ?? (guestName || 'Urban Tanker customer'), email: user?.username, phone: `+91${normalizedPhone}` })
        } catch (paymentError) {
          // Closing Razorpay without paying removes the booking, so the customer starts clean on the next attempt.
          if (paymentError instanceof CheckoutError && paymentError.kind === 'cancelled') {
            if (multiServiceUiEnabled) {
              if (!currentBookingId) {
                setError(c.errors.paymentCancelled)
                return
              }
              await customerApi.cancelUnpaidMultiServiceOrder(currentBookingId, couponCode || undefined)
            } else {
              await customerApi.cancelOnlinePayment(currentPaymentBookingId, couponCode || undefined)
            }
            setBookingId(null)
            setPaymentBookingId(null)
            setError(c.errors.paymentCancelled)
            return
          }
          throw paymentError
        }
      }
      finishBooking(currentBookingId, currentPaymentBookingId, payableTotal, paymentMethod, currentBookingReference)
    } catch (paymentError) {
      if (paymentError instanceof CheckoutError) setPaymentFailure(paymentError)
      else setError(paymentError instanceof Error ? paymentError.message : c.errors.bookingFailed)
    } finally {
      bookingSubmitInProgress.current = false
      setIsSubmitting(false)
    }
  }

  // Only cancelled or failed checkouts can fall back to COD. A verification failure may already be paid, so it must not.
  async function retryVerification() {
    if (!paymentFailure?.pending) return
    setIsSubmitting(true)
    setError(null)
    try {
      const verified = await razorpay.verifyPending(paymentFailure.pending)
      trackBookingCreated(verified.orderId)
      setPaymentFailure(null)
      finishBooking(bookingId, paymentBookingId ?? verified.orderId, quotedTotal ?? total)
    } catch (verifyError) {
      if (verifyError instanceof CheckoutError) setPaymentFailure(verifyError)
      else setError(verifyError instanceof Error ? verifyError.message : c.errors.bookingFailed)
    } finally { setIsSubmitting(false) }
  }

  function saveBookingDraft() {
    try {
      const bookingDraft: BookingDraft = {
        idempotencyKey,
        selectedServices,
        serviceEntries,
        serviceItemsInitialized: hasInitializedServiceEntries,
        serviceDetails,
        capacity,
        step,
        detailsStage,
        details: { notes: getValues('notes') ?? '' },
        locationAddress: sharedLocation,
        locationEdited: locationEditedByCustomer.current,
        coordinates: sharedCoordinates ? { latitude: sharedCoordinates.lat, longitude: sharedCoordinates.lng } : null,
        region,
        addressLabel,
        addressCity,
        addressPincode,
        saveAddress: saveAddressForFuture,
        savedAddressId,
        sharedDate,
        preferredTime,
        phone,
        paymentMethod,
        couponCode,
        couponDiscount,
        guestName,
        notificationEmail,
        phoneChallenges,
        bookingId,
        paymentBookingId,
        quotedTotal,
      }
      sessionStorage.setItem(BOOKING_DRAFT_KEY, JSON.stringify(bookingDraft))
      setDraftSaveMessage(c.submit.draftSaved)
      setError(null)
    } catch {
      setDraftSaveMessage(null)
      setError(c.submit.draftSaveFailed)
    }
  }

  async function payOnDeliveryInstead() {
    if (!codEnabled || !bookingId || !paymentBookingId) return
    setIsSubmitting(true)
    setError(null)
    try {
      await customerApi.switchBookingToCashOnDelivery(paymentBookingId)
      setValue('paymentMethod', 'cod')
      setPaymentFailure(null)
      finishBooking(bookingId, paymentBookingId, quotedTotal ?? total, 'cod')
    } catch (switchError) {
      setError(switchError instanceof Error ? switchError.message : c.errors.bookingFailed)
    } finally { setIsSubmitting(false) }
  }

  const paymentFailureMessage = paymentFailure?.kind === 'cancelled' ? c.errors.paymentCancelled : paymentFailure?.kind === 'failed' ? c.errors.paymentFailed : c.errors.paymentVerifyFailed

  const summaryItems: BookingSummaryItem[] = serviceItems.map((item, index) => {
    const serviceName = options.find((option) => option.code === item.serviceId)?.label ?? item.serviceId
    const duplicateCount = serviceItems.slice(0, index).filter((other) => other.serviceId === item.serviceId).length
    const details = [item.serviceType, item.waterType, item.capacity, item.tankerCount ? c.serviceSummary.tankers(item.tankerCount) : '', item.quantity, item.depth ? c.serviceSummary.depth(item.depth) : '', item.grade].filter(Boolean).join(c.serviceSummary.separator) || c.serviceSummary.emptyDetail
    const serviceOption = options.find((option) => option.code === item.serviceId)
    const unitPrice = serviceOption?.price ?? 0
    const estimatePending = unitPrice <= 0
    const amount = estimatedServiceAmount(item, serviceOption, testAmountRupees)
    const quantity = estimatedServiceUnits(item)
    return {
      id: activeServiceEntries[index]?.id ?? `${item.serviceId}-${index}`,
      label: duplicateCount ? c.serviceSummary.duplicateLabel(serviceName, duplicateCount + 1) : serviceName,
      detail: details,
      summaryDetail: item.capacity || item.serviceType || '',
      quantity,
      unitAmount: amount / quantity,
      amount,
      estimatePending,
    }
  })
  const summaryTime = c.slot.timeSlots.find((slot) => slot.value === preferredTime)?.label ?? preferredTime
  const summarySchedule = sharedDate
    ? [formatBookingSummaryDate(sharedDate), summaryTime].filter(Boolean).join(' · ')
    : undefined
  const bookingWizardIndicator = <BookingProgress activeStep={activeProgressStep} />

  if (step === 'success') return <section className="booking-screen">
    <div className="booking-new-shell booking-success-shell">
      <div className="surface booking-success" aria-live="polite">
        <div className="booking-success-heading">
          <span className="booking-success-mark" aria-hidden="true"><Check size={23} /></span>
          <div>
            <p className="eyebrow">{c.success.eyebrow}</p>
            <h1>{successBooking && successBooking.services.length > 1 ? c.success.combinedHeading : c.success.heading}</h1>
            {groupedServiceTasksEnabled && successBooking && successBooking.taskCount > 1 && <p>{successBooking.taskCount} {multiServiceUiEnabled ? 'services' : 'tasks'} in this order</p>}
            <p className="booking-success-reference">
              <span>{c.success.referenceLead}</span>
              <strong>{successBooking?.reference ?? c.success.referenceFallback}</strong>
              <span>{c.success.referenceTrail}</span>
            </p>
          </div>
        </div>
        {successBooking?.paymentBookingId && !customerDemoDataEnabled && successBooking.paymentMethod === 'gateway' && <PaymentReceiptCard bookingId={successBooking.paymentBookingId} />}
        <div className="booking-success-details">
          <section>
            <h3>{c.success.detailsHeading}</h3>
            <dl className="detail-grid">
              <div><dt>{c.success.customerName}</dt><dd>{successBooking?.customerName || c.success.notProvided}</dd></div>
              <div><dt>{c.success.mobileNumber}</dt><dd>{successBooking?.phone || c.success.notProvided}</dd></div>
              <div><dt>{c.success.deliveryLocation}</dt><dd>{successBooking?.location || c.success.notProvided}</dd></div>
              <div><dt>{c.success.deliveryDate}</dt><dd>{successBooking?.deliveryDate || c.success.notProvided}</dd></div>
              <div><dt>{c.success.preferredTime}</dt><dd>{successBooking?.preferredTime || c.success.notProvided}</dd></div>
              <div><dt>{c.success.paymentMethod}</dt><dd>{c.payment.methods.find((method) => method.id === successBooking?.paymentMethod)?.title ?? c.success.notProvided}</dd></div>
              <div><dt>{c.success.total}</dt><dd>{c.payment.inr((successBooking?.total ?? 0).toLocaleString('en-IN'))}</dd></div>
              <div><dt>{c.success.accessNotes}</dt><dd>{successBooking?.notes || c.review.none}</dd></div>
            </dl>
          </section>
          <section className="booking-success-services">
            <h3>{c.success.servicesHeading}</h3>
            {successBooking?.services.map((service, index) => {
              const serviceName = options.find((option) => option.code === service.serviceId)?.label ?? service.serviceId
              return <article className="booking-success-service" key={`${service.serviceId}-${index}`}>
                <h4>{serviceName}</h4>
                <dl>{completedServiceFields(service).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
              </article>
            })}
          </section>
        </div>
        <div className="action-row"><button className="button button-primary" type="button" onClick={() => navigate('home')}>{c.success.returnHome} <ArrowRight size={15} /></button></div>
      </div>
    </div>
  </section>

  if (step === 'review' || step === 'payment') return <section className="booking-screen">
    <BookingHero onBack={() => navigate('home')} />
    <div className="booking-new-shell">{bookingWizardIndicator}<div className="booking-new-grid">
      <div className="booking-form">
        <BookingSection
          number={step === 'review' ? '03' : '04'}
          title={step === 'review' ? c.sections.review.title : c.sections.payment.title}
          description={step === 'review' ? c.sections.review.description : c.sections.payment.description}>
          {stepperForms && step === 'review' ? <>
            <section className="booking-wizard-review-section">
              <div className="booking-wizard-review-heading"><h3>Services</h3><button type="button" onClick={() => goToCompletedBookingStep(0)}>Edit</button></div>
              {summaryItems.map((item) => <p key={item.id}><b>{item.label}</b>{item.detail ? ` · ${item.detail}` : ''}</p>)}
            </section>
            <section className="booking-wizard-review-section">
              <div className="booking-wizard-review-heading"><h3>Contact & location</h3><button type="button" onClick={() => goToCompletedBookingStep(1)}>Edit</button></div>
              <p>{guestName} · {phone}</p><p>{sharedDeliveryAddress}</p>
            </section>
            <section className="booking-wizard-review-section">
              <div className="booking-wizard-review-heading"><h3>Schedule & quantity</h3><button type="button" onClick={() => goToCompletedBookingStep(2)}>Edit</button></div>
              <p>{c.review.scheduleValue(sharedDate, preferredTime)}</p><p>{details.notes || c.review.none}</p>
            </section>
            <div className="booking-price-summary">
              <div><span>{c.summary.subtotalLabel}</span><b>{c.payment.inr(subtotal.toLocaleString('en-IN'))}</b></div>
              <div><span>{c.summary.serviceFeeLabel}</span><b>{serviceFee === undefined ? '—' : c.payment.inr(serviceFee.toLocaleString('en-IN'))}</b></div>
              <div><span>{gstWaived ? c.payment.gstWaived : c.payment.gst(gstPercentage)}</span><b>{gst === undefined ? '—' : c.payment.inr(gst.toLocaleString('en-IN'))}</b></div>
              {couponDiscount > 0 && <div><span>{c.payment.couponDiscount}</span><b>{c.payment.couponDiscountAmount(couponDiscount.toLocaleString('en-IN'))}</b></div>}
              <div className="booking-price-total"><span>{c.summary.totalPayableLabel}</span><b>{priceBreakdownPending ? '—' : c.payment.inr(total.toLocaleString('en-IN'))}</b></div>
            </div>
            {paymentFailure && <div className="payment-recovery" role="alert">
              <p>{paymentFailureMessage}</p>
              <div className="action-row">
                {paymentFailure.kind === 'verification'
                  ? <button className="button button-primary" type="button" disabled={isSubmitting} onClick={() => void retryVerification()}>{c.payment.retryConfirmation}</button>
                  : <>
                      <button className="button button-primary" type="button" disabled={isSubmitting} onClick={() => { setPaymentFailure(null); void confirmBooking() }}>{c.payment.tryAgain}</button>
                      <button className="button button-quiet" type="button" disabled={isSubmitting} onClick={() => void payOnDeliveryInstead()}>{c.payment.payOnDelivery}</button>
                    </>}
              </div>
            </div>}
            <label className="check-line booking-consent"><input type="checkbox" checked={reviewConsent} onChange={(event) => setReviewConsent(event.target.checked)} /> {c.review.consent}</label>
          </> : step === 'review' && !stepperForms ? <>
            <dl className="detail-grid"><div><dt>{c.review.deliverTo}</dt><dd>{sharedDeliveryAddress}</dd></div><div><dt>{c.review.contact}</dt><dd>{c.review.contactValue(guestName, phone)}</dd></div><div><dt>{c.review.schedule}</dt><dd>{c.review.scheduleValue(sharedDate, preferredTime)}</dd></div><div><dt>{c.review.additionalRequirements}</dt><dd>{details.notes || c.review.none}</dd></div></dl>
            {serviceItems.map((item, index) => {
              const name = options.find((option) => option.code === item.serviceId)?.label ?? item.serviceId
              const duplicateCount = serviceItems.slice(0, index).filter((other) => other.serviceId === item.serviceId).length
              const unitPrice = options.find((option) => option.code === item.serviceId)?.price ?? 0
              const estimatePending = unitPrice <= 0
              return <div className="review-item" key={activeServiceEntries[index]?.id ?? index}><h3>{duplicateCount ? c.serviceSummary.duplicateLabel(name, duplicateCount + 1) : name}</h3><p>{[item.serviceType, item.waterType, item.capacity, item.tankerCount ? c.serviceSummary.tankers(item.tankerCount) : '', item.depth ? c.serviceSummary.depth(item.depth) : '', item.quantity, item.grade, item.pump, item.pickupLocation, item.materialType, item.details].filter(Boolean).join(c.serviceSummary.separator)}</p><p>{estimatePending ? c.serviceSummary.quotePending : c.review.estimatedLine(estimatedServiceAmount(item, options.find((option) => option.code === item.serviceId), testAmountRupees).toLocaleString('en-IN'), sharedDate, sharedLocation)}</p></div>
            })}
          </> : null}
          {step === 'review' && !stepperForms && <>
            <label className="check-line booking-consent"><input type="checkbox" checked={reviewConsent} onChange={(event) => setReviewConsent(event.target.checked)} /> {c.review.consent}</label>
            <button className="button button-primary booking-review-button" type="button" disabled={!reviewConsent} onClick={() => setStep('payment')}>{c.review.continueToPayment} <ArrowRight size={16} /></button>
          </>}
          {step === 'review' && stepperForms && <>
            <label className="check-line booking-consent"><input type="checkbox" checked={reviewConsent} onChange={(event) => setReviewConsent(event.target.checked)} /> {c.review.consent}</label>
          </>}
          {step === 'payment' && <>
            <div className="guest-verification"><p className="eyebrow">{c.verification.eyebrow}</p><p className="verification-success">{c.payment.verifiedNote}</p></div>
            <section className="booking-payment-coupons">
              <h3>{c.payment.couponsHeading}</h3>
              <div className="booking-coupon-row"><label className="field">{c.slot.haveCoupon}<input {...register('couponCode')} onChange={(event) => setValue('couponCode', event.target.value.toUpperCase())} placeholder={c.slot.couponPlaceholder} /></label><button className="button button-quiet" type="button" onClick={() => void applyCoupon()} disabled={couponValidation.isPending}>{couponValidation.isPending ? c.slot.checkingCoupon : c.slot.applyCoupon}</button><p className={`coupon-feedback ${couponDiscount ? 'coupon-success' : 'coupon-error'}`} role="status">{couponMessage ?? ''}</p></div>
              <div className="booking-coupon-carousel"><div className="coupon-carousel-heading"><span>{c.slot.availableCoupons}</span></div><div className="booking-coupon-list">{(offersQuery.data ?? []).map((offer) => <button type="button" className={`booking-coupon-card ${couponCode === offer.code ? 'is-selected' : ''}`} key={offer.code} onClick={() => void applyCoupon(offer.code)}><strong>{offer.code}</strong><span>{formatOfferDiscount(offer)}</span><small>{offer.title}{offer.valid_until ? c.slot.validThrough(new Date(offer.valid_until).toLocaleDateString()) : c.slot.noExpiry}</small></button>)}</div></div>
            </section>
            <div className="booking-price-summary">
              <div><span>{c.summary.subtotalLabel}</span><b>{c.payment.inr(subtotal.toLocaleString('en-IN'))}</b></div>
              <div><span>{c.summary.serviceFeeLabel}</span><b>{serviceFee === undefined ? '—' : c.payment.inr(serviceFee.toLocaleString('en-IN'))}</b></div>
              <div><span>{gstWaived ? c.payment.gstWaived : c.payment.gst(gstPercentage)}</span><b>{gst === undefined ? '—' : c.payment.inr(gst.toLocaleString('en-IN'))}</b></div>
              {couponDiscount > 0 && <div><span>{c.payment.couponDiscount}</span><b>{c.payment.couponDiscountAmount(couponDiscount.toLocaleString('en-IN'))}</b></div>}
              <div className="booking-price-total"><span>{c.summary.totalPayableLabel}</span><b>{priceBreakdownPending ? '—' : c.payment.inr(total.toLocaleString('en-IN'))}</b></div>
            </div>
            <div className="payment-choice-list">
              {featureFlags.isLoading && <p role="status">{c.payment.loadingMethods}</p>}
              {featureFlags.isError && <div role="alert"><p>{c.payment.methodsUnavailable}</p><button className="button button-quiet" type="button" onClick={() => { void featureFlags.refetch() }}>{c.payment.retryMethods}</button></div>}
              {walletEnabled && <label className={paymentMethod === 'wallet' ? 'selected' : ''}><input type="radio" name="payment" checked={paymentMethod === 'wallet'} onChange={() => setValue('paymentMethod', 'wallet')} /><Wallet size={18} /><span><b>{c.payment.methods[0].title}</b><small>{c.payment.methods[0].detail}</small></span></label>}
              {onlinePaymentEnabled && <label className={paymentMethod === 'gateway' ? 'selected' : ''}><input type="radio" name="payment" checked={paymentMethod === 'gateway'} onChange={() => setValue('paymentMethod', 'gateway')} /><CreditCard size={18} /><span><b>{c.payment.methods[1].title}</b><small>{c.payment.methods[1].detail}</small></span></label>}
              {codEnabled && <label className={paymentMethod === 'cod' ? 'selected' : ''}><input type="radio" name="payment" checked={paymentMethod === 'cod'} onChange={() => setValue('paymentMethod', 'cod')} /><Banknote size={18} /><span><b>{c.payment.methods[2].title}</b><small>{c.payment.methods[2].detail}</small></span></label>}
              {featureFlags.isSuccess && !walletEnabled && !onlinePaymentEnabled && !codEnabled && <p role="alert">{c.payment.noMethodsAvailable}</p>}
              {paymentFailure ? <div className="payment-recovery" role="alert">
                <p>{paymentFailureMessage}</p>
                <div className="action-row">
                  {paymentFailure.kind === 'verification'
                    ? <button className="button button-primary" type="button" disabled={isSubmitting} onClick={() => void retryVerification()}>{c.payment.retryConfirmation}</button>
                    : <>
                        <button className="button button-primary" type="button" disabled={isSubmitting} onClick={() => { setPaymentFailure(null); void confirmBooking() }}>{c.payment.tryAgain}</button>
                        {codEnabled && <button className="button button-quiet" type="button" disabled={isSubmitting} onClick={() => void payOnDeliveryInstead()}>{c.payment.payOnDelivery}</button>}
                      </>}
                </div>
              </div> : <button className="button button-primary button-large" disabled={isSubmitting || gstRate === undefined || !featureFlags.isSuccess || !paymentMethod} onClick={() => void confirmBooking()}>{isSubmitting ? c.payment.processing : c.payment.confirmBooking(total.toLocaleString('en-IN'))} <Check size={16} /></button>}
            </div>
          </>}
          {error && <p className="login-error" role="alert">{error}</p>}
        </BookingSection>
        {stepperForms
        ? <div className="booking-step-navigation">
            <button className="button button-quiet" type="button" onClick={() => window.history.back()}><ArrowLeft size={14} /> Back</button>
            <button className="button button-quiet" type="button" onClick={saveBookingDraft}>{c.submit.saveDraft}</button>
            {draftSaveMessage && <span className="booking-draft-status" role="status">{draftSaveMessage}</span>}
            {step === 'review'
              ? <button className="button button-primary" type="button" disabled={!reviewConsent || priceBreakdownPending} onClick={() => {
                  setError(null)
                  pushBookingWizardHistory(4)
                  setStep('payment')
                }}>{c.review.continueToPayment} <ArrowRight size={16} /></button>
              : <button className="button button-primary" type="button" disabled={!reviewConsent || isSubmitting || priceBreakdownPending || !paymentMethod} onClick={() => void confirmBooking()}>{isSubmitting ? c.payment.processing : c.payment.confirmBooking(total.toLocaleString('en-IN'))} <Check size={16} /></button>}
          </div>
        : <button className="back-link" type="button" onClick={() => setStep(step === 'payment' ? 'review' : 'details')}><ArrowLeft size={14} /> {c.payment.back}</button>}
      </div>
      <BookingSummary
        items={summaryItems}
        subtotal={subtotal}
        serviceFee={serviceFee}
        gst={gst}
        gstPercentage={gstPercentage}
        gstWaived={gstWaived}
        couponDiscount={couponDiscount}
        total={total}
        schedule={summarySchedule}
        pricingPending={priceBreakdownPending}
        actionLabel={step === 'review'
          ? c.review.continueToPayment
          : !paymentMethod
            ? c.payment.chooseMethod
            : paymentMethod === 'cod'
            ? c.payment.confirmBooking(total.toLocaleString('en-IN'))
            : c.summary.payButton(total.toLocaleString('en-IN'))}
        actionDisabled={step === 'review'
          ? !reviewConsent || priceBreakdownPending
          : !reviewConsent || isSubmitting || priceBreakdownPending || !paymentMethod}
        actionBusy={step === 'payment' && isSubmitting}
        onAction={step === 'review'
          ? () => {
              if (!reviewConsent || priceBreakdownPending) return
              setError(null)
              if (stepperForms) pushBookingWizardHistory(4)
              setStep('payment')
            }
          : () => { void confirmBooking() }}
      />
    </div></div>
  </section>

  return <section className="booking-screen">
    <BookingHero onBack={() => navigate('home')} />
    <div className="booking-new-shell">{bookingWizardIndicator}
      <form noValidate className="booking-new-grid" onSubmit={stepperForms && detailsStage < 2
        ? (event) => { event.preventDefault(); void nextBookingDetailsStage() }
        : handleSubmit(review, (invalid) => setError(invalid.selectedServices?.message ?? invalid.phone?.message ?? invalid.guestName?.message ?? invalid.notificationEmail?.message ?? invalid.notes?.message ?? c.submit.fallbackError))}>
        <div className="booking-form">
          <div hidden={stepperForms && detailsStage !== 0}>
          <BookingSection number="01" title={c.sections.services.title} description={c.sections.services.description}>
            {activeServiceEntries.map((entry, index) => <BookingServiceItem key={entry.id} entry={entry} index={index} options={options} value={serviceDetails[entry.id] ?? serviceDraftFor(entry.serviceId)} errors={serviceFieldErrors[entry.id]} onServiceChange={changeServiceEntry} onFieldChange={updateServiceDetails} onRemove={removeServiceEntry} />)}
            {!activeServiceEntries.length && <p className="booking-no-services" role="status">{c.selectServices.noServicesSelected}</p>}
            <div className="booking-add-service"><label className="field">{addServiceLabel}<select value={selectedServiceToAdd} onChange={(event) => setServiceToAdd(event.target.value)} disabled={!availableServiceOptions.length}><option value="" disabled>{options.length ? c.selectServices.allServicesAdded : c.selectServices.noServicesAvailable}</option>{availableServiceOptions.map((option) => <option value={option.code} key={option.code}>{option.label}</option>)}</select></label><button className="button button-quiet" type="button" disabled={!availableServiceOptions.length} onClick={() => addServiceEntry()}><Plus size={16} /> {addServiceLabel}</button>{serviceEntries.length > 0 && <button className="button button-quiet booking-remove-all" type="button" onClick={() => setConfirmRemoveAll(true)}><Trash2 size={15} /> {c.selectServices.removeAllServices}</button>}</div>
            {confirmRemoveAll && <div className="booking-remove-all-confirm" role="group" aria-label={c.selectServices.confirmRemoveAllLabel}><span>{c.selectServices.removeAllConfirm(serviceEntries.length)}</span><button className="button button-quiet" type="button" onClick={() => setConfirmRemoveAll(false)}>{c.selectServices.keepItems}</button><button className="button button-danger" type="button" onClick={removeAllServiceEntries}>{c.selectServices.removeAll}</button></div>}
          </BookingSection>
          </div>
          <div hidden={stepperForms && detailsStage !== 1}>
          <BookingSection number="02" title={c.sections.contact.title} description={c.sections.contact.description}>
            <label className="field">{c.contact.customerName}<input {...register('guestName')} required minLength={2} maxLength={60} placeholder={c.contact.customerNamePlaceholder} /></label>
            {isRegisteredCustomer
              ? <p className="booking-address-status">{c.contact.registeredUpdatesEmail}</p>
              : <>
                  <label className="field">{c.contact.emailAddress}<input {...register('notificationEmail')} type="email" autoComplete="email" maxLength={160} placeholder={c.contact.emailAddressPlaceholder} />{errors.notificationEmail?.message && <small className="booking-field-error" role="alert">{errors.notificationEmail.message}</small>}</label>
                  <small className="booking-field-note">{c.contact.guestEmailNoUpdates}</small>
                </>}
            <Controller control={control} name="phone" render={({ field }) => {
              const normalized = (field.value ?? '').replace(/\D/g, '').slice(-10)
              const verified = isPhoneVerified(field.value ?? '')
              return <label className="field">{c.contact.mobileNumber}<span className={`booking-phone-input ${verified ? 'is-verified' : ''}`}><span className="booking-phone-input-value"><Phone size={16} /><input {...field} value={field.value ?? ''} aria-invalid={Boolean(errors.phone)} onChange={(event) => { field.onChange(event.target.value.replace(/\D/g, '').slice(0, 10)); setError(null) }} inputMode="numeric" type="tel" required placeholder={c.contact.mobileNumberPlaceholder} /></span><button className="button button-quiet" type="button" onClick={() => void requestGuestOtp()} disabled={otpPendingPhone !== null || normalized.length !== 10 || verified}>{verified ? <><CheckCircle2 size={16} /> Verified</> : <span>{otpChallenges[normalized] ? c.verification.resendCode : c.verification.sendCode}</span>}</button></span>{errors.phone?.message && <small className="booking-field-error" role="alert">{errors.phone.message}</small>}{otpMessages[normalized] && <small className="verification-message" role="status">{otpMessages[normalized]}</small>}</label>
            }} />
            {hasSavedAddresses && <label className="field">{c.contact.savedAddress}<select value={selectedSavedAddressExists ? savedAddressId : ''} onChange={(event) => selectSavedAddress(event.target.value)}><option value="">{c.contact.newAddressOption}</option>{(addressesQuery.data ?? []).map((address) => <option value={address.id} key={address.id}>{c.contact.savedAddressOption(address.label, address.address)}</option>)}</select></label>}
            {isRegisteredCustomer && addressesQuery.isLoading && <p className="booking-address-status" role="status">{c.contact.savedAddressesLoading}</p>}
            {isRegisteredCustomer && addressesQuery.isError && <p className="booking-address-status" role="alert">{c.contact.savedAddressesError}</p>}
            {selectedSavedAddressExists && <p className="saved-location-preview">{c.contact.savedAddressPreview(sharedLocation, addressCity, addressPincode)}</p>}
            {!selectedSavedAddressExists && <div className="booking-manual-location">
              <div className="split-fields"><label className="field">{c.contact.serviceRegion}<select value={region} onChange={(event) => setRegion(event.target.value)}>{c.contact.regions.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label><label className="field">{c.contact.addressLabel}<input value={addressLabel} onChange={(event) => setAddressLabel(event.target.value)} placeholder={c.contact.addressLabelPlaceholder} /></label></div>
              <label className="field">{c.contact.fullAddress}<textarea rows={3} required value={sharedLocation} onBlur={() => activeServiceEntries.forEach((entry) => validateDeliveryAddress(entry.id, sharedLocation))} onChange={(event) => updateSharedLocation(event.target.value)} placeholder={c.contact.fullAddressPlaceholder} /></label>
              <div className="booking-location-tools"><button className="button button-quiet" type="button" title={c.contact.chooseOnMapLabel} onClick={() => setLocationModalOpen(true)}><MapPin size={17} /> <span>{c.contact.chooseOnMap}</span></button><button className="button button-quiet" type="button" aria-label={c.contact.useCurrentLocation} title={c.contact.useCurrentLocation} onClick={() => detectLocation('shared')}><Crosshair size={17} /> <span>{c.contact.useCurrentLocation}</span></button></div>
              {(locationToasts.shared || locationToasts[activeServiceEntries[0]?.id ?? '']) && <p className="booking-location-toast" role="alert">{locationToasts.shared || locationToasts[activeServiceEntries[0]?.id ?? '']}</p>}
              {locationStatus.shared && <p className="booking-address-status" role="status">{locationStatus.shared}</p>}
              {isRegisteredCustomer && <label className="check-line"><input type="checkbox" checked={saveAddressForFuture} onChange={(event) => setSaveAddressForFuture(event.target.checked)} /> {c.contact.saveAddressForFuture}</label>}
              {saveAddressForFuture && <div className="split-fields booking-save-address-fields"><label className="field">{c.contact.city}<input value={addressCity} onChange={(event) => setAddressCity(event.target.value)} required /></label><label className="field">{c.contact.pincode}<input value={addressPincode} onChange={(event) => setAddressPincode(event.target.value.replace(/\D/g, '').slice(0, 12))} inputMode="numeric" maxLength={12} required /></label></div>}
            </div>}
            <div className="guest-verification">
              <p className="eyebrow">{c.verification.eyebrow}</p>
              {isPhoneVerified(phone) ? <p className="verification-success">{c.verification.verifiedShared}</p> : <>
                {user && phoneVerificationQuery.isError && <p className="booking-field-error" role="alert">{c.verification.savedNumberCheckFailed}</p>}
                <p>{c.verification.verifyPrompt}</p>
              </>}
            </div>
          </BookingSection>
          </div>
          <div hidden={stepperForms && detailsStage !== 2}>
          <BookingSection number="03" title={c.sections.slot.title} description={c.sections.slot.description}>
            <div className="split-fields"><label className="field">{c.slot.requiredDate}<input type="date" min={currentDateInputValue()} required value={sharedDate} onChange={(event) => setSharedDate(event.target.value)} /></label><label className="field">{c.slot.preferredTime}<select value={preferredTime} onChange={(event) => setPreferredTime(event.target.value)}>{c.slot.timeSlots.map((slot) => <option key={slot.value} value={slot.value}>{slot.label}</option>)}</select></label></div>
            <label className="field">{c.slot.additionalRequirements}<textarea {...register('notes')} rows={3} placeholder={c.slot.additionalRequirementsPlaceholder} /></label>
          </BookingSection>
          </div>
          {error && <p className="login-error" role="alert">{error}</p>}
          {!stepperForms && <>
            <div className="booking-step-navigation">
              <button className="button button-quiet" type="button" onClick={saveBookingDraft}>{c.submit.saveDraft}</button>
              {draftSaveMessage && <span className="booking-draft-status" role="status">{draftSaveMessage}</span>}
              <button className="button button-primary booking-review-button" type="submit" disabled={!canReviewRequest}>{activeServiceEntries.length > 1 ? c.submit.reviewCombinedButton : c.submit.reviewButton} <ArrowRight size={16} /></button>
            </div>
            {!canReviewRequest && <p className="booking-review-hint" role="status">{c.submit.reviewHint}</p>}
          </>}
          {stepperForms && <div className="booking-step-navigation">
            {detailsStage > 0 && <button className="button button-quiet" type="button" onClick={() => window.history.back()}>Back</button>}
            <button className="button button-quiet" type="button" onClick={saveBookingDraft}>{c.submit.saveDraft}</button>
            {draftSaveMessage && <span className="booking-draft-status" role="status">{draftSaveMessage}</span>}
            <span />
            {detailsStage < 2
              ? <button className="button button-primary" type="button" onClick={() => void nextBookingDetailsStage()}>Next <ArrowRight size={16} /></button>
              : <button className="button button-primary" type="submit" disabled={!canReviewRequest}>{activeServiceEntries.length > 1 ? 'Continue to payment' : 'Continue to payment'} <ArrowRight size={16} /></button>}
          </div>}
        </div>
        <BookingSummary
          items={summaryItems}
          subtotal={subtotal}
          serviceFee={serviceFee}
          gst={gst}
          gstPercentage={gstPercentage}
          gstWaived={gstWaived}
          couponDiscount={couponDiscount}
          total={total}
          schedule={summarySchedule}
          pricingPending={priceBreakdownPending}
          actionLabel={activeServiceEntries.length > 1 ? c.submit.reviewCombinedButton : c.submit.reviewButton}
          actionType="submit"
          actionDisabled={!canReviewRequest}
        />
      </form>
    </div>
    {locationModalOpen && <Suspense fallback={<div className="surface booking-map-loading" role="status">{c.location.loadingMap}</div>}><LocationPickerModal value={sharedCoordinates} addressGeocodingEnabled={featureFlags.data?.address_geocoding_enabled === true} onChange={(point, address) => updateMapLocation('shared', point, address)} onClose={() => setLocationModalOpen(false)} /></Suspense>}
    {phoneVerifyDialogEnabled && phoneVerifyDialogOpen && <PhoneVerifyDialog
      initialPhone={phone || user?.phone}
      allowSkip={user?.phoneVerificationRequired === false}
      onClose={() => setPhoneVerifyDialogOpen(false)}
      onVerified={async (result) => {
        setValue('phone', result.phone, { shouldDirty: true, shouldValidate: true })
        const current = useAuthStore.getState().user
        if (current) setAuthUser({ ...current, phone: result.phone, phoneVerified: true })
        setError(null)
        try {
          const profile = await authApi.me()
          setAuthUser(profile.user)
        } catch (profileError) {
          setError(profileError instanceof Error ? profileError.message : 'Your profile could not be refreshed.')
        }
      }}
    />}
    {bookingCodeDialog && <BookingPhoneCodeDialog
      phone={bookingCodeDialog.phone}
      channel={bookingCodeDialog.channel}
      busy={otpPendingPhone === bookingCodeDialog.phone}
      onClose={() => setBookingCodeDialog(null)}
      onVerify={(otp) => verifyGuestOtp(bookingCodeDialog.phone, otp)}
    />}
  </section>
}
