import { Router } from 'express'
import express from 'express'
import { requireAdminScope, requireAuth, requireRole } from '../middleware/auth.js'
import { supabase } from '../supabase.js'
import { analyticsEventSchema, isAnalyticsEventBatchSizeValid, summarizeAnalyticsEvents } from '../lib/analytics.js'
import { config } from '../config.js'
import rateLimit from 'express-rate-limit'
import { limiterStore } from '../services/scaling.js'

const router = Router()
const legacyRouterAuth = (request: express.Request, response: express.Response, next: express.NextFunction) => config.featureFlags.AUTH_MOUNT_ONCE ? next() : requireAuth(request, response, next)
const analyticsEventLimit = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, store: limiterStore('rl:analytics:', 'open'), passOnStoreError: true, message: { error: 'Too many analytics events. Try again later.' } })

router.post('/events', analyticsEventLimit, async (request, response) => {
  const body = request.body as { events?: unknown; eventName?: unknown }
  if (!isAnalyticsEventBatchSizeValid(body.events)) return response.status(400).json({ error: 'Invalid analytics event' })
  const candidates = Array.isArray(body.events) ? body.events : [body]
  const parsed = candidates.map((candidate) => analyticsEventSchema.safeParse(candidate))
  if (parsed.length === 0 || parsed.some((result) => !result.success)) return response.status(400).json({ error: 'Invalid analytics event' })
  const rows = parsed.map((result) => {
    if (!result.success) throw new Error('Invalid analytics event')
    return { event_name: result.data.eventName, session_id: result.data.sessionId, properties: result.data.properties }
  })
  const { error } = await supabase.from('analytics_events').insert(rows)
  if (error) return response.status(503).json({ error: 'Analytics storage unavailable' })
  response.status(204).send()
})

router.get('/summary', legacyRouterAuth, requireRole('admin'), requireAdminScope('super_admin'), async (request, response) => {
  const days = Math.min(90, Math.max(1, Number(request.query.days ?? 30)))
  const to = typeof request.query.to === 'string' ? new Date(request.query.to) : new Date()
  const from = typeof request.query.from === 'string' ? new Date(request.query.from) : new Date(to.getTime() - days * 24 * 60 * 60 * 1000)
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to) return response.status(400).json({ error: 'Invalid analytics date range' })
  const { data, error } = await supabase.from('analytics_events').select('event_name,session_id,properties,created_at').gte('created_at', from.toISOString()).lte('created_at', to.toISOString()).limit(10_000)
  if (error) return response.status(503).json({ error: 'Analytics storage unavailable' })
  const events = (data ?? []).map((event) => ({ eventName: event.event_name, properties: { ...(event.properties ?? {}), sessionId: event.session_id }, createdAt: event.created_at }))
  const summary = { days, from: from.toISOString(), to: to.toISOString(), ...summarizeAnalyticsEvents(events) }
  if (request.query.format === 'csv') {
    const rows = Object.entries(summary.byEvent).map(([eventName, count]) => `${eventName},${count}`)
    return response.type('text/csv').send(['event_name,count', ...rows].join('\n'))
  }
  response.json(summary)
})

router.get('/export', legacyRouterAuth, requireRole('admin'), requireAdminScope('super_admin'), async (request, response) => {
  const from = typeof request.query.from === 'string' ? new Date(request.query.from) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  const to = typeof request.query.to === 'string' ? new Date(request.query.to) : new Date()
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to) return response.status(400).json({ error: 'Invalid analytics date range' })
  const { data, error } = await supabase.from('analytics_events').select('event_name,session_id,properties,created_at').gte('created_at', from.toISOString()).lte('created_at', to.toISOString()).order('created_at', { ascending: false }).limit(10_000)
  if (error) return response.status(503).json({ error: 'Analytics storage unavailable' })
  if (request.query.format === 'csv') {
    const csv = (data ?? []).map((event) => [event.created_at, event.event_name, event.session_id, JSON.stringify(event.properties)].map((value) => `"${String(value).replaceAll('"', '""')}"`).join(','))
    return response.type('text/csv').send(['created_at,event_name,session_id,properties', ...csv].join('\n'))
  }
  response.json({ from: from.toISOString(), to: to.toISOString(), events: data ?? [] })
})

const sweepBatchSize = 1000

async function deleteEventsBefore(cutoff: string) {
  let deleted = 0
  for (;;) {
    const { data, error } = await supabase.from('analytics_events').select('id').lt('created_at', cutoff).limit(sweepBatchSize)
    if (error) throw new Error(`Analytics retention sweep failed: ${error.message}`)
    if (!data?.length) return deleted
    const result = await supabase.from('analytics_events').delete({ count: 'exact' }).in('id', data.map((row) => row.id))
    if (result.error) throw new Error(`Analytics retention sweep failed: ${result.error.message}`)
    if (!result.count) return deleted
    deleted += result.count
  }
}

// Clears the session and the properties, since properties can carry identifiers such as bookingId.
async function anonymizeEventsBefore(cutoff: string) {
  let anonymized = 0
  for (;;) {
    const { data, error } = await supabase.from('analytics_events').select('id').lt('created_at', cutoff).neq('session_id', 'anonymized').limit(sweepBatchSize)
    if (error) throw new Error(`Analytics anonymization sweep failed: ${error.message}`)
    if (!data?.length) return anonymized
    const result = await supabase.from('analytics_events').update({ session_id: 'anonymized', properties: {} }, { count: 'exact' }).in('id', data.map((row) => row.id))
    if (result.error) throw new Error(`Analytics anonymization sweep failed: ${result.error.message}`)
    if (!result.count) return anonymized
    anonymized += result.count
  }
}

export async function runAnalyticsRetentionSweep() {
  const retentionCutoff = new Date(Date.now() - config.ANALYTICS_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const anonymizeCutoff = new Date(Date.now() - config.ANALYTICS_ANONYMIZE_AFTER_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const deleted = await deleteEventsBefore(retentionCutoff)
  const anonymized = await anonymizeEventsBefore(anonymizeCutoff)
  return { deleted, anonymized }
}

export default router
