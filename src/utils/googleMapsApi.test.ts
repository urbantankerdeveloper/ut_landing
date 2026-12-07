import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadGoogleMapsApi, subscribeGoogleMapsAuthFailure } from './googleMapsApi'

describe('Google Maps API loader', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('installs one auth-failure dispatcher and removes unsubscribed handlers', () => {
    const windowStub = {
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
    }
    vi.stubGlobal('window', windowStub)
    const first = vi.fn()
    const second = vi.fn()
    const unsubscribeFirst = subscribeGoogleMapsAuthFailure(first)
    const installedHandler = window.gm_authFailure
    const unsubscribeSecond = subscribeGoogleMapsAuthFailure(second)

    expect(window.gm_authFailure).toBe(installedHandler)
    installedHandler?.()
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()

    unsubscribeFirst()
    installedHandler?.()
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledTimes(2)
    unsubscribeSecond()
  })

  it('allows a retry after the Maps script fails', async () => {
    const scripts: Array<{ async?: boolean; defer?: boolean; src?: string; onerror?: () => void }> = []
    vi.stubGlobal('window', {
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
    })
    vi.stubGlobal('document', {
      createElement: () => {
        const script: { async?: boolean; defer?: boolean; src?: string; onerror?: () => void } = {}
        scripts.push(script)
        return script
      },
      head: { appendChild: vi.fn() },
    })

    const failedLoad = loadGoogleMapsApi('test-key')
    scripts[0].onerror?.()
    await expect(failedLoad).rejects.toThrow('script failed to load')
    const retry = loadGoogleMapsApi('test-key')
    expect(scripts).toHaveLength(2)
    scripts[1].onerror?.()
    await expect(retry).rejects.toThrow('script failed to load')
  })
})
