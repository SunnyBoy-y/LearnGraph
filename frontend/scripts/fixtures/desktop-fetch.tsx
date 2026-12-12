import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { apiClient } from '@/api/client';
import { SandboxedHtmlFrame } from '@/components/resources/sandboxed-html-frame';
import { MagicCardHost } from '@/components/chat/magic-card-host';
import { SearchFetchPage } from '@/features/settings/search-fetch-page';
import { setLocalePreference } from '@/lib/i18n';
import '@/index.css';

const params = new URLSearchParams(location.search);
const web = params.has('web');
const browser = params.get('browser') ?? 'edge';
const legacy = params.has('legacy');
const htmlPreview = params.get('view') === 'html';
const nativePreview = params.get('view') === 'native';
setLocalePreference('zh-CN');
document.documentElement.classList.toggle('dark', params.has('dark'));

let settings = {
  sandbox_enabled: true, priority: ['sandbox', 'remote', 'hosted'], persisted: true,
  global_sandbox_gate: false, egress_enabled: true, allowlist_count: 0, allow_all: true,
  image_available: false, sandbox_effective: false, remote_configured: false,
  hosted_configured: false, effective_channel: web || legacy ? null : 'native',
  ...(!legacy ? {
    native_effective: !web, native_browser_available: !web && browser !== 'missing',
    native_browser_name: web || browser === 'missing' || browser === 'unnamed'
      ? null : browser === 'chrome' ? 'Google Chrome' : 'Microsoft Edge',
  } : {}),
};

window.__desktopFetchPreviewWrites = [];
window.__desktopFetchPreviewRelays = [];
apiClient.get = (async (path: string) => {
  switch (path) {
    case '/deployment/profile':
      return { deployment_profile: 'personal_desktop',
        native_runtime: web ? null : 'windows' };
    case '/fetch-authorizations/settings': return structuredClone(settings);
    case '/settings': return [];
    case '/fetch-authorizations/user-policy':
      return { allowed_domains: [], allow_without_confirmation: false };
    case '/egress-approvals':
    case '/fetch-authorizations':
    case '/sandbox-net/audit': return { items: [], total: 0, offset: 0, limit: 20 };
    case '/browser-profiles': return { items: [] };
    default: throw new Error(`Unexpected preview API GET ${path}`);
  }
}) as typeof apiClient.get;
apiClient.put = (async (path: string, payload: Record<string, unknown>) => {
  if (path !== '/fetch-authorizations/settings') throw new Error(`Unexpected preview API PUT ${path}`);
  window.__desktopFetchPreviewWrites.push(structuredClone(payload));
  settings = { ...settings, ...payload };
  return structuredClone(settings);
}) as typeof apiClient.put;
apiClient.post = (async (path: string, payload: unknown) => {
  if (path !== '/sandbox-net/proxy') throw new Error(`Unexpected preview API POST ${path}`);
  window.__desktopFetchPreviewRelays.push(payload);
  return { status: 200, content_type: 'application/json', size_bytes: 29,
    body_base64: btoa(JSON.stringify({ value: 'native-preview-ok' })) };
}) as typeof apiClient.post;

const html = `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="font:16px system-ui;padding:24px">
<h1>HTML preview</h1><button id="load">Fetch sample data</button>
<p id="result">Ready</p><script>
document.getElementById('load').onclick = async function () {
  try {
    const response = await fetch('https://example.test/desktop-preview');
    const data = await response.json();
    document.getElementById('result').textContent = data.value;
  } catch (error) { document.getElementById('result').textContent = error.message; }
};
</script></body></html>`;
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
});
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={['/w/preview-workspace/settings/search']}>
      <header className="flex flex-wrap items-center gap-4 border-b bg-background px-6 py-3 text-xs text-muted-foreground">
        <span>LearnGraph · real components · controlled API data</span>
        <a href="?">Desktop / Edge</a>
        <a href="?browser=chrome">Chrome</a>
        <a href="?browser=missing">Browser unavailable</a>
        <a href="?legacy">Older backend</a>
        <a href="?web">Web</a>
        <a href="?view=html">HTML preview</a>
        <a href="?view=native">Native canvas</a>
        <a href={`?${new URLSearchParams({ ...Object.fromEntries(params), dark: '' })}`}>Dark</a>
      </header>
      <main className="mx-auto max-w-5xl p-6 text-foreground">
        {nativePreview ? (
          <MagicCardHost data={{ title: 'Native app canvas', runtime: 'windows-native-preview-v1',
            origin_verified: true, native_preview_id: 'preview-fixture',
            artifact_url: params.get('nativeUrl') || 'http://127.0.0.1:5226/native/index.html',
            height_mode: 'fixed', preferred_height: 520, status: 'ready',
            viewport: { mode: 'inline', height_mode: 'fixed', preferred_height: 520, max_height: 900 } }} />
        ) : htmlPreview ? (
          <section className="space-y-4">
            <h1 className="text-xl font-semibold">Shared HTML preview</h1>
            <p className="text-sm text-muted-foreground">The network button uses the real iframe bridge with a controlled API response.</p>
            <SandboxedHtmlFrame html={html} title="Desktop HTML preview" network className="h-96 w-full rounded-xl border bg-white" />
          </section>
        ) : (
          <Routes><Route path="/w/:workspaceId/settings/search" element={<SearchFetchPage />} /></Routes>
        )}
      </main>
    </MemoryRouter>
  </QueryClientProvider>,
);
