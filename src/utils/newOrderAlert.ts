// Foreground-only alert for a new vendor order. Background alerts come from push notifications.
export function playNewOrderAlert() {
  if ('vibrate' in navigator) navigator.vibrate([200, 100, 200])
  const audio = new Audio('/sounds/new_order_alert.wav')
  audio.volume = 0.35
  void audio.play().catch(() => {
    // Browsers may block playback until the user interacts with the page.
  })
}
