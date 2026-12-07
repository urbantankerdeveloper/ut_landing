import { afterEach, describe, expect, it, vi } from 'vitest'

describe('playNewOrderAlert', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('preloads and reuses one audio element while throttling alerts for two seconds', async () => {
    vi.useFakeTimers()
    vi.resetModules()
    const play = vi.fn().mockResolvedValue(undefined)
    const load = vi.fn()
    const created: Array<{ src: string; preload: string; volume: number; currentTime: number; play: typeof play; load: typeof load }> = []
    const AudioMock = vi.fn(function (this: (typeof created)[number], src: string) {
      this.src = src
      this.preload = ''
      this.volume = 1
      this.currentTime = 0
      this.play = play
      this.load = load
      created.push(this)
    })
    const vibrate = vi.fn()
    vi.stubGlobal('Audio', AudioMock)
    vi.stubGlobal('navigator', { vibrate })
    const { playNewOrderAlert } = await import('./newOrderAlert')

    playNewOrderAlert()
    created[0].currentTime = 1
    playNewOrderAlert()
    expect(created).toHaveLength(1)
    expect(created[0].preload).toBe('auto')
    expect(created[0].currentTime).toBe(1)
    expect(load).toHaveBeenCalledOnce()
    expect(play).toHaveBeenCalledOnce()
    expect(vibrate).toHaveBeenCalledOnce()

    vi.advanceTimersByTime(2_000)
    playNewOrderAlert()
    expect(created).toHaveLength(1)
    expect(created[0].src).toBe('/sounds/new_order_alert.wav')
    expect(created[0].volume).toBe(0.35)
    expect(created[0].currentTime).toBe(0)
    expect(play).toHaveBeenCalledTimes(2)
    expect(vibrate).toHaveBeenCalledTimes(2)
  })
})
