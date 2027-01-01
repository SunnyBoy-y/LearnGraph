import { fileExtension, isImageNameOrMime, SPECIAL_BINARY_EXTENSIONS } from './chat-attachment-policy'

const MIB = 1024 * 1024
const TARGET = 4 * MIB
const MAX_EDGE = 4096

// Only flatten known single-frame rasters. File.type and the extension can both
// be wrong; animated and high-bit-depth inputs belong to the server decoder.
async function staticRaster(file: File) {
  const header = new DataView(await file.slice(0, 64 * 1024).arrayBuffer())
  if (header.byteLength < 32) return null
  if (header.getUint16(0) === 0xffd8) return 'image/jpeg'
  if (header.getUint16(0) === 0x424d) return 'image/bmp'
  if (header.getUint32(0) === 0x52494646 && header.getUint32(8) === 0x57454250) {
    if (header.getUint32(12) === 0x56503858 && (header.getUint8(20) & 2)) return null
    return 'image/webp'
  }
  if (header.getUint32(0) !== 0x89504e47 || header.getUint8(24) > 8) return null
  for (let offset = 8; offset + 8 <= header.byteLength; offset += header.getUint32(offset) + 12) {
    const kind = header.getUint32(offset + 4)
    if (kind === 0x6163544c) return null // acTL
    if (kind === 0x49444154) return 'image/png' // IDAT
  }
  return null
}

function encode(canvas: HTMLCanvasElement, type: string, quality: number) {
  return new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, quality))
}

export async function compressChatImage(file: File, signal?: AbortSignal): Promise<File> {
  if (file.size <= 8 * MIB || !isImageNameOrMime(file.name, file.type) ||
      SPECIAL_BINARY_EXTENSIONS.has(fileExtension(file.name)) || typeof createImageBitmap !== 'function') return file
  let bitmap: ImageBitmap | undefined
  let canvas: HTMLCanvasElement | undefined
  try {
    const source = await staticRaster(file)
    if (!source || signal?.aborted) return file
    bitmap = await createImageBitmap(file.slice(0, file.size, source), { imageOrientation: 'from-image' })
    const { width, height } = bitmap
    if (!width || !height || width * height > 80_000_000 || signal?.aborted) return file
    canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    if (!context) return file
    let scale = Math.min(1, MAX_EDGE / Math.max(width, height))
    let best: Blob = file
    for (let attempt = 0; attempt < 4 && !signal?.aborted; attempt++) {
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      context.imageSmoothingQuality = 'high'
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      const type = source === 'image/jpeg' ? 'image/jpeg'
        : source === 'image/png' && attempt === 0 ? 'image/png' : 'image/webp'
      const result = await encode(canvas, type, attempt < 2 ? .92 : .85)
      if (!result?.size) break
      if (result.size < best.size) best = result
      if (best.size <= TARGET) break
      if (type !== 'image/png') scale *= Math.max(.55, Math.min(.85, Math.sqrt(TARGET / best.size)))
    }
    if (best === file || signal?.aborted) return file
    const extension = best.type === 'image/jpeg' ? 'jpg' : best.type === 'image/webp' ? 'webp' : 'png'
    const name = file.name.replace(/\.[^.]+$/, '') || 'image'
    return new File([best], `${name.slice(0, 249)}.${extension}`, { type: best.type, lastModified: file.lastModified })
  } catch {
    // A WebView may lack a decoder, a canvas encoder or sufficient GPU memory.
    return file
  } finally {
    bitmap?.close()
    if (canvas) canvas.width = canvas.height = 0
  }
}
