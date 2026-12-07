import { describe, expect, it, vi } from 'vitest'
import { setPublicCacheHeaders } from './publicCache.js'

function responseHarness() {
  const headers = new Map<string, string>()
  const varied: string[] = []
  return {
    headers,
    varied,
    response: {
      setHeader: vi.fn((name: string, value: string) => headers.set(name, value)),
      vary: vi.fn((name: string) => varied.push(name)),
    },
  }
}

describe('public cache headers', () => {
  it('marks unauthenticated global data as public and varies on credential headers', () => {
    const { headers, varied, response } = responseHarness()
    setPublicCacheHeaders({ headers: {} } as never, response as never, 30, 120)

    expect(headers.get('Cache-Control')).toBe('public, max-age=30, stale-while-revalidate=120')
    expect(varied).toEqual(['Authorization', 'Cookie'])
  })

  it.each([
    ['authorization', { authorization: 'Bearer access-token' }],
    ['cookie', { cookie: 'refresh_token=sensitive' }],
  ])('prevents shared caching for requests with %s credentials', (_name, headers) => {
    const { headers: responseHeaders, response } = responseHarness()
    setPublicCacheHeaders({ headers } as never, response as never, 60)

    expect(responseHeaders.get('Cache-Control')).toBe('private, no-store')
  })
})
