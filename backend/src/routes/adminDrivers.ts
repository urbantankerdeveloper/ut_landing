import { Router } from 'express'
import { z } from 'zod'
import { supabase } from '../supabase.js'
import { logger } from '../lib/logger.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { invalidateAuthProfile } from '../services/authCache.js'

const router = Router()
router.use(requireAuth, requireRole('admin'))

router.get('/independent-drivers', async (_request, response) => {
  const { data, error } = await supabase
    .from('drivers')
    .select('id,profile_id,name,mobile_e164,licence_number,is_active,is_online,verification,created_at')
    .is('vendor_id', null)
    .order('created_at', { ascending: false })
    .limit(200)
  if (error) {
    logger.error('admin.independent_drivers_list_failed', {
      requestId: response.locals.requestId,
      error: error.message,
    })
    return response.status(500).json({ error: 'Driver applications could not be loaded.' })
  }
  response.json(data ?? [])
})

router.patch('/independent-drivers/:id/review', async (request, response) => {
  const id = z.string().uuid().safeParse(request.params.id)
  const body = z.object({ decision: z.enum(['approved', 'rejected']) }).safeParse(request.body)
  if (!id.success || !body.success) {
    return response.status(400).json({ error: 'Invalid driver review.' })
  }
  const { data, error } = await supabase.rpc('review_independent_driver', {
    p_driver_id: id.data,
    p_actor_id: request.authUser!.id,
    p_decision: body.data.decision,
  })
  if (error || !data) {
    if (error?.message.includes('DRIVER_NOT_FOUND')) {
      return response.status(404).json({ error: 'Driver application not found.' })
    }
    if (error?.message.includes('ADMIN_REQUIRED')) {
      return response.status(403).json({ error: 'Administrator approval is required.' })
    }
    logger.error('admin.independent_driver_review_failed', {
      requestId: response.locals.requestId,
      error: error?.message,
    })
    return response.status(500).json({ error: 'Driver application could not be updated.' })
  }
  const profileId = data.profile_id
  if (profileId) await invalidateAuthProfile(profileId)
  response.json(data)
})

export default router
