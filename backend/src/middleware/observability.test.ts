import { describe, expect, it } from 'vitest'
import { loggablePath } from './observability.js'

describe('loggablePath', () => {
  it('leaves other paths unchanged', () => {
    expect(loggablePath('/api/customer/bookings/123')).toBe('/api/customer/bookings/123')
  })
})
