import { describe, expect, it } from 'vitest'
import { maxUploadBytesForContentType, uploadRelativePath, uploadTypeMatchesPath } from './uploads.js'

describe('uploadRelativePath', () => {
  it('rejects traversal and absolute paths instead of repairing them', () => {
    expect(uploadRelativePath('../other-user/file.pdf')).toBeNull()
    expect(uploadRelativePath('docs/../../secret.pdf')).toBeNull()
    expect(uploadRelativePath('..\\..\\secret.pdf')).toBeNull()
    expect(uploadRelativePath('/etc/passwd')).toBeNull()
    expect(uploadRelativePath('\\\\server\\share\\file.pdf')).toBeNull()
    expect(uploadRelativePath('a//b.pdf')).toBeNull()
    expect(uploadRelativePath('')).toBeNull()
  })
  it('keeps ordinary document paths and replaces unsafe characters', () => {
    expect(uploadRelativePath('license/front.pdf')).toBe('license/front.pdf')
    expect(uploadRelativePath('my license (1).pdf')).toBe('my-license--1-.pdf')
  })
})

describe('upload content-type consistency', () => {
  it('accepts matching MIME and extension pairs', () => {
    expect(uploadTypeMatchesPath('application/pdf', 'docs/license.pdf')).toBe(true)
    expect(uploadTypeMatchesPath('image/jpeg', 'photos/selfie.jpg')).toBe(true)
  })

  it('rejects mismatched or executable extensions', () => {
    expect(uploadTypeMatchesPath('application/pdf', 'docs/license.exe')).toBe(false)
    expect(uploadTypeMatchesPath('image/png', 'docs/license.pdf')).toBe(false)
  })
})

describe('upload size limits', () => {
  it('limits images to 5 MB while allowing documents up to 10 MB', () => {
    expect(maxUploadBytesForContentType('image/jpeg')).toBe(5 * 1024 * 1024)
    expect(maxUploadBytesForContentType('image/png')).toBe(5 * 1024 * 1024)
    expect(maxUploadBytesForContentType('application/pdf')).toBe(10 * 1024 * 1024)
    expect(maxUploadBytesForContentType('application/msword')).toBe(10 * 1024 * 1024)
  })
})
