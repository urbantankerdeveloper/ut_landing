import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRealtimeNotificationStore } from './realtimeNotificationStore'

describe('useRealtimeNotificationStore', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'))
    useRealtimeNotificationStore.getState().clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('counts a business fact once even when two events describe it', () => {
    const { recordFact } = useRealtimeNotificationStore.getState()
    recordFact('booking:b1:accepted')
    recordFact('booking:b1:accepted')
    expect(useRealtimeNotificationStore.getState().unread).toBe(1)
  })

  it('counts the same fact again once the dedupe window has passed', () => {
    const { recordFact } = useRealtimeNotificationStore.getState()
    recordFact('offer:b2')
    vi.advanceTimersByTime(11_000)
    recordFact('offer:b2')
    expect(useRealtimeNotificationStore.getState().unread).toBe(2)
  })

  it('resets the count when cleared', () => {
    useRealtimeNotificationStore.getState().recordFact('taken:b3')
    useRealtimeNotificationStore.getState().clear()
    expect(useRealtimeNotificationStore.getState().unread).toBe(0)
  })

  it('counts missed notifications once per id across repeated reconciliations', () => {
    const { recordMissed } = useRealtimeNotificationStore.getState()
    recordMissed(['n1', 'n2'])
    recordMissed(['n2', 'n3'])
    expect(useRealtimeNotificationStore.getState().unread).toBe(3)
  })

  it('caps the remembered missed notification ids at 500', () => {
    const ids = Array.from({ length: 501 }, (_, index) => `notification-${index}`)
    useRealtimeNotificationStore.getState().recordMissed(ids)
    useRealtimeNotificationStore.getState().recordMissed(['notification-0'])

    expect(useRealtimeNotificationStore.getState().unread).toBe(502)
  })
})
