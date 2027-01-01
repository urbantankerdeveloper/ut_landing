import { Navigation, RefreshCw, ShieldCheck } from 'lucide-react'
import { useCustomerBookings, useCustomerDeliveryOtp, useCustomerTracking } from '../hooks/useCustomerData'
import { isTrackingStale } from '../utils/customerData'
import { LiveTrackingMap } from '../components/LiveTrackingMap'
import { customerContent as c } from '../content/customer'

type Props = { onNotice: (message: string) => void; bookingId?: string }
const statuses = ['pending_vendor', 'vendor_assigned', 'accepted', 'en_route', 'arrived', 'delivered']
const statusLabels: Record<string, string> = c.tracking.statusLabels

export function CustomerTrackingPanel({ onNotice, bookingId }: Props) {
  const bookingsQuery = useCustomerBookings()
  const otp = useCustomerDeliveryOtp()
  const activeBooking = bookingId
    ? bookingsQuery.data?.find((booking) => booking.id === bookingId)
    : bookingsQuery.data?.find((booking) => !['delivered', 'cancelled'].includes(booking.status)) ?? bookingsQuery.data?.[0]
  const trackingId = bookingId ?? activeBooking?.id ?? null
  const tracking = useCustomerTracking(trackingId)
  const snapshot = tracking.data
  const recordedAt = snapshot?.recorded_at ?? snapshot?.recordedAt
  const stale = isTrackingStale(recordedAt)
  const currentStatus = snapshot?.status ?? activeBooking?.status ?? 'pending_vendor'
  const currentIndex = statuses.indexOf(currentStatus)
  const terminal = ['delivered', 'cancelled'].includes(currentStatus)
  const driverAssigned = snapshot?.driverAssigned === true
  const tripStarted = ['en_route', 'arrived'].includes(currentStatus)
  const hasDriverLocation = typeof snapshot?.latitude === 'number' && typeof snapshot.longitude === 'number'
  const canShowMap = Boolean(snapshot && driverAssigned && tripStarted && hasDriverLocation && !terminal)

  function requestOtp() {
    if (!trackingId) return onNotice(c.tracking.noActiveToVerify)
    otp.mutate(trackingId, {
      onSuccess: (result) => onNotice(c.tracking.otpSent(new Date(result.expiresAt).toLocaleTimeString())),
      onError: () => onNotice(c.tracking.otpFailed),
    })
  }

  if (bookingsQuery.isLoading) return <Loading />
  if (!trackingId) return <EmptyTracking />
  if (bookingsQuery.isError || tracking.isError) return <section className="workspace-view-panel customer-operation-panel" role="alert"><p className="eyebrow">{c.tracking.eyebrow}</p><h2>{c.tracking.unavailable}</h2><button className="button button-primary" onClick={() => { void bookingsQuery.refetch(); void tracking.refetch() }}>{c.tracking.retry}</button></section>

  return <section className="workspace-view-panel customer-operation-panel">
    <div className="view-panel-heading">
      <div><p className="eyebrow">{c.tracking.eyebrow}</p><h2>{statusLabels[currentStatus] ?? c.tracking.fallbackStatus}</h2></div>
      {!terminal && <button className="button button-quiet" onClick={() => { void tracking.refetch(); onNotice(c.tracking.refreshed) }}><RefreshCw size={14} /> {c.tracking.refresh}</button>}
    </div>
    <div className="tracking-timeline">{statuses.map((status, index) => <span className={index <= currentIndex ? 'is-complete' : ''} key={status}>{statusLabels[status]}</span>)}</div>
    {driverAssigned && !terminal && (
      <>
        {tripStarted && <div className="tracking-map-panel">
          {canShowMap && snapshot
            ? <LiveTrackingMap bookingId={trackingId} snapshot={snapshot} />
            : <div className="tracking-map-empty"><Navigation size={22} /><b>{stale ? c.tracking.locationNeedsRefresh : c.tracking.waitingForLocation}</b><p>{stale ? c.tracking.staleUpdate : c.tracking.driverWillAppear}</p></div>}
        </div>}
        <div className="tracking-details">
          <span><b>{c.tracking.vehicle}</b>{snapshot?.vehicle ?? c.tracking.assigningTanker}</span>
          <span><b>{c.tracking.driver}</b>{snapshot?.driver ?? c.tracking.notAssigned}</span>
          <span><b>{c.tracking.driverPhone}</b>{snapshot?.driverPhone ?? c.tracking.updatingShortly}</span>
          <span><b>{c.tracking.eta}</b>{formatEta(snapshot?.eta) ?? c.tracking.updatingShortly}</span>
        </div>
      </>
    )}
    {terminal && <div className="tracking-map-empty"><b>{currentStatus === 'delivered' ? c.tracking.deliveryCompleted : c.tracking.deliveryCancelled}</b><p>{c.tracking.noFurtherUpdates}</p></div>}
    {snapshot?.otpRequired && !terminal && <button className="button button-primary" disabled={otp.isPending} onClick={requestOtp}>{otp.isPending ? c.tracking.sendingOtp : c.tracking.sendOtp} <ShieldCheck size={15} /></button>}
  </section>
}

function formatEta(value?: string) {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function Loading() { return <section className="workspace-view-panel customer-operation-panel"><p className="eyebrow">{c.tracking.eyebrow}</p><h2>{c.tracking.loading}</h2></section> }
function EmptyTracking() { return <section className="workspace-view-panel customer-operation-panel"><p className="eyebrow">{c.tracking.eyebrow}</p><h2>{c.tracking.title}</h2><p>{c.tracking.emptyBody}</p></section> }
