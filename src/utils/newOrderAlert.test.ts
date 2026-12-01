import { afterEach, describe, expect, it, vi } from 'vitest'
import { playNewOrderAlert } from './newOrderAlert'

type TestAudio = { src: string; volume: number; play: () => Promise<void> }

describe('playNewOrderAlert', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('plays the shared WAV alert and vibrates when supported', () => {
    const { AudioMock, created, play } = stubAudio()
    const vibrate = vi.fn()
    vi.stubGlobal('Audio', AudioMock)
    vi.stubGlobal('navigator', { vibrate })

    playNewOrderAlert()

    expect(AudioMock).toHaveBeenCalledWith('/sounds/new_order_alert.wav')
    expect(created[0].volume).toBe(0.35)
    expect(play).toHaveBeenCalledOnce()
    expect(vibrate).toHaveBeenCalledWith([200, 100, 200])
  })

  it('plays the sound without vibrating when vibration is unavailable', () => {
    const { AudioMock, play } = stubAudio()
    vi.stubGlobal('Audio', AudioMock)
    vi.stubGlobal('navigator', {})

    playNewOrderAlert()

    expect(AudioMock).toHaveBeenCalledWith('/sounds/new_order_alert.wav')
    expect(play).toHaveBeenCalledOnce()
  })
})

function stubAudio() {
  const play = vi.fn().mockResolvedValue(undefined)
  const created: TestAudio[] = []
  const AudioMock = vi.fn(function (this: TestAudio, src: string) {
    this.src = src
    this.volume = 1
    this.play = play
    created.push(this)
  })
  return { AudioMock, created, play }
}
