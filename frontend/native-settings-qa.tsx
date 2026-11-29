import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { AuthContext, type AuthContextValue } from './src/features/auth/auth-context-value';
import { authStore } from './src/api/auth-store';
import { NativeWidget } from './src/features/chat/native-widget';
import { AppearanceSettings } from './src/features/settings/appearance-settings';
import './src/index.css';

const workspaceId = 'native-settings-browser-qa';
authStore.setSession({ workspaceId, userId: 'qa', accessToken: 'fake' });
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const qaCards = [
  { widget: 'memory.policy', resource: { session_id: 'qa-session' } },
  { widget: 'models.functional_defaults', resource: { keys: ['models.default_vision'] } },
  { widget: 'provider.configuration' },
  { widget: 'billing.configuration' },
  { widget: 'extensions.configuration' },
];

const isMemoryPreview = new URLSearchParams(location.search).has('memory-preview');

function MemoryPreviewPage() {
  return (
    <main className="mx-auto max-w-2xl space-y-6 bg-background px-4 py-8 text-foreground">
      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">1. 对话默认简洁模式（启用记忆）</p>
        <NativeWidget interactive data={{ version: 1, state_mode: 'live', widget: 'memory.policy', resource: { session_id: 'preview-enable', intent: 'enable' } }} />
      </div>
      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">2. 简洁模式（工作区已关闭时的上级权限提示）</p>
        <NativeWidget interactive data={{ version: 1, state_mode: 'live', widget: 'memory.policy', resource: { session_id: 'preview-blocked', intent: 'enable' } }} />
      </div>
      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">3. 完整设置矩阵模式（桌面宽度）</p>
        <NativeWidget interactive data={{ version: 1, state_mode: 'live', widget: 'memory.policy', resource: { session_id: 'preview-matrix', intent: 'configure' } }} />
      </div>
      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">4. 容器级响应式（360px 窄对话栏自动切纵向行）</p>
        <div className="w-[360px] max-w-full">
          <NativeWidget interactive data={{ version: 1, state_mode: 'live', widget: 'memory.policy', resource: { session_id: 'preview-narrow', intent: 'configure' } }} />
        </div>
      </div>
    </main>
  );
}

function App() {
  const [appearance, showAppearance] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  if (isMemoryPreview) return <MemoryPreviewPage />;
  return <main className="mx-auto max-w-2xl space-y-3 p-4">
    <button type="button" onClick={() => showAppearance(!appearance)}>传统设置</button>
    <button type="button" onClick={() => setReadOnly(!readOnly)}>切换预览</button>
    {appearance && <AppearanceSettings />}
    <NativeWidget interactive={!readOnly} data={{ widget: 'native_settings', version: 1, state_mode: 'live', resource: { keys: ['appearance.theme', 'appearance.color_theme'], suggested_values: { 'appearance.theme': 'dark', 'appearance.color_theme': 'ocean' } } }} />
    <NativeWidget interactive={!readOnly} data={{ widget: 'native_settings', version: 1, state_mode: 'live', resource: { keys: [] } }} />
    {new URLSearchParams(location.search).has('management') && qaCards.map((card) => <NativeWidget key={card.widget} interactive={!readOnly} data={{ version: 1, state_mode: 'live', ...card }} />)}
  </main>;
}
createRoot(document.getElementById('root')!).render(<BrowserRouter><AuthContext.Provider value={{ workspaceId, userId: 'qa', effectivePermissions: ['workspace.manage', 'workspace.write'] } as AuthContextValue}><QueryClientProvider client={queryClient}><App /></QueryClientProvider></AuthContext.Provider></BrowserRouter>);
