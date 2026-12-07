// Foreground-only alert for a new vendor order. Background alerts come from push notifications.
const ALERT_THROTTLE_MS = 2_000
let alertAudio: HTMLAudioElement | null = null
let lastAlertAt: number | null = null

export function playNewOrderAlert() {
  const now = Date.now()
  if (lastAlertAt !== null && now - lastAlertAt < ALERT_THROTTLE_MS) return
  lastAlertAt = now
  if ('vibrate' in navigator) navigator.vibrate([200, 100, 200])
  if (!alertAudio) {
    alertAudio = new Audio('/sounds/new_order_alert.wav')
    alertAudio.preload = 'auto'
    alertAudio.load()
  }
  alertAudio.volume = 0.35
  alertAudio.currentTime = 0
  void alertAudio.play().catch(() => {
    // Browsers may block playback until the user interacts with the page.
  })
}
