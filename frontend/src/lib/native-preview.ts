export const NATIVE_PREVIEW_RUNTIME = 'windows-native-preview-v1';
const NATIVE_PREVIEW_RUNTIMES = new Set([NATIVE_PREVIEW_RUNTIME, 'macos-native-preview-v1']);

export function isNativePreviewRuntime(value: unknown): boolean {
  return typeof value === 'string' && NATIVE_PREVIEW_RUNTIMES.has(value);
}

/** Accept the native worker's live preview only in a registered desktop host. */
export function nativePreviewUrl(data: Record<string, unknown>, nativeRuntime: boolean): string | null {
  if (!nativeRuntime || !isNativePreviewRuntime(data.runtime) || data.origin_verified !== true ||
      typeof data.native_preview_id !== 'string' || !data.native_preview_id.trim() ||
      typeof data.artifact_url !== 'string') return null;
  try {
    const url = new URL(data.artifact_url);
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
        url.username || url.password || !url.port) return null;
    return url.href;
  } catch {
    return null;
  }
}
