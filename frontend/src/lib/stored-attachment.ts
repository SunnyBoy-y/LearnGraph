/** Recognize only original file resources on our own authenticated API. */
export function storedAttachmentId(value: string, apiBaseUrl: string, pageOrigin = globalThis.location?.origin ?? "http://localhost"): string | null {
  try {
    const base = new URL(apiBaseUrl, pageOrigin);
    const source = new URL(value, pageOrigin);
    if (base.origin !== source.origin) return null;
    const prefix = base.pathname.replace(/\/$/, "") + "/files/";
    if (!source.pathname.startsWith(prefix)) return null;
    const match = /^([a-zA-Z0-9_-]{1,64})\/(?:content|stream)$/.exec(source.pathname.slice(prefix.length));
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}
