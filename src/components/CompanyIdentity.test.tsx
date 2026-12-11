import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DunsRegisteredSeal } from './DunsRegisteredSeal'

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
    expect(markup).toContain('<div class="company-identity-identifiers"><dt>CIN</dt><dd>U36000TN2026PTC198593</dd><dt>D-U-N-S Number</dt><dd>12-345-6789</dd></div>')
  })

  it('renders no D-U-N-S line and warns when the environment value is missing', async () => {
    vi.stubEnv('VITE_COMPANY_DUNS', '')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { CompanyIdentity } = await import('./CompanyIdentity')

    const markup = renderToStaticMarkup(<CompanyIdentity variant="legal" />)

    expect(markup).not.toContain('D-U-N-S Number')
    expect(warn).toHaveBeenCalledOnce()
  })

  it('renders the D&B-provided seal iframe with an accessible title', () => {
    const markup = renderToStaticMarkup(<DunsRegisteredSeal />)

    expect(markup).toContain('src="https://dunsregistered.dnb.com/SealAuthentication.aspx?Cid=1"')
    expect(markup).toContain('title="Dun &amp; Bradstreet D-U-N-S Registered Seal"')
    expect(markup).toContain('width="114" height="97"')
    expect(markup).toContain('referrerPolicy="origin"')
  })
})
