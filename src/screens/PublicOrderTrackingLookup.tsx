import { Link } from 'react-router'
import { trackingContent as c } from '../content/tracking'
import { useAuthStore } from '../stores/authStore'

export default function PublicOrderTrackingLookup() {
  const user = useAuthStore((state) => state.user)
  return <section className="reference-copy-card public-tracking-card public-order-lookup-card">
    <div className="view-panel-heading"><div><p className="eyebrow">{c.eyebrow}</p><h2>{c.orderLookup.title}</h2></div></div>
    <p>{c.orderLookup.copy}</p>
    <Link className="button button-primary" to={user?.role === 'customer' ? '/workspace/customer' : '/login'}>
      {user?.role === 'customer' ? c.orderLookup.openWorkspace : c.orderLookup.signIn}
    </Link>
  </section>
}
