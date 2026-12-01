import express, { Router } from 'express'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { databaseFailure } from '../lib/httpErrors.js'
import { listWindow, sendList, type ListWindow } from '../lib/listParams.js'
import { supabase } from '../supabase.js'
import { config } from '../config.js'

const exactCount = (range: ListWindow) => range.mode === 'paged' ? { count: 'exact' as const } : undefined
const legacyRouterAuth = (request: express.Request, response: express.Response, next: express.NextFunction) =>
  config.featureFlags.AUTH_MOUNT_ONCE ? next() : requireAuth(request, response, next)
const router = Router()
router.use(legacyRouterAuth, requireRole('dispatcher'))

router.get('/notifications', async (request, response) => {
  const range = listWindow(request.query)
  const { data, error, count } = await supabase
    .from('notifications')
    .select('*', exactCount(range))
    .eq('recipient_id', request.authUser!.id)
    .order('created_at', { ascending: false })
    .range(range.from, range.to)
  if (error) return databaseFailure(response, 'dispatcher.notifications_failed', error, 500)
  sendList(response, range, data ?? [], count)
})

router.patch('/notifications/:id/read', async (request, response) => {
  const { data, error } = await supabase
    .from('notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('id', request.params.id)
    .eq('recipient_id', request.authUser!.id)
    .select()
    .single()
  if (error) return databaseFailure(response, 'dispatcher.notification_read_failed', error, 400)
  response.json(data)
})

router.patch('/notifications/read-all', async (request, response) => {
  const { error } = await supabase
    .from('notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('recipient_id', request.authUser!.id)
    .is('read_at', null)
  if (error) return databaseFailure(response, 'dispatcher.notifications_read_failed', error, 400)
  response.status(204).send()
})

export default router
