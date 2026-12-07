import { describe, expect, it } from 'vitest'
import { inspectUploadBytes } from './storageUploads.js'

describe('uploaded object byte validation', () => {
  it('accepts supported formats only when their extension, signature, and declared MIME agree', () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(inspectUploadBytes('license.png', png, 'image/png')).toEqual({
      valid: true,
      contentType: 'image/png',
      size: 8,
    })
    expect(inspectUploadBytes('license.pdf', Buffer.from('%PDF-1.7'), 'application/pdf').valid).toBe(true)
  })

  it('rejects mismatched extensions, MIME declarations, and malformed bytes', () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(inspectUploadBytes('license.pdf', png).valid).toBe(false)
    expect(inspectUploadBytes('license.png', png, 'image/jpeg')).toMatchObject({ valid: false, reason: 'content-type' })
    expect(inspectUploadBytes('license.exe', png)).toMatchObject({ valid: false, reason: 'extension' })
  })

  it('enforces a 5 MB image cap and 10 MB document cap from stored bytes', () => {
    const oversizedImage = new Uint8Array(5 * 1024 * 1024 + 1)
    oversizedImage.set([0xff, 0xd8, 0xff])
    const oversizedPdf = new Uint8Array(10 * 1024 * 1024 + 1)
    oversizedPdf.set(Buffer.from('%PDF-'))

    expect(inspectUploadBytes('photo.jpg', oversizedImage)).toMatchObject({ valid: false, reason: 'size' })
    expect(inspectUploadBytes('file.pdf', oversizedPdf)).toMatchObject({ valid: false, reason: 'size' })
  })
})
