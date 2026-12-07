import { describe, expect, it } from 'vitest'
import { lastThreeAddressComponents } from '../utils/addressPreview'

describe('lastThreeAddressComponents', () => {
  it('keeps only the final three comma-separated address parts', () => {
    expect(lastThreeAddressComponents(
      '514/1, Venkatachalapathy St, KNS Subramaniam Nagar, Pudur Privu, Tiruppur, Tamil Nadu 641604, India',
    )).toBe('Tiruppur, Tamil Nadu 641604, India')
  })

  it('returns all parts when an address has fewer than three', () => {
    expect(lastThreeAddressComponents('Chennai, Tamil Nadu')).toBe('Chennai, Tamil Nadu')
  })
})
