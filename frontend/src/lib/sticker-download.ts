import { downloadBlobInBrowser } from "@/lib/browser-download";
import { downloadStickerPack } from '@/api/stickers';
import { saveBlobViaNative, nativeDownloadSupported, downloadViaNative, toAbsoluteApiUrl } from './native-download';

export async function saveStickerArchive(id: string, name: string, market = false) {
  const safeName = Array.from(name).filter(character => character.charCodeAt(0) >= 32).join('').replace(/[<>:"/\\|?*]/g, '-').slice(0, 80) || 'learngraph-stickers';
  const filename = `${safeName}.zip`;
  if (downloadViaNative(toAbsoluteApiUrl(`/api/v1/stickers/${market ? 'market' : 'packs'}/${encodeURIComponent(id)}/download`), filename)) return;
  const blob = await downloadStickerPack(id, market);
  if (await saveBlobViaNative(blob, filename)) return;
  if (nativeDownloadSupported()) throw new Error('移动端保存失败，请在桌面浏览器下载');
  downloadBlobInBrowser(blob, filename, 60_000);
}
