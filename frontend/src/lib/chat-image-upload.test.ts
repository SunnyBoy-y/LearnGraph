import { afterEach, describe, expect, it, vi } from 'vitest'
import { compressChatImage } from './chat-image-upload'

const threshold = 8 * 1024 * 1024

function image(header: number[], size = threshold + 1, name = 'wrong.jpg') {
  const buffer = new Uint8Array(64)
  buffer.set(header)
  const file = new File([buffer], name, { type: 'image/jpeg', lastModified: 123 })
  Object.defineProperty(file, 'size', { value: size })
  vi.spyOn(file, 'slice').mockReturnValue({ arrayBuffer: async () => buffer.buffer } as Blob)
  return file
}

function browser(width = 6000, height = 3000) {
  const close = vi.fn()
  const decode = vi.fn().mockResolvedValue({ width, height, close })
  vi.stubGlobal('createImageBitmap', decode)
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback, type) => {
    callback(new Blob(['compressed'], { type }))
  })
  return { decode, close, drawImage, encode }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('chat image upload compression', () => {
  it('preserves files exactly at 8 MiB and does not flatten animations or unsupported formats', async () => {
    const { decode } = browser()
    const animatedWebp = Array.from(new TextEncoder().encode('RIFF....WEBPVP8X....\x02'))
    for (const file of [
      image([255, 216], threshold), image([71, 73, 70]), image(animatedWebp),
      image([137,80,78,71,13,10,26,10,0,0,0,0,97,99,84,76]),
      image([255,216], threshold + 1, 'blocked.exe'),
    ]) expect(await compressChatImage(file)).toBe(file)
    expect(decode).not.toHaveBeenCalled()
  })

  it('uses the actual PNG header, keeps alpha and fits the long side without stretching', async () => {
    const { decode, close, drawImage, encode } = browser()
    const file = image([137,80,78,71,13,10,26,10,0,0,0,0,73,68,65,84])
    const result = await compressChatImage(file)
    expect(result).toMatchObject({ type: 'image/png', name: 'wrong.png', lastModified: 123 })
    expect(result.size).toBeLessThan(file.size)
    expect(decode.mock.calls[0][1]).toEqual({ imageOrientation: 'from-image' })
    expect(drawImage.mock.calls[0].slice(1)).toEqual([0, 0, 4096, 2048])
    expect(encode.mock.calls[0][1]).toBe('image/png')
    expect(close).toHaveBeenCalledOnce()
  })

  it('never upscales and returns the same File on a failed decode, empty or larger encoding', async () => {
    const { decode, drawImage, encode, close } = browser(20, 12)
    const file = image([255,216])
    decode.mockRejectedValueOnce(new Error('decoder unavailable'))
    expect(await compressChatImage(file)).toBe(file)
    encode.mockImplementationOnce(callback => callback(null))
    expect(await compressChatImage(file)).toBe(file)
    expect(drawImage.mock.calls[0].slice(1)).toEqual([0, 0, 20, 12])
    encode.mockImplementation(callback => callback({ size: file.size + 1 } as Blob))
    expect(await compressChatImage(file)).toBe(file)
    expect(close).toHaveBeenCalledTimes(2)
  })
})
