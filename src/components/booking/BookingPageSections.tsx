import { bookingContent as c } from '../../content/booking'
import { CalendarDays, LockKeyhole, Phone, ShieldCheck, Truck } from 'lucide-react'

export function BookingHero({ onBack }: { onBack: () => void }) {
  return <section className="booking-hero">
    <nav className="booking-breadcrumb" aria-label={c.hero.breadcrumbLabel}>
      <button type="button" onClick={onBack}>{c.hero.backToHome}</button>
      <span aria-hidden="true">›</span>
      <span aria-current="page">{c.hero.titleLead}</span>
    </nav>
    <div className="booking-hero-heading">
      <h1>{c.hero.titleLead}</h1>
      <a className="booking-help-link" href="tel:18001234567"><Phone size={16} aria-hidden="true" />{c.hero.helpLabel}</a>
    </div>
  </section>
}

export function BookingSection({ number, title, description, children }: { number: string; title: string; description: string; children: React.ReactNode }) {
  return <section className="surface booking-surface">
    <div className="surface-heading booking-section-heading">
      <span className="section-number">{number}</span>
      <div><h2>{title}</h2><p>{description}</p></div>
    </div>
    {children}
  </section>
}

export function BookingProgress({ activeStep }: { activeStep: 1 | 2 | 3 | 4 }) {
  return <div className="booking-progress" role="list" aria-label={c.progress.label}>
    {c.progress.steps.map((item, index) => {
      const step = index + 1
      const completed = step < activeStep
      const active = step === activeStep
      return [
        <div
          className={`booking-progress-step ${completed ? 'completed' : active ? 'active' : 'upcoming'}`}
          key={item.title}
          role="listitem"
          aria-current={active ? 'step' : undefined}
        >
          <i aria-hidden="true">{completed ? '✓' : step}</i>
          <span><b>{item.title}</b><small>{item.detail}</small></span>
        </div>,
        ...(index < c.progress.steps.length - 1
          ? [<span className={`booking-progress-line ${completed ? 'completed' : ''}`} key={`line-${index}`} aria-hidden="true" />]
          : []),
      ]
    })}
  </div>
}

export type BookingSummaryItem = {
  id: string
  label: string
  detail: string
  summaryDetail: string
  quantity: number
  unitAmount: number
  amount: number
  estimatePending?: boolean
}

type BookingSummaryProps = {
  items: BookingSummaryItem[]
  subtotal: number
  serviceFee?: number
  gst?: number
  gstPercentage?: number
  gstWaived?: boolean
  couponDiscount: number
  total: number
  schedule?: string
  pricingPending: boolean
  actionLabel: string
  actionType?: 'button' | 'submit'
  actionDisabled?: boolean
  actionBusy?: boolean
  onAction?: () => void
}

export function BookingSummary({
  items,
  subtotal,
  serviceFee,
  gst,
  gstPercentage,
  gstWaived = false,
  couponDiscount,
  total,
  schedule,
  pricingPending,
  actionLabel,
  actionType = 'button',
  actionDisabled = false,
  actionBusy = false,
  onAction,
}: BookingSummaryProps) {
  const pending = pricingPending || items.some((item) => item.estimatePending)
  const formatter = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 })

  return <aside className="surface booking-summary">
    <div className="booking-summary-header">
      <h2>{c.summary.heading}</h2>
      <span className="booking-summary-badge">{c.summary.normalLabel}</span>
    </div>
    {items.length > 0 && <div className="booking-summary-items">
      {items.map((item) => <div className="booking-summary-item" key={item.id}>
            <span className="booking-summary-item-icon"><Truck size={18} aria-hidden="true" /></span>
            <span className="booking-summary-item-copy">
              <strong>{item.label}{item.summaryDetail ? ` · ${item.summaryDetail}` : ''}</strong>
              <small>{item.estimatePending ? c.serviceSummary.quotePending : `${item.quantity} × ${formatter.format(item.unitAmount)}`}</small>
            </span>
            <strong className="booking-summary-item-amount">{item.estimatePending ? c.serviceSummary.quotePending : formatter.format(item.amount)}</strong>
          </div>)}
    </div>}
    {schedule && <div className="booking-summary-schedule"><CalendarDays size={15} aria-hidden="true" /><span>{schedule}</span></div>}
    <div className="booking-summary-breakdown">
      <div><span>{c.summary.subtotalLabel}</span><strong>{formatter.format(subtotal)}</strong></div>
      <div><span>{c.summary.serviceFeeLabel}</span><strong>{serviceFee === undefined ? '—' : formatter.format(serviceFee)}</strong></div>
      <div><span>{gstWaived ? c.payment.gstWaived : c.payment.gst(gstPercentage)}</span><strong>{gst === undefined ? '—' : formatter.format(gst)}</strong></div>
      {couponDiscount > 0 && <div><span>{c.summary.couponDiscountLabel}</span><strong>-{formatter.format(couponDiscount)}</strong></div>}
    </div>
    <div className="booking-summary-total">
      <span>{c.summary.totalPayableLabel}</span>
      <strong>{pending ? '—' : formatter.format(total)}</strong>
    </div>
    <button className="button button-primary booking-summary-action" type={actionType} disabled={actionDisabled || actionBusy} onClick={onAction}>
      <LockKeyhole size={15} aria-hidden="true" />
      <span>{actionBusy ? c.payment.processing : actionLabel}</span>
    </button>
    <p className="booking-summary-note"><ShieldCheck size={15} aria-hidden="true" /><span>{c.summary.intro}</span></p>
    {pending && <p className="booking-summary-pending" role="status">{c.summary.quotesPendingNote}</p>}
  </aside>
}
