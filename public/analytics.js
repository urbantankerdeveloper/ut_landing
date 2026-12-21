window.dataLayer = window.dataLayer || []
window.gtag = function gtag() {
  window.dataLayer.push(arguments)
}
window.gtag('js', new Date())

const tagManager = document.createElement('script')
tagManager.async = true
tagManager.src = 'https://www.googletagmanager.com/gtm.js?id=GTM-KG86C648'
document.head.append(tagManager)

!function (f, b, e, v, n, t, s) {
  if (f.fbq) return
  n = f.fbq = function () {
    if (n.callMethod) n.callMethod.apply(n, arguments)
    else n.queue.push(arguments)
  }
  if (!f._fbq) f._fbq = n
  n.push = n
  n.loaded = true
  n.version = '2.0'
  n.queue = []
  t = b.createElement(e)
  t.async = true
  t.src = v
  s = b.getElementsByTagName(e)[0]
  s.parentNode.insertBefore(t, s)
}(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js')
window.fbq('init', '1181488877928810')
window.fbq('track', 'PageView')
