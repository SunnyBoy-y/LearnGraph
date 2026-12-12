import { afterEach, expect, it, vi } from 'vitest'
import { saveStickerArchive } from './sticker-download'

const downloadStickerPack = vi.hoisted(() => vi.fn())
vi.mock('@/api/stickers', () => ({ downloadStickerPack }))
afterEach(() => { Reflect.deleteProperty(window, 'LearnGraphNative'); vi.clearAllMocks() })

it('streams a server sticker archive without first buffering it in the WebView', async () => {
  const download = vi.fn()
  Object.assign(window, { LearnGraphNative: { download } })
  await saveStickerArchive('pack/id', 'large:pack', true)
  expect(download).toHaveBeenCalledWith(`${location.origin}/api/v1/stickers/market/pack%2Fid/download`, 'large-pack.zip')
  expect(downloadStickerPack).not.toHaveBeenCalled()
})
