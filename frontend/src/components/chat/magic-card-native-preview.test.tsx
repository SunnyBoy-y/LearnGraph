import { act, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestQueryClient, renderWithProviders } from '@/test/render';
import { nativePreviewUrl, NATIVE_PREVIEW_RUNTIME } from '@/lib/native-preview';
import * as runtimeBridge from '@/lib/sandbox-runtime-bridge';
import { MessageHistoryContext } from './message-history-context';
import { MagicCardHost } from './magic-card-host';

const data = { title: 'Native canvas', runtime: NATIVE_PREVIEW_RUNTIME, origin_verified: true,
  native_preview_id: 'preview-one', artifact_url: 'http://127.0.0.1:54321/native/token/index.html',
  height_mode: 'fixed', preferred_height: 520, status: 'ready' };

afterEach(() => vi.useRealTimers());

function renderNative(nativeRuntime: 'windows' | null = 'windows', extra: Record<string, unknown> = {}, history = false) {
  const queryClient = createTestQueryClient();
  queryClient.setQueryData(['deployment-profile'], { deployment_profile: 'personal_desktop', native_runtime: nativeRuntime });
  return renderWithProviders(
    <MessageHistoryContext.Provider value={history}><MagicCardHost data={{ ...data, ...extra }} /></MessageHistoryContext.Provider>,
    { queryClient },
  );
}

describe('native preview URL validation', () => {
  it('requires a registered desktop host', () => {
    expect(nativePreviewUrl(data, false)).toBeNull();
    expect(nativePreviewUrl(data, true)).toBe(data.artifact_url);
  });

  it.each([
    { runtime: 'react-sandbox-v1' }, { origin_verified: false }, { native_preview_id: '' },
    { artifact_url: 'http://example.com:54321/index.html' },
    { artifact_url: 'http://127.0.0.1.example.com:54321/index.html' },
    { artifact_url: 'https://example.com/index.html' },
    { artifact_url: 'http://user:password@127.0.0.1:54321/index.html' },
    { artifact_url: 'http://127.0.0.1/index.html' }, { artifact_url: 'file:///C:/preview/index.html' },
    { artifact_url: 'javascript:alert(1)' },
  ])('rejects invalid native metadata %j', extra => {
    expect(nativePreviewUrl({ ...data, ...extra }, true)).toBeNull();
  });
});

describe('native canvas rendering', () => {
  it('loads a verified loopback preview, attaches its bridge, and keeps ordinary pages alive without a heartbeat', () => {
    vi.useFakeTimers();
    const bridge = vi.spyOn(runtimeBridge, 'createSandboxRuntimeBridge');
    renderNative();
    const frame = screen.getByTitle('Native canvas 隔离运行时');
    expect(frame).toHaveAttribute('src', data.artifact_url);
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    expect(frame.style.height).toBe('520px');
    expect(bridge).toHaveBeenCalledWith(frame, expect.objectContaining({ nativePreviewUrl: data.artifact_url }));
    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTitle('Native canvas 隔离运行时')).toBe(frame);
  });

  it('rejects native loopback previews on Web even when the deployment profile is personal_desktop', () => {
    renderNative(null);
    expect(screen.queryByTitle('Native canvas 隔离运行时')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('rejects a native marker pointing to HTTPS outside loopback', () => {
    renderNative('windows', { artifact_url: 'https://example.com/preview' });
    expect(screen.queryByTitle('Native canvas 隔离运行时')).not.toBeInTheDocument();
  });

  it('keeps historical native preview URLs inactive', () => {
    renderNative('windows', {}, true);
    expect(screen.queryByTitle('Native canvas 隔离运行时')).not.toBeInTheDocument();
  });

});
