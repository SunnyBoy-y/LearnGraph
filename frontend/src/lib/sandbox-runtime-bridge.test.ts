import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSandboxRuntimeBridge } from './sandbox-runtime-bridge';

afterEach(() => vi.unstubAllGlobals());

describe('native preview filesystem relay', () => {
  it('reads live relative files without host credentials', async () => {
    const fetchFile = vi.fn().mockResolvedValue(new Response('{"value":1}', { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchFile);
    const iframe = document.createElement('iframe');
    document.body.append(iframe);
    const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
    const bridge = createSandboxRuntimeBridge(iframe, { nativePreviewUrl: 'http://127.0.0.1:54321/native/token/index.html' });
    try {
      window.dispatchEvent(new MessageEvent('message', { source: iframe.contentWindow,
        data: { lg: 1, kind: 'vfs.read', id: 1, path: './data.json' } }));
      await vi.waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({ id: 1, ok: true, status: 200 }), '*'));
      expect(fetchFile).toHaveBeenCalledWith('http://127.0.0.1:54321/native/token/data.json', { credentials: 'omit', referrerPolicy: 'no-referrer' });
    } finally { bridge.destroy(); iframe.remove(); }
  });

  it.each(['../secret.json', 'http://127.0.0.1:54322/data.json', '//example.com/file.json'])('rejects reads outside the live preview directory %s', async path => {
    const fetchFile = vi.fn();
    vi.stubGlobal('fetch', fetchFile);
    const iframe = document.createElement('iframe');
    document.body.append(iframe);
    const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
    const bridge = createSandboxRuntimeBridge(iframe, { nativePreviewUrl: 'http://127.0.0.1:54321/native/token/index.html' });
    try {
      window.dispatchEvent(new MessageEvent('message', { source: iframe.contentWindow,
        data: { lg: 1, kind: 'vfs.read', id: 1, path } }));
      await vi.waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({ id: 1, ok: false }), '*'));
      expect(fetchFile).not.toHaveBeenCalled();
    } finally { bridge.destroy(); iframe.remove(); }
  });
});
