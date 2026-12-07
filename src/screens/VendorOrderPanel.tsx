import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Check, ClipboardList, MapPin, ShieldCheck, Truck, UserRound } from 'lucide-react'
import { demoDataEnabled } from '../constants/demo'
import { Modal } from '../components/Modal'
import { useVendorDeliveryVerification, useVendorDrivers, useVendorLocation, useVendorOrderMutation, useVendorOrders, useVendorVehicles } from '../hooks/useVendorData'
import { useFileUpload } from '../hooks/useFrontendFeatures'
import { vendorContent as c } from '../content/vendor'
import { useVendorOrderRequestStore } from '../stores/vendorOrderRequestStore'
import { dismissNotice } from '../utils/notify'
import { useFeatureFlags } from '../hooks/useFeatureFlags'
import { isMultiServiceOrdersEnabled } from '../constants/multiServiceOrders'
import { MultiServiceVendorPanel } from '../components/vendor/MultiServiceVendorPanel'
import { uploadMimeTypes, validateAndPrepareFiles } from '../utils/fileUploads'

type OrderStatus = 'Available' | 'Assigned' | 'Accepted' | 'En route' | 'Arrived' | 'Delivered' | 'Rejected' | 'Unavailable'
type VendorOrderLine = { id: string; serviceId?: string; serviceName?: string; service_type_id?: string; service_type_name?: string; service_type?: { name?: string }; status?: string; amountPaise?: number; price_paise?: number; details?: Record<string, unknown>; service_details?: Record<string, unknown> }
type VendorOrder = { id: string; reference?: string; orderGroupReference?: string; orderGroupSize?: number; service: string; serviceDetails?: { service: string; capacity?: string; waterType?: string; tankerCount?: string; details?: string; deliveryDate?: string; location?: string }[]; items?: VendorOrderLine[]; orderItems?: VendorOrderLine[]; fulfilments?: { id: string; status?: string; item_ids?: string[]; vendor_name?: string }[]; offerId?: string; fulfilmentId?: string; itemIds?: string[]; location: string; distance?: number | null; amount: string; status: OrderStatus; statusMessage?: string; vehicle?: string; driver?: string }
type Props = { onNotice: (message: string) => void }
const demoOrders: VendorOrder[] = demoDataEnabled ? [...c.orders.demo.orders] : []
const demoVehicles = [...c.orders.demo.vehicles]
const demoDrivers = [...c.orders.demo.drivers]
const nextStatus: Partial<Record<OrderStatus, OrderStatus>> = { Accepted: 'En route', 'En route': 'Arrived', Arrived: 'Delivered' }

export default function VendorOrderPanel({ onNotice }: Props) {
  const [orders, setOrders] = useState(demoOrders)
  const ordersQuery = useVendorOrders()
  const featureFlags = useFeatureFlags()
  const multiServiceOrdersEnabled = isMultiServiceOrdersEnabled(featureFlags.data?.multi_service_orders_enabled)
  const vehiclesQuery = useVendorVehicles()
  const driversQuery = useVendorDrivers()
  const orderMutation = useVendorOrderMutation()
  const deliveryVerification = useVendorDeliveryVerification()
  const proofUpload = useFileUpload()
  const [radius, setRadius] = useState('25')
  const [selected, setSelected] = useState<VendorOrder | null>(null)
  const [dialog, setDialog] = useState<'assignment' | 'delivery' | null>(null)
  const [deliveryError, setDeliveryError] = useState<string | null>(null)
  const [offline, setOffline] = useState(!navigator.onLine)
  const orderRequest = useVendorOrderRequestStore((state) => state.request)
  const clearOrderRequest = useVendorOrderRequestStore((state) => state.clearRequest)
  const activeTrackingOrderId = orders.find((order) => order.status === 'En route')?.id ?? null
  useVendorLocation(activeTrackingOrderId)
  const filtered = useMemo(() => orders.filter((order) => (typeof order.distance !== 'number' || order.distance <= Number(radius)) && order.status !== 'Rejected'), [orders, radius])
  const vehicleRecords = demoDataEnabled ? demoVehicles : (vehiclesQuery.data ?? []).filter((vehicle) => vehicle.is_active && vehicle.verification === 'approved').map((vehicle) => ({ id: vehicle.id, label: `${vehicle.registration_number} · ${Math.round((vehicle.capacity_litres ?? 0) / 1000)} KL` }))
  const driverRecords = demoDataEnabled ? demoDrivers : (driversQuery.data ?? []).filter((driver) => driver.is_active && driver.verification === 'approved').map((driver) => ({ id: driver.id, label: driver.name }))
  const vehicles = vehicleRecords.map((vehicle) => vehicle.label)
  const drivers = driverRecords.map((driver) => driver.label)
  useEffect(() => {
    if (!ordersQuery.data) return
    const sync = window.setTimeout(() => setOrders(ordersQuery.data as VendorOrder[]), 0)
    return () => window.clearTimeout(sync)
  }, [ordersQuery.data])
  // A new-order toast asks for an action on one order. It waits until the list has loaded, then acts only if the order is still available.
  // The effect must set dialog state once the list arrives, so the set-state rule is disabled for this block only.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!orderRequest || orders.length === 0) return
    clearOrderRequest()
    const order = orders.find((item) => item.id === orderRequest.orderId)
    if (!order || order.status !== 'Available') return
    if (orderRequest.intent === 'reject') reject(order)
    else { setSelected(order); setDialog('assignment') }
    // reject is rebuilt each render, but the effect only acts on a pending request, so it is left out on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderRequest, orders, clearOrderRequest])
  /* eslint-enable react-hooks/set-state-in-effect */
  function updateOrder(id: string, update: Partial<VendorOrder>) { setOrders((items) => items.map((order) => order.id === id ? { ...order, ...update } : order)) }
  function mutateOrder(order: VendorOrder, update: Partial<VendorOrder>, payload: Parameters<typeof orderMutation.mutate>[0], success: string) { const reference = order.reference ?? 'Booking reference unavailable'; updateOrder(order.id, update); orderMutation.mutate(payload, { onSuccess: () => { dismissNotice(`offer:${order.id}`); onNotice(success) }, onError: () => { updateOrder(order.id, order); onNotice(c.orders.messages.updateFailed(reference)) } }) }
  function accept(order: VendorOrder) { mutateOrder(order, { status: 'Accepted' }, { orderId: order.id, action: 'accept', status: 'Accepted' }, c.orders.messages.accepted(order.reference ?? 'Booking reference unavailable')) }
  function reject(order: VendorOrder) { const reference = order.reference ?? 'Booking reference unavailable'; const reason = window.prompt(c.orders.messages.rejectReasonPrompt(reference))?.trim(); if (!reason) return; mutateOrder(order, { status: 'Rejected' }, { orderId: order.id, action: 'reject', status: 'Rejected', reason }, c.orders.messages.rejected(reference)) }
  function advance(order: VendorOrder) { const status = nextStatus[order.status]; if (status) mutateOrder(order, { status }, { orderId: order.id, action: 'status', status }, c.orders.messages.marked(order.reference ?? 'Booking reference unavailable', status)) }
  function assign(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (!selected) return; const values = new FormData(event.currentTarget); const vehicle = String(values.get('vehicle')); const driver = String(values.get('driver')); const vehicleId = vehicleRecords.find((item) => item.label === vehicle)?.id; const driverId = driverRecords.find((item) => item.label === driver)?.id; if (!vehicleId || !driverId || !vehicle || !driver) return; const previous = selected; const reference = selected.reference ?? 'Booking reference unavailable'; updateOrder(selected.id, { status: 'Accepted', vehicle, driver }); orderMutation.mutate({ orderId: selected.id, action: 'accept', status: 'Accepted', vehicleId, driverId }, { onSuccess: () => { setDialog(null); dismissNotice(`offer:${selected.id}`); onNotice(c.orders.messages.acceptedAssigned(reference)) }, onError: () => { updateOrder(selected.id, previous); onNotice(c.orders.messages.acceptFailed(reference)) } }) }
  async function completeDelivery(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected) return
    const values = new FormData(event.currentTarget)
    const otp = String(values.get('otp') || '').trim()
    const file = values.get('proof')
    const selectedFile = file instanceof File && file.size > 0 ? file : undefined
    const hasPhoto = Boolean(selectedFile)
    if (!otp && !hasPhoto) {
      setDeliveryError(c.orders.delivery.inputRequired)
      return
    }

    setDeliveryError(null)
    try {
      const preparedFile = selectedFile
        ? (await validateAndPrepareFiles([selectedFile], uploadMimeTypes.images, 1))[0]
        : undefined
      const proofPath = preparedFile
        ? (await proofUpload.upload(preparedFile, 'booking', selected.id)).path
        : undefined
      await deliveryVerification.mutateAsync({
        id: selected.id,
        otp: otp || undefined,
        proofPath,
      })
      updateOrder(selected.id, { status: 'Delivered' })
      setDialog(null)
      onNotice(c.orders.messages.deliveryVerified(selected.reference ?? 'Booking reference unavailable'))
    } catch (error) {
      setDeliveryError(
        error instanceof Error ? error.message : c.orders.messages.deliveryFailed,
      )
    }
  }
  function toggleOffline() { setOffline((value) => !value); onNotice(!offline ? c.orders.offlineEnabled : c.orders.connectionRestored) }
  if (!demoDataEnabled && (ordersQuery.isLoading || vehiclesQuery.isLoading || driversQuery.isLoading)) return <section className="workspace-view-panel vendor-order-panel" role="status"><p className="eyebrow">{c.orders.eyebrow}</p><h2>{c.orders.loading}</h2></section>
  if (!demoDataEnabled && (ordersQuery.isError || vehiclesQuery.isError || driversQuery.isError)) return <section className="workspace-view-panel vendor-order-panel" role="alert"><p className="eyebrow">{c.orders.eyebrow}</p><h2>{c.orders.unavailable.title}</h2><p>{c.orders.unavailable.body}</p><button className="button button-primary" onClick={() => { void ordersQuery.refetch(); void vehiclesQuery.refetch(); void driversQuery.refetch() }}>{c.common.retry}</button></section>
  return <section className="workspace-view-panel vendor-order-panel">
    {multiServiceOrdersEnabled && <MultiServiceVendorPanel />}
    <div className="view-panel-heading"><div><p className="eyebrow">{c.orders.eyebrow}</p><h2>{c.orders.heading}</h2></div><div className="vendor-order-tools"><span className={offline ? 'offline-pill' : 'online-pill'}><i /> {offline ? c.orders.offlineDrafts : c.orders.online}</span><button className="button button-quiet" onClick={toggleOffline}>{offline ? c.orders.reconnect : c.orders.saveOfflineDraft}</button></div></div>
    <div className="vendor-order-filter"><label>{c.orders.filter.radiusLabel}<select value={radius} onChange={(event) => setRadius(event.target.value)}>{c.orders.filter.radiusOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label><span>{c.orders.filter.requestsAvailable(filtered.length)}</span></div>
    {featureFlags.data?.order_tracking_board_enabled && <div className="order-tracking-columns vendor-order-board" aria-label="Vendor orders grouped by status">{(['Available', 'Assigned', 'Accepted', 'En route', 'Arrived', 'Delivered'] as const).map((status) => {
      const statusOrders = filtered.filter((order) => order.status === status)
      return <section className="order-tracking-column" key={status}><h3>{status} <span>{statusOrders.length}</span></h3>{statusOrders.map((order) => <article className="order-tracking-card" key={order.id}><strong>{order.reference ?? 'Booking reference unavailable'}</strong><span>{order.service}</span><small>{order.location}</small></article>)}</section>
    })}</div>}
    <div className="vendor-order-list">{filtered.map((order) => <article key={order.id}>
      <span className="vendor-order-icon"><ClipboardList size={18} /></span>
      <div className="vendor-order-copy">
        <b>{order.reference ?? 'Booking reference unavailable'}{c.common.separator}{order.service}</b>
        {order.orderGroupSize && order.orderGroupSize > 1 && <small>{order.orderGroupReference} · {order.orderGroupSize} tasks in this order</small>}
        <p><MapPin size={12} /> {order.location}{c.common.separator}{typeof order.distance === 'number' ? c.orders.distanceAway(order.distance) : c.orders.distanceUnavailable}{c.common.separator}{order.amount}</p>
        {(!multiServiceOrdersEnabled || !(order.orderItems ?? order.items)?.length) && order.serviceDetails?.map((item) => <small key={item.service}>{item.service}{item.capacity ? c.orders.detail.capacity(item.capacity) : ''}{item.waterType ? c.orders.detail.waterType(item.waterType) : ''}{item.tankerCount ? c.orders.detail.tankers(item.tankerCount, item.tankerCount !== '1') : ''}{item.deliveryDate ? c.orders.detail.deliveryDate(item.deliveryDate) : ''}{item.location ? c.orders.detail.location(item.location) : ''}{item.details ? c.orders.detail.details(item.details) : ''}</small>)}
        {multiServiceOrdersEnabled && (order.orderItems ?? order.items)?.map((item) => {
          const itemDetails = item.details ?? item.service_details ?? {}
          const serviceName = item.serviceName ?? item.service_type_name ?? item.service_type?.name ?? item.serviceId ?? item.service_type_id ?? 'Service'
          const itemStatus = item.status ?? 'pending'
          const amountPaise = item.amountPaise ?? item.price_paise
          return <small key={item.id}>{serviceName} · {itemStatus.replace(/_/g, ' ')}{amountPaise !== undefined ? ` · ₹${(amountPaise / 100).toLocaleString('en-IN')}` : ''}{typeof itemDetails.details === 'string' ? ` · ${itemDetails.details}` : ''}</small>
        })}
        {multiServiceOrdersEnabled && order.fulfilments?.map((fulfilment) => <small key={fulfilment.id}>Fulfilment · {(fulfilment.status ?? 'pending_vendor').replace(/_/g, ' ')}{fulfilment.vendor_name ? ` · ${fulfilment.vendor_name}` : ''}</small>)}
        {order.vehicle && <small><Truck size={12} /> {order.vehicle}{c.common.separator}<UserRound size={12} /> {order.driver}</small>}
        {order.statusMessage && <small className="vendor-order-taken-note">{order.statusMessage}</small>}
      </div>
      <span className={`status-tag ${order.status === 'Available' ? 'pending' : order.status === 'Delivered' ? '' : 'inactive'}`}>{order.status}</span>
      <div className="vendor-order-actions">
        {order.status === 'Available' && <><button className="button button-primary" onClick={() => { setSelected(order); setDialog('assignment') }}>{c.orders.chooseFleetAndAccept}</button><button className="button button-quiet" onClick={() => reject(order)}>{c.orders.decline}</button></>}
        {order.status === 'Assigned' && <button className="button button-primary" onClick={() => accept(order)}>{c.orders.acceptAndNotify}</button>}
        {order.status === 'Accepted' && <button className="button button-primary" onClick={() => advance(order)}>{c.orders.startDelivery}</button>}
        {order.status === 'En route' && <button className="button button-primary" onClick={() => advance(order)}>{c.orders.markArrived}</button>}
        {order.status === 'Arrived' && <button className="button button-primary" onClick={() => { setSelected(order); setDeliveryError(null); setDialog('delivery') }}>{c.orders.verifyDelivery}</button>}
      </div>
    </article>)}{!filtered.length && <div className="admin-empty-state">{c.orders.emptyRadius}</div>}</div>
    {ordersQuery.hasNextPage && <button className="button button-quiet vendor-orders-load-more" disabled={ordersQuery.isFetchingNextPage} onClick={() => void ordersQuery.fetchNextPage()}>{ordersQuery.isFetchingNextPage ? c.orders.loadingOlder : c.orders.loadOlder}</button>}
    {dialog === 'assignment' && selected && <Modal title={c.orders.assignment.title(selected.reference ?? 'Booking reference unavailable')} onClose={() => setDialog(null)}><form className="modal-form" onSubmit={assign}><p className="modal-required-note">{c.orders.assignment.note}</p><label>{c.orders.assignment.vehicle}<select name="vehicle" required defaultValue={selected.vehicle || ''}><option value="" disabled>{c.orders.assignment.selectVehicle}</option>{vehicles.map((vehicle) => <option key={vehicle}>{vehicle}</option>)}</select></label><label>{c.orders.assignment.driver}<select name="driver" required defaultValue={selected.driver || ''}><option value="" disabled>{c.orders.assignment.selectDriver}</option>{drivers.map((driver) => <option key={driver}>{driver}</option>)}</select></label><button className="button button-primary button-large" type="submit">{c.orders.assignment.submit} <Check size={15} /></button></form></Modal>}
    {dialog === 'delivery' && selected && <Modal title={c.orders.delivery.title(selected.reference ?? 'Booking reference unavailable')} onClose={() => { setDialog(null); setDeliveryError(null) }}><form className="modal-form" onSubmit={completeDelivery}><p className="modal-required-note">{c.orders.delivery.note}</p><label>{c.orders.delivery.otp}<input name="otp" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} placeholder={c.orders.delivery.otpPlaceholder} /></label><label>{c.orders.delivery.proof}<input name="proof" type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" onChange={(event) => { const input = event.currentTarget; const selectedFile = input.files?.[0]; if (!selectedFile) { setDeliveryError(null); return } void validateAndPrepareFiles([selectedFile], uploadMimeTypes.images, 1).then(() => setDeliveryError(null)).catch((error: unknown) => { setDeliveryError(error instanceof Error ? error.message : c.orders.messages.deliveryFailed); input.value = '' }) }} /></label>{deliveryError && <p role="alert">{deliveryError}</p>}<button className="button button-primary button-large" type="submit" disabled={deliveryVerification.isPending}><ShieldCheck size={15} /> {c.orders.delivery.submit}</button></form></Modal>}
  </section>
}
