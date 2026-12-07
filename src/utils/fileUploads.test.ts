import { describe, expect, it, vi } from 'vitest'
import {
  MAX_UPLOAD_COUNT,
  uploadMimeTypes,
  validateAndPrepareFile,
  validateAndPrepareFiles,
} from './fileUploads'

describe('file upload validation', () => {
  it('accepts a JPEG only when MIME, extension and signature agree', async () => {
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'proof.jpg', {
      type: 'image/jpeg',
    })

    await expect(validateAndPrepareFile(file, uploadMimeTypes.images)).resolves.toBe(file)
  })

  it('rejects extension mismatches and invalid file signatures', async () => {
    const mismatch = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'proof.png', {
      type: 'image/jpeg',
    })
    const badSignature = new File([new Uint8Array([0, 0, 0])], 'proof.jpg', {
      type: 'image/jpeg',
    })

    await expect(validateAndPrepareFile(mismatch, uploadMimeTypes.images)).rejects.toThrow(/type or extension/)
    await expect(validateAndPrepareFile(badSignature, uploadMimeTypes.images)).rejects.toThrow(/contents/)
  })

  it('enforces the file count and category size limits', async () => {
    const photo = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'large.jpg', {
      type: 'image/jpeg',
    })
    const files = Array.from({ length: MAX_UPLOAD_COUNT + 1 }, () => new File(['x'], 'a.pdf', {
      type: 'application/pdf',
    }))

    await expect(validateAndPrepareFile(photo, uploadMimeTypes.images)).rejects.toThrow(/larger than 5 MB/)
    await expect(validateAndPrepareFiles(files)).rejects.toThrow(/no more than 10/)
  })

  it('downscales large-dimension images before returning them', async () => {
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'large.jpg', {
      type: 'image/jpeg',
    })
    const close = vi.fn()
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 4000, height: 2000, close }))
    const drawImage = vi.fn()
    const toBlob = vi.fn((callback: BlobCallback) => callback(new Blob(['small'], { type: 'image/jpeg' })))
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`Unexpected element: ${tag}`)
        return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage }),
        toBlob,
        } as unknown as HTMLCanvasElement
      },
    })

    const result = await validateAndPrepareFile(file, uploadMimeTypes.images)

    expect(result).not.toBe(file)
    expect(drawImage).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
})
