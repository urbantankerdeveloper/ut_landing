import { z } from 'zod'
import { supabase } from '../supabase.js'
import { logger } from '../lib/logger.js'
import express, { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { config } from '../config.js'
import rateLimit from 'express-rate-limit'
import { limiterStore } from '../services/scaling.js'

const router = Router()
const legacyRouterAuth = (request: express.Request, response: express.Response, next: express.NextFunction) => config.featureFlags.AUTH_MOUNT_ONCE ? next() : requireAuth(request, response, next)
router.use(legacyRouterAuth)
router.use((_request, response, next) => {
  response.setHeader('Cache-Control', 'no-store')
  next()
})
const documentBucket = 'urban-tanker-documents'
const maxUploadBytes = 10 * 1024 * 1024
const maxImageUploadBytes = 5 * 1024 * 1024
const uploadExtensionsByContentType: Record<string, readonly string[]> = {
  'application/pdf': ['pdf'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/webp': ['webp'],
  'application/msword': ['doc'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
}
const signedUrlLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: limiterStore('rl:uploads:signed-url:', 'memory'),
  keyGenerator: (request) => `user:${request.authUser!.id}`,
  message: { error: 'Too many upload requests. Try again later.' },
})
const uploadRemovalLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  store: limiterStore('rl:uploads:remove:', 'memory'),
  keyGenerator: (request) => `user:${request.authUser!.id}`,
  message: { error: 'Too many file removal requests. Try again later.' },
})

// Paths are rejected, not repaired, when they try to climb or start at the root. Other unsafe characters become '-'.
export function uploadRelativePath(value: string): string | null {
  const normalized = value.replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || normalized.includes('..') || normalized.includes('//')) return null
  return normalized.replace(/[^a-zA-Z0-9._/-]/g, '-')
}

export function uploadTypeMatchesPath(contentType: string, path: string): boolean {
  const extension = path.toLowerCase().split('.').pop()
  return Boolean(extension && uploadExtensionsByContentType[contentType]?.includes(extension))
}

export function maxUploadBytesForContentType(contentType: string) {
  return contentType.startsWith('image/') ? maxImageUploadBytes : maxUploadBytes
}

router.post('/signed-url', signedUrlLimit, async (request, response) => {
  const parsed = z.object({
    path: z.string().min(1).max(250),
    bucket: z.literal(documentBucket).default(documentBucket),
    contentType: z.enum(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']),
    size: z.number().int().positive().max(maxUploadBytes),
  }).safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ error: 'Upload must include an allowed document type and a size up to 10 MB.' })

  const relativePath = uploadRelativePath(parsed.data.path)
  const extension = relativePath?.toLowerCase().split('.').pop()
  if (!relativePath || !extension || !['pdf', 'jpg', 'jpeg', 'png', 'webp', 'doc', 'docx'].includes(extension)) {
    return response.status(400).json({ error: 'Invalid upload path or file extension.' })
  }
  if (!uploadTypeMatchesPath(parsed.data.contentType, relativePath)) {
    return response.status(400).json({ error: 'The file type does not match its extension.' })
  }
  const maxBytes = maxUploadBytesForContentType(parsed.data.contentType)
  if (parsed.data.size > maxBytes) {
    return response.status(400).json({
      error: parsed.data.contentType.startsWith('image/')
        ? 'Images must be 5 MB or less.'
        : 'Documents must be 10 MB or less.',
    })
  }

  const safePath = `${request.authUser!.id}/${relativePath}`
  const { data, error } = await supabase.storage.from(documentBucket).createSignedUploadUrl(safePath)
  if (error) {
    logger.error('uploads.signed_url_failed', { requestId: response.locals.requestId, error: error.message })
    return response.status(400).json({ error: 'The upload could not be prepared. Please try again.' })
  }
  response.json({ path: safePath, token: data.token, signedUrl: data.signedUrl, contentType: parsed.data.contentType, maxBytes })
})

router.delete('/:bucket/*path', uploadRemovalLimit, async (request, response) => {
  if (typeof request.params.bucket !== 'string' || request.params.bucket !== documentBucket) return response.status(400).json({ error: 'Invalid upload bucket' })
  const rawPath = Array.isArray(request.params.path) ? request.params.path.join('/') : request.params.path
  if (typeof rawPath !== 'string') return response.status(400).json({ error: 'Invalid upload path' })
  const relativePath = uploadRelativePath(rawPath)
  if (!relativePath) return response.status(400).json({ error: 'Invalid upload path' })

  const path = `${request.authUser!.id}/${relativePath}`
  const { error } = await supabase.storage.from(documentBucket).remove([path])
  if (error) {
    logger.error('uploads.remove_failed', { requestId: response.locals.requestId, error: error.message })
    return response.status(400).json({ error: 'The upload could not be removed. Please try again.' })
  }
  response.status(204).send()
})

export default router
