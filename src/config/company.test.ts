import { describe, expect, it } from 'vitest'
import { companyConfig, formatDuns, getOrganizationJsonLd, normalizeDuns } from './company'

describe('company D-U-N-S helpers', () => {
  it.each([
    ['123456789', '123456789'],
    ['12 345 6789', '123456789'],
    ['12-345-6789', '123456789'],
  ])('normalizes %s', (value, expected) => {
    expect(normalizeDuns(value)).toBe(expected)
  })

  it.each([
    ['123456789', '12-345-6789'],
    ['12 345 6789', '12-345-6789'],
    ['12-345-6789', '12-345-6789'],
  ])('formats %s', (value, expected) => {
    expect(formatDuns(value)).toBe(expected)
  })

  it.each(['12345678', '1234567890', '12345A789', '', undefined])('rejects %s', (value) => {
    expect(normalizeDuns(value)).toBeNull()
    expect(formatDuns(value)).toBeNull()
  })

  it('omits an invalid D-U-N-S from organization JSON-LD', () => {
    const jsonLd = getOrganizationJsonLd({
      ...companyConfig,
      duns: 'invalid',
    })

    expect(jsonLd).not.toHaveProperty('duns')
  })
})
