import type { Request, Response } from 'express'

export function setPublicCacheHeaders(request: Request, response: Response, maxAge: number, staleWhileRevalidate = 0) {
  response.vary('Authorization')
  response.vary('Cookie')
  if (request.headers.authorization || request.headers.cookie) {
    response.setHeader('Cache-Control', 'private, no-store')
    return
  }

  const staleDirective = staleWhileRevalidate > 0 ? `, stale-while-revalidate=${staleWhileRevalidate}` : ''
  response.setHeader('Cache-Control', `public, max-age=${maxAge}${staleDirective}`)
}
