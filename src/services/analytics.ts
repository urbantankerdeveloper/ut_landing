import { API_URL } from '../lib/apiBase'
import { useAuthStore } from '../stores/authStore'

type AnalyticsPayload = Record<string, string | number | boolean | undefined>
type SafeAnalyticsValue = string | number | boolean
const allowedPropertyNames = new Set(['service', 'capacity', 'paymentMethod', 'role', 'locationDetected'])
const sensitivePropertyName = /(?:name|email|phone|address|otp|token|coordinate|latitude|longitude|booking.?id|session.?id)/i
const sessionStorageKey = 'urban-tanker-analytics-session'
const sessionId = () => {
  const existing = sessionStorage.getItem(sessionStorageKey)
  if (existing) return existing
  const generated = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
  sessionStorage.setItem(sessionStorageKey, generated)
  return generated
}

const analyticsBatch: Array<{ eventName: string; sessionId: string; properties: Record<string, string | number | boolean> }> = []
let analyticsFlushTimer: number | null = null

export function sanitizeAnalyticsProperties(payload: AnalyticsPayload): Record<string, SafeAnalyticsValue> {
  const properties: Record<string, SafeAnalyticsValue> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (!allowedPropertyNames.has(key) || sensitivePropertyName.test(key) || value === undefined) continue
    if (key === 'role') {
      if (typeof value === 'string' && ['customer', 'vendor', 'admin', 'dispatcher'].includes(value)) properties[key] = value
      continue
    }
    if (key === 'locationDetected') {
      if (typeof value === 'boolean') properties[key] = value
      continue
    }
    if (key === 'capacity') {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000) properties[key] = value
      continue
    }
    if (typeof value !== 'string' || value.length > 120 || !/^[a-z0-9_-]+(?:,[a-z0-9_-]+)*$/i.test(value)) continue
    if (key === 'paymentMethod' && !['online', 'cash', 'wallet', 'razorpay'].includes(value.toLowerCase())) continue
    properties[key] = value
  }
  return properties
}

function flushAnalytics() {
  if (!analyticsBatch.length) return
  const endpoint = `${API_URL}/analytics/events`
  const events = analyticsBatch.splice(0, analyticsBatch.length)
  const body = JSON.stringify({ events })
  if (navigator.sendBeacon) {
    navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }))
  } else {
    void fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => undefined)
  }
}

export function trackEvent(name: string, payload: AnalyticsPayload = {}) {
  const properties = sanitizeAnalyticsProperties(payload)
  const event = { name, payload: properties, at: new Date().toISOString() }
  if (import.meta.env.DEV) console.debug(`[analytics] ${name}`, properties)
  window.dispatchEvent(new CustomEvent('urban-tanker-analytics', { detail: event }))
  if (useAuthStore.getState().user?.id?.startsWith('test-only-')) return
  const properties = Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined))
  if (import.meta.env.VITE_ANALYTICS_BATCH === 'true') {
    analyticsBatch.push({ eventName: name, sessionId: sessionId(), properties })
    if (analyticsFlushTimer === null) {
      analyticsFlushTimer = window.setTimeout(() => {
        analyticsFlushTimer = null
        flushAnalytics()
      }, 2_000)
    }
    window.addEventListener('pagehide', flushAnalytics, { once: true })
  } else {
    void fetch(`${API_URL}/analytics/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ eventName: name, sessionId: sessionId(), properties }),
      keepalive: true,
    }).catch(() => undefined)
  }
}
