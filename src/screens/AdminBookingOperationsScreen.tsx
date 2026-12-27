import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, ChevronDown, RefreshCw } from 'lucide-react'
import { adminApi, type AdminBookingNotification, type AdminOrder } from '../api/admin'
import { adminQueryKeys, useAdminBookings, useAdminDispatchSettings, useAdminOrderMutations, useAdminDrivers, useAdminOrdersBoard, useAdminVehicles, useAdminVendors, useUpdateAdminDispatchSettings } from '../hooks/useAdminData'
import { Modal } from '../components/Modal'
import { adminOperationsContent as c } from '../content/admin-operations'
import { useFeatureFlags } from '../hooks/useFeatureFlags'
import { isMultiServiceOrdersEnabled } from '../constants/multiServiceOrders'

type BookingServiceDetail = {
  serviceId?: string
  capacity?: string
  waterType?: string
  tankerCount?: string
  details?: string
  deliveryDate?: string
  location?: string
  latitude?: number
  longitude?: number
}

type BookingRow = AdminOrder & {
  reference?: string
  service_code?: string
  customer_id?: string
  customer_phone_e164?: string
  vendor_id?: string
  vehicle_id?: string
  capacity_litres?: number
  scheduled_for?: string
  address_text?: string
  latitude?: number
  longitude?: number
  access_notes?: string
  cancellation_reason?: string | null
  service_details?: BookingServiceDetail[]
  quoted_amount_paise?: number
  payment_method?: string
  order_group_id?: string | null
  order_group_reference?: string | null
  order_group_size?: number | null
  items?: { id?: string; service_type_id?: string; service_type_name?: string; status?: string; price_paise?: number; amount_paise?: number; service_details?: BookingServiceDetail }[]
  fulfilments?: { id?: string; status?: string; vendor_name?: string; amount_paise?: number; item_ids?: string[] }[]
  created_at?: string
  updated_at?: string
}

const statusOptions = ['pending_vendor', 'vendor_assigned', 'partially_accepted', 'accepted', 'in_progress', 'en_route', 'arrived', 'partially_completed', 'delivered', 'completed'] as const
const multiServiceStatuses = new Set(['partially_accepted', 'in_progress', 'partially_completed', 'completed'])

function formatDate(value?: string) {
  if (!value) return c.common.notProvided
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function formatStatus(value: string) {
  return value.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
}

function serviceLabel(value?: string) {
  return value ? value.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase()) : c.bookings.serviceFallback
}

function bookingArea(value?: string) {
  const parts = value?.split(',').map((part) => part.trim()).filter(Boolean) ?? []
  return parts.length >= 3 ? parts[parts.length - 2] : parts[parts.length - 1] ?? ''
}

function paymentLabel(value?: string) {
  if (value === 'cod') return c.bookings.paymentMethods.cod
  if (value === 'gateway') return c.bookings.paymentMethods.gateway
  if (value === 'wallet') return c.bookings.paymentMethods.wallet
  return value || c.common.notProvided
}

export function AdminBookingOperationsScreen({ onNotice }: { onNotice: (message: string) => void }) {
  const query = useAdminBookings()
  const linkedBookingId = useMemo(() => {
    const params = new URLSearchParams(window.location.search)
    return params.get('panel') === 'booking' ? params.get('bookingId') : null
  }, [])
  const linkedBookingQuery = useQuery({
    queryKey: ['admin', 'booking-link', linkedBookingId],
    queryFn: () => adminApi.booking(linkedBookingId!),
    enabled: Boolean(linkedBookingId),
    retry: false,
  })
  const featureFlags = useFeatureFlags()
  const multiServiceOrdersEnabled = isMultiServiceOrdersEnabled(featureFlags.data?.multi_service_orders_enabled)
  const boardQuery = useAdminOrdersBoard(featureFlags.data?.order_tracking_board_enabled === true)
  const multiServiceOrdersQuery = useQuery({
    queryKey: ['admin', 'multi-service-orders'],
    queryFn: adminApi.multiServiceOrders,
    enabled: multiServiceOrdersEnabled,
    staleTime: 30_000,
  })
  const mutations = useAdminOrderMutations()
  const dispatchSettingsQuery = useAdminDispatchSettings()
  const updateDispatchSettings = useUpdateAdminDispatchSettings()
  const vendorsQuery = useAdminVendors()
  const vehiclesQuery = useAdminVehicles()
  const driversQuery = useAdminDrivers()
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState<string | null>(null)
  const [manualSelectedBooking, setSelectedBooking] = useState<BookingRow | null>(null)
  const [linkedBookingDismissed, setLinkedBookingDismissed] = useState(false)
  const selectedBooking = manualSelectedBooking
    ?? (linkedBookingDismissed ? null : (linkedBookingQuery.data as BookingRow | undefined) ?? null)
  const bookingNotificationsQuery = useQuery({
    queryKey: ['admin', 'booking-notifications', selectedBooking?.id],
    queryFn: () => selectedBooking
      ? adminApi.bookingNotifications(selectedBooking.id)
      : Promise.resolve([] as AdminBookingNotification[]),
    enabled: Boolean(selectedBooking),
  })
  const resendBookingNotification = useMutation({
    mutationFn: ({ bookingId, notificationId }: { bookingId: string; notificationId: string }) =>
      adminApi.resendBookingNotification(bookingId, notificationId),
    onSuccess: () => {
      void bookingNotificationsQuery.refetch()
      onNotice('Notification queued for resend.')
    },
    onError: (error) =>
      onNotice(error instanceof Error ? error.message : 'Notification could not be resent.'),
  })
  const [assigningBooking, setAssigningBooking] = useState<BookingRow | null>(null)
  const [vendorId, setVendorId] = useState('')
  const [vehicleId, setVehicleId] = useState('')
  const [driverId, setDriverId] = useState('')
  const [reason, setReason] = useState('')
  const [filter, setFilter] = useState('all')
  const [sort, setSort] = useState<'recent' | 'status' | 'amount'>('recent')
  const [page, setPage] = useState(1)
  const [boardVendorId, setBoardVendorId] = useState('all')
  const [boardArea, setBoardArea] = useState('all')
  const [boardDate, setBoardDate] = useState('')
  const [fulfilmentAction, setFulfilmentAction] = useState<{ id: string; kind: 'complete' | 'reassign'; reference: string } | null>(null)
  const [fulfilmentVendorId, setFulfilmentVendorId] = useState('')
  const [fulfilmentReason, setFulfilmentReason] = useState('')
  const multiServiceAction = useMutation({
    mutationFn: async () => {
      if (!fulfilmentAction || fulfilmentReason.trim().length < 5) throw new Error('Enter an audit reason of at least five characters.')
      return fulfilmentAction.kind === 'complete'
        ? adminApi.completeMultiServiceFulfilment(fulfilmentAction.id, fulfilmentReason.trim())
        : adminApi.reassignMultiServiceFulfilment(fulfilmentAction.id, fulfilmentVendorId, fulfilmentReason.trim())
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'multi-service-orders'] })
      void queryClient.invalidateQueries({ queryKey: adminQueryKeys.orders })
      setFulfilmentAction(null)
      setFulfilmentReason('')
      setFulfilmentVendorId('')
      onNotice('Fulfilment updated.')
    },
    onError: (error) => onNotice(error instanceof Error ? error.message : 'Fulfilment update failed.'),
  })

  const filteredRows = useMemo(() => ((query.data ?? []) as BookingRow[]).filter((booking) => filter === 'all' || booking.status === filter), [filter, query.data])
  const boardRows = (boardQuery.data ?? query.data ?? []) as BookingRow[]
  const boardAreas = [...new Set(boardRows.map((booking) => bookingArea(booking.address_text)).filter(Boolean))].sort()
  const filteredBoardRows = boardRows.filter((booking) =>
    (boardVendorId === 'all' || booking.vendor_id === boardVendorId)
    && (boardArea === 'all' || bookingArea(booking.address_text) === boardArea)
    && (!boardDate || booking.scheduled_for?.slice(0, 10) === boardDate),
  )
  const selectedTasks = selectedBooking?.order_group_id
    ? boardRows.filter((booking) => booking.order_group_id === selectedBooking.order_group_id)
    : selectedBooking ? [selectedBooking] : []
  const selectedCancelBooking = selected
    ? boardRows.find((booking) => booking.id === selected)
    : undefined
  const sortedRows = useMemo(() => [...filteredRows].sort((first, second) => {
    if (sort === 'status') return first.status.localeCompare(second.status)
    if (sort === 'amount') return (second.quoted_amount_paise ?? second.amount * 100) - (first.quoted_amount_paise ?? first.amount * 100)
    return (second.created_at ?? second.scheduled_for ?? '').localeCompare(first.created_at ?? first.scheduled_for ?? '')
  }), [filteredRows, sort])
  const pageSize = 10
  const pageCount = Math.max(1, Math.ceil(sortedRows.length / pageSize))
  const currentPage = Math.min(page, pageCount)
  const visibleRows = sortedRows.slice((currentPage - 1) * pageSize, currentPage * pageSize)
  const vendors = (vendorsQuery.data ?? []) as Array<{ id: string; business_name?: string; name?: string; verification?: string; is_online?: boolean }>
  const vehicles = (vehiclesQuery.data ?? []) as Array<{ id: string; vendor_id?: string; registration_number?: string; capacity_litres?: number; is_active?: boolean; verification?: string }>
  const drivers = (driversQuery.data ?? []) as Array<{ id: string; vendor_id?: string; name?: string; mobile_e164?: string; is_active?: boolean; verification?: string }>
  const availableVehicles = vehicles.filter((vehicle) => vehicle.vendor_id === vendorId && vehicle.is_active && vehicle.verification === 'approved')
  const availableDrivers = drivers.filter((driver) => driver.vendor_id === vendorId && driver.is_active && driver.verification === 'approved')
  const assignOrder = useMutation({
    mutationFn: () => {
      if (!assigningBooking || !vendorId) throw new Error(c.bookings.errors.selectVendor)
      return adminApi.assignOrder(assigningBooking.id, { vendorId, vehicleId: vehicleId || undefined, driverId: driverId || undefined })
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: adminQueryKeys.orders })
      setAssigningBooking(null)
      setVendorId('')
      setVehicleId('')
      setDriverId('')
      onNotice(c.bookings.notices.assigned)
    },
    onError: (error) => onNotice(error instanceof Error ? error.message : c.bookings.notices.assignFailed),
  })

  if (query.isLoading) return <section className="admin-view-panel" role="status"><h2>{c.bookings.loading}</h2></section>
  if (query.isError) return <section className="admin-view-panel"><h2>{c.bookings.unavailable}</h2><p role="alert">{query.error instanceof Error ? query.error.message : c.common.apiRequestFailed}</p><button className="button button-primary" onClick={() => query.refetch()}>{c.common.retry}</button></section>

  function cancel() {
    if (!selected || reason.trim().length < 2) return
    mutations.cancel.mutate({ id: selected, reason }, {
      onSuccess: () => { setSelected(null); setReason(''); onNotice(c.bookings.notices.cancelled) },
      onError: () => onNotice(c.bookings.notices.cancelFailed),
    })
  }

  return <>
    {linkedBookingQuery.isLoading && <p role="status">Loading the linked booking…</p>}
    {linkedBookingQuery.isError && <p role="alert">The booking linked from this notification could not be opened.</p>}
    {multiServiceOrdersEnabled && <section className="admin-view-panel" aria-label="Multi-service orders">
      <div className="view-panel-heading"><div><p className="eyebrow">{c.bookings.eyebrow}</p><h2>Multi-service orders</h2></div><button className="button button-quiet" onClick={() => void multiServiceOrdersQuery.refetch()} disabled={multiServiceOrdersQuery.isFetching}>{c.common.refresh}</button></div>
      {multiServiceOrdersQuery.isLoading && <p role="status">Loading multi-service orders…</p>}
      {multiServiceOrdersQuery.isError && <p role="alert">Multi-service orders could not be loaded.</p>}
      {multiServiceOrdersQuery.data?.map((order) => {
        const fulfilments = Array.isArray(order.order_fulfilments) ? order.order_fulfilments as Array<{ id: string; status: string; reference?: string; vendor_id?: string }> : []
        const items = Array.isArray(order.order_items) ? order.order_items as Array<{ id: string; status: string; service_types?: { name?: string; code?: string } }> : []
        return <article className="admin-order-card" key={String(order.id)}>
          <strong>{String(order.reference ?? order.id)}</strong>
          <p>{formatStatus(String(order.status ?? 'pending_vendor'))} · ₹{(Number(order.total_paise ?? 0) / 100).toLocaleString('en-IN')}</p>
          <ul>{items.map((item) => <li key={item.id}>{item.service_types?.name ?? item.service_types?.code ?? 'Service'} · {formatStatus(item.status)}</li>)}</ul>
          {fulfilments.map((fulfilment) => <div className="action-row" key={fulfilment.id}>
            <span>{fulfilment.reference ?? fulfilment.id} · {formatStatus(fulfilment.status)}</span>
            {['pending_vendor', 'offered', 'accepted'].includes(fulfilment.status) && <button className="button button-quiet" type="button" onClick={() => {
              setFulfilmentAction({ id: fulfilment.id, kind: 'reassign', reference: String(order.reference ?? order.id) })
              setFulfilmentReason('')
              setFulfilmentVendorId('')
            }}>Reassign vendor</button>}
            {['accepted', 'en_route', 'arrived'].includes(fulfilment.status) && <button className="button button-quiet" type="button" onClick={() => {
              setFulfilmentAction({ id: fulfilment.id, kind: 'complete', reference: String(order.reference ?? order.id) })
              setFulfilmentReason('')
            }}>Mark complete</button>}
          </div>)}
        </article>
      })}
    </section>}
    {!dispatchSettingsQuery.isLoading && dispatchSettingsQuery.isError && <section className="admin-view-panel" role="alert"><h2>{c.bookings.dispatchMode.unavailable}</h2><button className="button button-quiet" onClick={() => void dispatchSettingsQuery.refetch()}>{c.common.retry}</button></section>}
    {dispatchSettingsQuery.isLoading && <section className="admin-view-panel" role="status"><p>{c.bookings.dispatchMode.loading}</p></section>}
    {dispatchSettingsQuery.data && <section className="admin-view-panel" aria-label={c.bookings.dispatchMode.title}><div className="view-panel-heading"><div><p className="eyebrow">{c.bookings.dispatchMode.title}</p></div><label><input type="checkbox" checked={dispatchSettingsQuery.data.manualAssignmentModeEnabled} disabled={updateDispatchSettings.isPending} onChange={(event) => updateDispatchSettings.mutate({ manualAssignmentModeEnabled: event.target.checked }, { onSuccess: (settings) => onNotice(settings.manualAssignmentModeEnabled ? c.bookings.notices.dispatchModeEnabled : c.bookings.notices.dispatchModeDisabled), onError: () => onNotice(c.bookings.notices.dispatchModeFailed) })} /> {c.bookings.dispatchMode.manualLabel}</label></div><p>{dispatchSettingsQuery.data.manualAssignmentModeEnabled ? c.bookings.dispatchMode.manualEnabled : c.bookings.dispatchMode.automaticEnabled}</p></section>}
    {featureFlags.data?.order_tracking_board_enabled && <section className="admin-view-panel order-tracking-board" aria-label="Orders grouped by status">
      <div className="view-panel-heading"><div><p className="eyebrow">{c.bookings.eyebrow}</p><h2>Order tracking board</h2></div></div>
      <div className="booking-table-tools">
        <label>Vendor<select value={boardVendorId} onChange={(event) => setBoardVendorId(event.target.value)}><option value="all">All vendors</option>{vendors.map((vendor) => <option key={vendor.id} value={vendor.id}>{vendor.business_name ?? vendor.name ?? vendor.id}</option>)}</select></label>
        <label>Area<select value={boardArea} onChange={(event) => setBoardArea(event.target.value)}><option value="all">All areas</option>{boardAreas.map((area) => <option key={area} value={area}>{area}</option>)}</select></label>
        <label>Date<input type="date" value={boardDate} onChange={(event) => setBoardDate(event.target.value)} /></label>
      </div>
      {boardQuery.isError && <p role="alert">The full order board could not be loaded.</p>}
      <div className="order-tracking-columns">{['pending_vendor', 'vendor_assigned', 'accepted', 'en_route', 'arrived', 'delivered', 'cancelled'].map((status) => {
        const statusRows = filteredBoardRows.filter((booking) => booking.status === status)
        return <section className="order-tracking-column" key={status}><h3>{formatStatus(status)} <span>{statusRows.length}</span></h3>{statusRows.map((booking) => <button className="order-tracking-card" key={booking.id} type="button" onClick={() => setSelectedBooking(booking)}><strong>{booking.reference || 'Booking reference unavailable'}</strong><span>{booking.service || serviceLabel(booking.service_code)}</span><small>{booking.address_text || booking.location || c.common.notProvided}</small></button>)}</section>
      })}</div>
    </section>}
    <section className="admin-view-panel customer-bookings-table-panel">
      <div className="view-panel-heading admin-bookings-heading">
        <div><p className="eyebrow">{c.bookings.eyebrow}</p><h2>{c.bookings.title}</h2></div>
        <button className="button button-quiet" onClick={() => query.refetch()} disabled={query.isFetching}><RefreshCw size={14} /> {c.common.refresh}</button>
        <div className="booking-table-tools">
          <label>{c.bookings.filter}<select value={filter} onChange={(event) => { setFilter(event.target.value); setPage(1) }}><option value="all">{c.bookings.allStatuses}</option>{statusOptions.filter((value) => multiServiceOrdersEnabled || !multiServiceStatuses.has(value)).map((value) => <option value={value} key={value}>{c.bookings.statusLabels[value as keyof typeof c.bookings.statusLabels] ?? formatStatus(value)}</option>)}<option value="cancelled">{c.bookings.statusLabels.cancelled}</option></select></label>
          <label>{c.bookings.sort}<select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}><option value="recent">{c.bookings.sortOptions.recent}</option><option value="status">{c.bookings.sortOptions.status}</option><option value="amount">{c.bookings.sortOptions.amount}</option></select></label>
        </div>
      </div>
      <div className="customer-booking-table-wrap">
        <table className="customer-booking-table admin-booking-table">
          <thead><tr><th scope="col">{c.bookings.tableHeaders.booking}</th><th scope="col">{c.bookings.tableHeaders.service}</th><th scope="col">{c.bookings.tableHeaders.location}</th><th scope="col">{c.bookings.tableHeaders.status}</th><th scope="col">{c.bookings.tableHeaders.amount}</th></tr></thead>
          <tbody>{visibleRows.map((booking) => {
            const id = booking.reference || 'Booking reference unavailable'
            const amount = booking.quoted_amount_paise !== undefined ? booking.quoted_amount_paise / 100 : booking.amount
            const service = booking.service || serviceLabel(booking.service_code)
            const location = booking.address_text || booking.location || c.common.notProvided
            return <tr key={booking.id}>
              <td><button className="admin-booking-id" type="button" onClick={() => setSelectedBooking(booking)}>{id}</button>{booking.order_group_size && booking.order_group_size > 1 && <small className="customer-booking-group-label">{booking.order_group_reference} · {booking.order_group_size} tasks in this order</small>}</td>
              <td>{service}</td>
              <td className="admin-booking-location">{location}</td>
              <td><label className="admin-booking-status-control"><select className={`status-tag admin-booking-status ${booking.status === 'delivered' ? '' : booking.status === 'cancelled' ? 'inactive' : 'pending'}`} aria-label={c.bookings.rows.actionsFor(id)} value={booking.status} onChange={(event) => { if (event.target.value === '__assign__') { setAssigningBooking(booking); setVendorId(''); setVehicleId(''); setDriverId('') } else if (event.target.value === '__cancel__') { setSelected(booking.id); setReason('') } }} disabled={(assignOrder.isPending && assigningBooking?.id === booking.id) || (mutations.cancel.isPending && selected === booking.id) || booking.status === 'cancelled' || booking.status === 'delivered'}><option value={booking.status}>{formatStatus(booking.status)}</option>{booking.status === 'pending_vendor' && <option value="__assign__">{c.bookings.rows.assignVendor}</option>}<option value="__cancel__">{c.bookings.rows.cancelOrder}</option></select><ChevronDown size={12} aria-hidden="true" /></label></td>
              <td>₹{(amount ?? 0).toLocaleString('en-IN')}</td>
            </tr>
          })}</tbody>
        </table>
        {!sortedRows.length && <div className="admin-empty-state"><p>{c.bookings.rows.noMatch}</p></div>}
      </div>
      <div className="booking-table-pagination">
        <span>{sortedRows.length ? c.bookings.rows.showing((currentPage - 1) * pageSize + 1, Math.min(currentPage * pageSize, sortedRows.length), sortedRows.length) : c.bookings.rows.noneToDisplay}</span>
        <div><button className="button button-quiet" disabled={currentPage <= 1} onClick={() => setPage((value) => value - 1)}>{c.bookings.rows.previous}</button><button className="button button-quiet" disabled={currentPage >= pageCount} onClick={() => setPage((value) => value + 1)}>{c.bookings.rows.next}</button></div>
      </div>
    </section>
    {assigningBooking && <Modal title={c.bookings.assign.modalTitle(assigningBooking.reference || 'Booking reference unavailable')} onClose={() => setAssigningBooking(null)}>
      {vendorsQuery.isLoading || vehiclesQuery.isLoading || driversQuery.isLoading
        ? <p>{c.bookings.assign.loadingOptions}</p>
        : vendorsQuery.isError || vehiclesQuery.isError || driversQuery.isError
          ? <div className="modal-form"><p role="alert">{c.bookings.assign.optionsError}</p><button className="button button-quiet" type="button" onClick={() => { void vendorsQuery.refetch(); void vehiclesQuery.refetch(); void driversQuery.refetch() }}>{c.common.retry}</button></div>
          : <form className="modal-form" onSubmit={(event) => { event.preventDefault(); assignOrder.mutate() }}>
            <label>{c.bookings.assign.vendor}<select required value={vendorId} onChange={(event) => { setVendorId(event.target.value); setVehicleId(''); setDriverId('') }}><option value="" disabled>{c.bookings.assign.selectVendor}</option>{vendors.filter((vendor) => vendor.verification === 'approved').map((vendor) => <option key={vendor.id} value={vendor.id}>{vendor.business_name ?? vendor.name ?? vendor.id}</option>)}</select></label>
            <label>{c.bookings.assign.fleetVehicle}<select required value={vehicleId} onChange={(event) => setVehicleId(event.target.value)} disabled={!vendorId}><option value="" disabled>{c.bookings.assign.selectVehicle}</option>{availableVehicles.map((vehicle) => <option key={vehicle.id} value={vehicle.id}>{vehicle.registration_number ?? vehicle.id}{vehicle.capacity_litres ? c.bookings.assign.vehicleOption(vehicle.capacity_litres.toLocaleString('en-IN')) : ''}</option>)}</select></label>
            <label>{c.bookings.assign.driver}<select required value={driverId} onChange={(event) => setDriverId(event.target.value)} disabled={!vendorId}><option value="" disabled>{c.bookings.assign.selectDriver}</option>{availableDrivers.map((driver) => <option key={driver.id} value={driver.id}>{driver.name ?? driver.id}{driver.mobile_e164 ? c.bookings.assign.driverOption(driver.mobile_e164) : ''}</option>)}</select></label>
            <div className="admin-cancel-dialog"><p>{c.bookings.assign.hint}</p><div><button className="button button-quiet" type="button" onClick={() => setAssigningBooking(null)}>{c.bookings.assign.keepUnassigned}</button><button className="button button-primary" type="submit" disabled={!vendorId || !vehicleId || !driverId || assignOrder.isPending}>{assignOrder.isPending ? c.bookings.assign.assigning : c.bookings.assign.confirm}</button></div></div>
          </form>}
    </Modal>}
    {selectedBooking && <Modal title={c.bookings.details.modalTitle(selectedBooking.reference || 'Booking reference unavailable')} onClose={() => { setSelectedBooking(null); setLinkedBookingDismissed(true) }}>
      <div className="customer-booking-details">
        {selectedBooking.order_group_size && selectedBooking.order_group_size > 1 && <section>
          <h3>{selectedBooking.order_group_reference} · {selectedBooking.order_group_size} tasks in this order</h3>
          <ul>{selectedTasks.map((task) => <li key={task.id}><strong>{task.reference || 'Booking reference unavailable'}</strong><span>{serviceLabel(task.service_code)} · {formatStatus(task.status)} · ₹{((task.quoted_amount_paise ?? task.amount * 100) / 100).toLocaleString('en-IN')}</span></li>)}</ul>
        </section>}
        <div className="customer-booking-detail-grid">
          <div><span>{c.bookings.details.status}</span><strong>{formatStatus(selectedBooking.status)}</strong></div>
          <div><span>{c.bookings.details.total}</span><strong>₹{((selectedBooking.quoted_amount_paise ?? selectedBooking.amount * 100) / 100).toLocaleString('en-IN')}</strong></div>
          <div><span>{c.bookings.details.bookingId}</span><strong>{selectedBooking.reference || c.common.notProvided}</strong></div>
          <div><span>{c.bookings.details.preferredDelivery}</span><strong>{formatDate(selectedBooking.scheduled_for)}</strong></div>
          <div><span>{c.bookings.details.paymentMethod}</span><strong>{paymentLabel(selectedBooking.payment_method)}</strong></div>
          <div><span>{c.bookings.details.customerPhone}</span><strong>{selectedBooking.customer_phone_e164 || c.common.notProvided}</strong></div>
          <div><span>{c.bookings.details.customerId}</span><strong>{selectedBooking.customer_id || c.common.notProvided}</strong></div>
          <div><span>{c.bookings.details.vendorId}</span><strong>{selectedBooking.vendor_id || c.common.notAssigned}</strong></div>
          <div><span>{c.bookings.details.vehicleId}</span><strong>{selectedBooking.vehicle_id || c.common.notAssigned}</strong></div>
          <div><span>{c.bookings.details.capacity}</span><strong>{selectedBooking.capacity_litres ? c.bookings.details.capacityValue(selectedBooking.capacity_litres.toLocaleString('en-IN')) : c.common.notProvided}</strong></div>
          <div><span>{c.bookings.details.created}</span><strong>{formatDate(selectedBooking.created_at)}</strong></div>
          <div><span>{c.bookings.details.lastUpdated}</span><strong>{formatDate(selectedBooking.updated_at)}</strong></div>
          <div><span>{c.bookings.details.latitude}</span><strong>{selectedBooking.latitude ?? c.common.notProvided}</strong></div>
          <div><span>{c.bookings.details.longitude}</span><strong>{selectedBooking.longitude ?? c.common.notProvided}</strong></div>
          <div><span>{c.bookings.details.deliveryLocation}</span><strong>{selectedBooking.address_text || selectedBooking.location || c.common.notProvided}</strong></div>
        </div>
        {selectedBooking.cancellation_reason && <section><h3>{c.bookings.details.cancellationReason}</h3><p>{selectedBooking.cancellation_reason}</p></section>}
        {multiServiceOrdersEnabled && selectedBooking.items?.length
          ? <section><h3>Order items</h3><ul>{selectedBooking.items.map((item, index) => <li key={item.id ?? index}>
            <strong>{serviceLabel(item.service_type_name || item.service_type_id || item.service_details?.serviceId)}</strong>
            <span> · {formatStatus(item.status || 'pending')}</span>
            {item.service_details?.capacity && <p>{item.service_details.capacity}</p>}
            {item.service_details?.details && <p>{item.service_details.details}</p>}
            {(item.price_paise ?? item.amount_paise) !== undefined && <p>₹{(((item.price_paise ?? item.amount_paise) ?? 0) / 100).toLocaleString('en-IN')}</p>}
          </li>)}</ul></section>
          : <section><h3>{c.bookings.details.serviceDetails}</h3>{selectedBooking.service_details?.length
          ? <ul>{selectedBooking.service_details.map((service, index) => <li key={`${service.serviceId ?? 'service'}-${index}`}>
            <strong>{serviceLabel(service.serviceId || selectedBooking.service_code)}</strong>
            {service.capacity && <span>{c.common.separator}{service.capacity}</span>}
            {service.waterType && <p>{c.bookings.details.waterType(service.waterType)}</p>}
            {service.tankerCount && <p>{c.bookings.details.tankerCount(service.tankerCount)}</p>}
            {service.deliveryDate && <p>{c.bookings.details.preferredDate(formatDate(service.deliveryDate))}</p>}
            {service.location && <p>{c.bookings.details.serviceLocation(service.location)}</p>}
            {service.latitude !== undefined && service.longitude !== undefined && <p>{c.bookings.details.coordinates(service.latitude, service.longitude)}</p>}
            <p>{service.details || c.bookings.details.noAdditionalServiceDetails}</p>
          </li>)}</ul>
          : <p>{c.bookings.details.noServiceDetails}</p>}</section>}
        {multiServiceOrdersEnabled && selectedBooking.fulfilments?.length ? <section>
          <h3>Fulfilments</h3><ul>{selectedBooking.fulfilments.map((fulfilment, index) => <li key={fulfilment.id ?? index}>
            <strong>{formatStatus(fulfilment.status || 'pending_vendor')}</strong>
            {fulfilment.vendor_name && <span> · {fulfilment.vendor_name}</span>}
            <p>{fulfilment.item_ids?.length ?? 0} services{fulfilment.amount_paise !== undefined ? ` · ₹${(fulfilment.amount_paise / 100).toLocaleString('en-IN')}` : ''}</p>
          </li>)}</ul>
        </section> : null}
        <section>
          <h3>Admin notifications</h3>
          {bookingNotificationsQuery.isLoading && <p>Loading notification status…</p>}
          {bookingNotificationsQuery.isError && <p role="alert">Notification status could not be loaded.</p>}
          {!bookingNotificationsQuery.isLoading && !bookingNotificationsQuery.isError && (
            bookingNotificationsQuery.data?.length
              ? <div className="booking-notification-list">
                  {bookingNotificationsQuery.data.map((notification) => {
                    const failed = notification.status === 'failed' || notification.status === 'permanent_failed'
                    const statusLabel = formatStatus(notification.status)
                    return <div className="booking-notification-row" key={notification.id}>
                      <div>
                        <strong>{formatStatus(notification.event_type.replace('booking.', ''))} · {notification.channel === 'email' ? 'Email' : 'WhatsApp'}</strong>
                        <small>{statusLabel}{notification.provider_status ? ` · ${formatStatus(notification.provider_status)}` : ''} · {notification.attempts} attempt(s) · {notification.recipient_label}</small>
                        {notification.last_error && <small role="alert">{notification.last_error}</small>}
                      </div>
                      {failed && <button
                        className="button button-quiet"
                        type="button"
                        disabled={resendBookingNotification.isPending}
                        onClick={() => resendBookingNotification.mutate({
                          bookingId: selectedBooking.id,
                          notificationId: notification.id,
                        })}
                      >Resend</button>}
                    </div>
                  })}
                </div>
              : <p>No admin notifications queued yet.</p>
          )}
        </section>
        <section><h3>{c.bookings.details.deliveryAccessNotes}</h3><p>{selectedBooking.access_notes || c.bookings.details.noAccessNotes}</p></section>
      </div>
    </Modal>}
    {selected && <Modal title={c.bookings.cancel.modalTitle(selectedCancelBooking?.reference || 'Booking reference unavailable')} onClose={() => { setSelected(null); setReason('') }}>
      <div className="modal-form admin-cancel-dialog">
        <p>{c.bookings.cancel.confirmText}</p>
        <label>{c.bookings.cancel.reasonLabel}<textarea value={reason} onChange={(event) => setReason(event.target.value)} rows={3} placeholder={c.bookings.cancel.reasonPlaceholder} /></label>
        <div><button className="button button-quiet" onClick={() => { setSelected(null); setReason('') }}>{c.bookings.cancel.keepBooking}</button><button className="button button-primary" disabled={mutations.cancel.isPending || reason.trim().length < 2} onClick={cancel}><CheckCircle2 size={14} /> {c.bookings.cancel.confirm}</button></div>
      </div>
    </Modal>}
    {fulfilmentAction && <Modal title={`${fulfilmentAction.kind === 'complete' ? 'Complete' : 'Reassign'} fulfilment · ${fulfilmentAction.reference}`} onClose={() => setFulfilmentAction(null)}>
      <form className="modal-form" onSubmit={(event) => { event.preventDefault(); multiServiceAction.mutate() }}>
        {fulfilmentAction.kind === 'reassign' && <label>Approved vendor<select required value={fulfilmentVendorId} onChange={(event) => setFulfilmentVendorId(event.target.value)}><option value="" disabled>Select vendor</option>{vendors.filter((vendor) => vendor.verification === 'approved' && vendor.is_online).map((vendor) => <option value={vendor.id} key={vendor.id}>{vendor.business_name ?? vendor.name ?? vendor.id}</option>)}</select></label>}
        <label>Audit reason<textarea required minLength={5} maxLength={500} value={fulfilmentReason} onChange={(event) => setFulfilmentReason(event.target.value)} rows={3} /></label>
        <button className="button button-primary" type="submit" disabled={multiServiceAction.isPending || fulfilmentReason.trim().length < 5 || (fulfilmentAction.kind === 'reassign' && !fulfilmentVendorId)}>{multiServiceAction.isPending ? 'Saving…' : 'Confirm'}</button>
      </form>
    </Modal>}
  </>
}
