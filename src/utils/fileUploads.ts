const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024
const MAX_IMAGE_SIDE = 1920
export const MAX_UPLOAD_COUNT = 10

export const uploadMimeTypes = {
  images: ['image/jpeg', 'image/png', 'image/webp'],
  documents: [
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],
} as const

type FileRule = {
  mime: string
  extensions: readonly string[]
  maxBytes: number
  signature?: (bytes: Uint8Array) => boolean
}

const fileRules: readonly FileRule[] = [
  {
    mime: 'image/jpeg',
    extensions: ['.jpg', '.jpeg'],
    maxBytes: MAX_IMAGE_BYTES,
    signature: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  },
  {
    mime: 'image/png',
    extensions: ['.png'],
    maxBytes: MAX_IMAGE_BYTES,
    signature: (bytes) => bytes.length >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a,
  },
  {
    mime: 'image/webp',
    extensions: ['.webp'],
    maxBytes: MAX_IMAGE_BYTES,
    signature: (bytes) => String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
      && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP',
  },
  {
    mime: 'application/pdf',
    extensions: ['.pdf'],
    maxBytes: MAX_DOCUMENT_BYTES,
    signature: (bytes) => String.fromCharCode(...bytes.slice(0, 5)) === '%PDF-',
  },
  { mime: 'application/msword', extensions: ['.doc'], maxBytes: MAX_DOCUMENT_BYTES },
  {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extensions: ['.docx'],
    maxBytes: MAX_DOCUMENT_BYTES,
  },
]

function extensionOf(name: string) {
  const index = name.lastIndexOf('.')
  return index < 0 ? '' : name.slice(index).toLowerCase()
}

function matchingRule(file: File, allowedMimeTypes: readonly string[]) {
  const extension = extensionOf(file.name)
  return fileRules.find((rule) =>
    rule.mime === file.type
    && allowedMimeTypes.includes(rule.mime)
    && rule.extensions.includes(extension),
  )
}

async function sniffSignature(file: File, rule: FileRule) {
  if (!rule.signature) return true
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  return rule.signature(bytes)
}

async function downscaleImage(file: File) {
  if (typeof createImageBitmap !== 'function' && file.size <= 2 * 1024 * 1024) return file
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error('This image could not be opened. Choose a JPEG, PNG or WebP image.')
  }
  try {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height))
    if (scale === 1 && file.size <= 2 * 1024 * 1024) return file
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('This image could not be prepared. Choose another image.')
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, file.type, file.type === 'image/png' ? undefined : 0.82)
    })
    if (!blob) throw new Error('This image could not be prepared. Choose another image.')
    return new File([blob], file.name, { type: file.type, lastModified: file.lastModified })
  } finally {
    bitmap.close()
  }
}

export async function validateAndPrepareFile(
  file: File,
  allowedMimeTypes: readonly string[] = uploadMimeTypes.documents,
): Promise<File> {
  const rule = matchingRule(file, allowedMimeTypes)
  if (!rule) throw new Error('This file type or extension is not allowed.')
  if (file.size > rule.maxBytes) {
    const limit = rule.maxBytes / (1024 * 1024)
    throw new Error(`This ${rule.mime.startsWith('image/') ? 'image' : 'document'} is larger than ${limit} MB.`)
  }
  if (!await sniffSignature(file, rule)) {
    throw new Error('The file contents do not match its file type.')
  }
  const prepared = rule.mime.startsWith('image/') ? await downscaleImage(file) : file
  if (prepared.size > rule.maxBytes) {
    const limit = rule.maxBytes / (1024 * 1024)
    throw new Error(`This ${rule.mime.startsWith('image/') ? 'image' : 'document'} is larger than ${limit} MB after preparation.`)
  }
  return prepared
}

export async function validateAndPrepareFiles(
  files: readonly File[],
  allowedMimeTypes: readonly string[] = uploadMimeTypes.documents,
  maxCount = MAX_UPLOAD_COUNT,
): Promise<File[]> {
  if (files.length > maxCount) throw new Error(`Choose no more than ${maxCount} files.`)
  return Promise.all(files.map((file) => validateAndPrepareFile(file, allowedMimeTypes)))
}
