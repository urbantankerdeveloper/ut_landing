import { supabase } from '../supabase.js'

const maxImageBytes = 5 * 1024 * 1024
const maxDocumentBytes = 10 * 1024 * 1024
const signatures: Record<string, { contentType: string; matches: (bytes: Uint8Array) => boolean }> = {
  jpg: { contentType: 'image/jpeg', matches: (bytes) => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  jpeg: { contentType: 'image/jpeg', matches: (bytes) => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  png: { contentType: 'image/png', matches: (bytes) => Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  webp: { contentType: 'image/webp', matches: (bytes) => bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF' && Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP' },
  pdf: { contentType: 'application/pdf', matches: (bytes) => Buffer.from(bytes.subarray(0, 5)).toString('ascii') === '%PDF-' },
  doc: { contentType: 'application/msword', matches: (bytes) => Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) },
  docx: {
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    matches: (bytes) => {
      if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return false
      const archive = Buffer.from(bytes)
      return archive.includes(Buffer.from('[Content_Types].xml')) && archive.includes(Buffer.from('word/'))
    },
  },
}

export type StorageUploadInspection =
  | { valid: true; contentType: string; size: number }
  | { valid: false; reason: 'unavailable' | 'empty' | 'extension' | 'size' | 'signature' | 'content-type' }

export function inspectUploadBytes(path: string, bytes: Uint8Array, expectedContentType?: string): StorageUploadInspection {
  const extension = path.toLowerCase().split('.').pop() ?? ''
  const signature = signatures[extension]
  if (!signature) return { valid: false, reason: 'extension' }
  if (bytes.length === 0) return { valid: false, reason: 'empty' }
  const maxBytes = signature.contentType.startsWith('image/') ? maxImageBytes : maxDocumentBytes
  if (bytes.length > maxBytes) return { valid: false, reason: 'size' }
  if (!signature.matches(bytes)) return { valid: false, reason: 'signature' }
  if (expectedContentType && expectedContentType !== signature.contentType) return { valid: false, reason: 'content-type' }
  return { valid: true, contentType: signature.contentType, size: bytes.length }
}

export async function inspectStoredUpload(path: string, expectedContentType?: string): Promise<StorageUploadInspection> {
  const { data, error } = await supabase.storage.from('urban-tanker-documents').download(path)
  if (error || !data) return { valid: false, reason: 'unavailable' }
  return inspectUploadBytes(path, new Uint8Array(await data.arrayBuffer()), expectedContentType)
}
