import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

describe('CompanyIdentity D-U-N-S display', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('renders the formatted D-U-N-S line when the environment value is valid', async () => {
    vi.stubEnv('VITE_COMPANY_DUNS', '12-345-6789')
    const { CompanyIdentity } = await import('./CompanyIdentity')

    const markup = renderToStaticMarkup(<CompanyIdentity variant="footer" />)

    expect(markup).toContain('<dt>D-U-N-S Number</dt>')
    expect(markup).toContain('<dd>12-345-6789</dd>')
  })

  it('renders no D-U-N-S line and warns when the environment value is missing', async () => {
    vi.stubEnv('VITE_COMPANY_DUNS', '')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { CompanyIdentity } = await import('./CompanyIdentity')

    const markup = renderToStaticMarkup(<CompanyIdentity variant="legal" />)

    expect(markup).not.toContain('D-U-N-S Number')
    expect(warn).toHaveBeenCalledOnce()
  })
})
