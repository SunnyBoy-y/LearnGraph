import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadViaNative, nativeLargeDownloadSupported, NATIVE_EXPORT_MAX_BYTES, saveBlobViaNative } from './native-download'

afterEach(() => {
  Reflect.deleteProperty(window, 'LearnGraphNative')
  Reflect.deleteProperty(window, '__lgNativeSaveBlob')
})

describe('native large downloads', () => {
  it('prefers an ordinary server URL without reading or encoding a Blob', async () => {
    const download = vi.fn()
    const saver = vi.fn()
    Object.assign(window, { LearnGraphNative: { download }, __lgNativeSaveBlob: saver })
    const blob = Object.defineProperty({}, 'size', { get() { throw new Error('whole Blob must not be read') } }) as Blob
    expect(await saveBlobViaNative(blob, 'large.zip', '/api/v1/files/large/content')).toBe(true)
    expect(download).toHaveBeenCalledWith(`${location.origin}/api/v1/files/large/content`, 'large.zip')
    expect(saver).not.toHaveBeenCalled()
  })

  it('sends generated exports larger than 20 MiB to the bounded-memory saver', async () => {
    const saver = Object.assign(vi.fn().mockResolvedValue(undefined), { maxBytes: NATIVE_EXPORT_MAX_BYTES })
    Object.assign(window, { __lgNativeSaveBlob: saver })
    const blob = { size: 256 * 1024 * 1024 } as Blob
    expect(await saveBlobViaNative(blob, 'large.zip')).toBe(true)
    expect(saver).toHaveBeenCalledWith(blob, 'large.zip')
    expect(nativeLargeDownloadSupported()).toBe(true)
    expect(NATIVE_EXPORT_MAX_BYTES).toBe(2 * 1024 ** 3)
  })

  it('preserves the boolean fallback contract when saving fails or is cancelled', async () => {
    Object.assign(window, { __lgNativeSaveBlob: vi.fn().mockRejectedValue(new Error('cancelled')) })
    expect(await saveBlobViaNative(new Blob(['bytes']), 'file')).toBe(false)
  })

  it('does not send oversized strings through an older APK interface', async () => {
    const saveBase64 = vi.fn()
    Object.assign(window, { LearnGraphNative: { saveBase64 } })
    expect(await saveBlobViaNative({ size: 21 * 1024 * 1024 } as Blob, 'large')).toBe(false)
    expect(saveBase64).not.toHaveBeenCalled()
    expect(nativeLargeDownloadSupported()).toBe(false)
  })

  it('keeps browser fallback when no native channel exists', async () => {
    expect(downloadViaNative('/file', 'file')).toBe(false)
    expect(await saveBlobViaNative(new Blob(['bytes']), 'file')).toBe(false)
  })
})
