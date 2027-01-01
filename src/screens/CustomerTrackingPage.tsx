import { CustomerTrackingPanel } from './CustomerTrackingPanel'
import { notifyInfo } from '../utils/notify'

export default function CustomerTrackingPage({ bookingId }: { bookingId: string }) {
  return <section className="content-screen public-reference-screen">
    <CustomerTrackingPanel bookingId={bookingId} onNotice={notifyInfo} />
  </section>
}
