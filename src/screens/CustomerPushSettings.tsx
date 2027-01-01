import { useState } from 'react'
import { Bell, BellOff } from 'lucide-react'
import { customerDemoDataEnabled } from '../constants/demo'
import { useCustomerProfile, useCustomerPushSubscription, useUpdateCustomerTrackingConsent } from '../hooks/useCustomerData'
import { customerContent as c } from '../content/customer'

export function CustomerPushSettings({ onNotice }: { onNotice: (message: string) => void }) {
  const [enabled, setEnabled] = useState(false)
  const push = useCustomerPushSubscription()
  const profile = useCustomerProfile()
  const consent = useUpdateCustomerTrackingConsent()
  function toggle() { push.mutate(!enabled, { onSuccess: (next) => { setEnabled(next); onNotice(next ? c.pushSettings.enabled : c.pushSettings.disabled) }, onError: (error) => onNotice(error instanceof Error ? error.message : c.pushSettings.updateFailed) }) }
  const whatsappEnabled = profile.data?.whatsappTrackingOptIn ?? false
  function toggleWhatsApp() {
    consent.mutate(!whatsappEnabled, {
      onSuccess: ({ whatsappTrackingOptIn }) => onNotice(whatsappTrackingOptIn ? c.whatsappTrackingConsent.enabled : c.whatsappTrackingConsent.disabled),
      onError: () => onNotice(c.whatsappTrackingConsent.updateFailed),
    })
  }
  return <>
    <section className="workspace-view-panel customer-operation-panel customer-push-settings"><div><p className="eyebrow">{c.pushSettings.eyebrow}</p><h3>{c.pushSettings.title}</h3><p>{c.pushSettings.intro}</p></div><button className="button button-quiet" disabled={push.isPending} onClick={toggle}>{enabled ? <BellOff size={15} /> : <Bell size={15} />}{enabled ? c.pushSettings.disable : c.pushSettings.enable}</button></section>
    <section className="workspace-view-panel customer-operation-panel customer-whatsapp-consent">
      <div><h3>{c.whatsappTrackingConsent.title}</h3><p>{c.whatsappTrackingConsent.intro}</p></div>
      {customerDemoDataEnabled
        ? <p role="status">{c.whatsappTrackingConsent.demoUnavailable}</p>
        : profile.isLoading
          ? <p role="status">{c.whatsappTrackingConsent.loading}</p>
          : profile.isError
            ? <p role="alert">{c.whatsappTrackingConsent.unavailable}</p>
            : <label>
                <input type="checkbox" checked={whatsappEnabled} disabled={consent.isPending} onChange={toggleWhatsApp} />
                {c.whatsappTrackingConsent.label}
              </label>}
    </section>
  </>
}
