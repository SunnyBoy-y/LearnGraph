/**
 * 移动端原生下载通道（手机 App WebView 环境）。
 *
 * WebView 的 setDownloadListener 只接管「真实 URL」下载；网页端用
 * URL.createObjectURL + <a download> 触发的 blob 下载在 WebView 里是
 * blob: 协议，原生 OkHttp 无法请求 → 内置下载器失败。此模块在存在
 * window.LearnGraphNative（原生注册的 JS bridge）时，把下载交给原生：
 *  - download(url, name)：真实 URL → 原生 OkHttp 下载（同源自动附 Bearer）
 *  - 新 APK：纯前端 Blob 由注入的 256 KiB 分块通道落盘，上限 2 GiB
 *  - saveBase64(dataUrl, name)：旧 APK 保留 20 MiB 的整份 base64 安全回退
 * 桌面浏览器无 bridge，自动回退原有 blob 下载逻辑。
 */

interface NativeDownloadBridge {
  download?: (url: string, fileName?: string) => void
  saveBase64?: (dataUrl: string, fileName?: string) => void
}

type NativeBlobSaver = ((blob: Blob, fileName: string, sourceUrl?: string) => Promise<void>) & { maxBytes?: number }
export const NATIVE_EXPORT_MAX_BYTES = 2 * 1024 * 1024 * 1024

function nativeBlobSaver(): NativeBlobSaver | undefined {
  return typeof window === 'undefined' ? undefined
    : (window as unknown as { __lgNativeSaveBlob?: NativeBlobSaver }).__lgNativeSaveBlob
}

export function nativeLargeDownloadSupported(): boolean {
  return (nativeBlobSaver()?.maxBytes ?? 0) >= NATIVE_EXPORT_MAX_BYTES
}

const SAVE_BASE64_MAX_BYTES = 20 * 1024 * 1024 // 20 MiB，防止超大字符串撑爆 bridge

function nativeBridge(): NativeDownloadBridge | null {
  try {
    if (typeof window === 'undefined') return null
    return (
      window as unknown as { LearnGraphNative?: NativeDownloadBridge }
    ).LearnGraphNative ?? null
  } catch {
    return null
  }
}

/** WebView 原生通道是否可用 */
export function nativeDownloadSupported(): boolean {
  return Boolean(nativeBridge()?.download)
}

/** 把相对 API 路径解析为同源绝对 URL（原生下载需要完整地址） */
export function toAbsoluteApiUrl(path: string): string {
  try {
    return new URL(path, window.location.origin).href
  } catch {
    return path
  }
}

/**
 * 真实 URL 下载：优先走原生通道，返回 true 表示已交给原生。
 * 未命中原生（桌面浏览器 / 桥缺失）返回 false，调用方按原逻辑处理。
 */
export function downloadViaNative(url: string, fileName?: string): boolean {
  const bridge = nativeBridge()
  if (!bridge?.download) return false
  try {
    bridge.download(url, fileName)
    return true
  } catch {
    return false
  }
}

/**
 * 有服务器来源时优先直接下载 URL；网页生成的 Blob 优先使用有界分块通道。
 * 旧 APK 才回退整份 base64；返回 false 时调用方保留原浏览器回退行为。
 */
export async function saveBlobViaNative(
  blob: Blob,
  fileName: string,
  sourceUrl?: string,
): Promise<boolean> {
  if (sourceUrl && downloadViaNative(toAbsoluteApiUrl(sourceUrl), fileName)) return true
  const saver = nativeBlobSaver()
  if (saver) {
    try {
      await saver(blob, fileName)
      return true
    } catch { return false }
  }
  return new Promise((resolve) => {
    const bridge = nativeBridge()
    if (!bridge?.saveBase64) {
      resolve(false)
      return
    }
    if (blob.size > SAVE_BASE64_MAX_BYTES) {
      resolve(false)
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      try {
        const dataUrl = String(reader.result ?? '')
        if (!dataUrl.startsWith('data:')) {
          resolve(false)
          return
        }
        bridge.saveBase64!(dataUrl, fileName)
        resolve(true)
      } catch {
        resolve(false)
      }
    }
    reader.onerror = () => resolve(false)
    reader.readAsDataURL(blob)
  })
}
