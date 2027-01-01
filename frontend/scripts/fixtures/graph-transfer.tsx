import { graphs, workspace } from './graph-transfer-mock';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { GraphWorkspacePage } from '@/features/graph/graph-pages';
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value';
import { TooltipProvider } from '@/components/ui/tooltip';
import { workspaceQueryKey } from '@/lib/query-keys';
import { applyLocale } from '@/lib/i18n';
import '@/index.css';
import '@xyflow/react/dist/style.css';

// Synthetic data, actual production page/components. No live workspace writes.
const params = new URLSearchParams(location.search);
applyLocale('zh-CN');
document.documentElement.classList.toggle('dark', params.has('dark'));
const before = params.has('before');
const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
client.setQueryData(workspaceQueryKey(workspace, 'graphs'), graphs);
client.setQueryData(workspaceQueryKey(workspace, 'goals'), []);
client.setQueryData(workspaceQueryKey(workspace, 'graph', 'os'), graphs[0]);
const unavailable = async (): Promise<never> => { throw new Error('Preview only'); };
const auth: AuthContextValue = {
  authenticated: false, username: '', avatarUrl: null, workspaceId: workspace, userId: '', workspaceName: '', isSystemAdmin: false, effectivePermissions: [], mustChangePassword: null,
  updateProfile: () => {}, setWorkspaceId: unavailable, login: unavailable, demoLogin: unavailable, register: unavailable, changePassword: unavailable, deleteAccount: unavailable, logout: unavailable,
};
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}><AuthContext.Provider value={auth}><TooltipProvider>
    {before ? <style>{'[data-graph-import] { display: none; }'}</style> : null}
    <div className="border-b bg-muted px-4 py-2 text-sm text-muted-foreground">本地预览 · 合成数据 · {before ? '改前入口重建（隐藏新增入口）' : '当前真实页面组件'} · 导入仅在当前预览内模拟</div>
    <MemoryRouter initialEntries={[`/w/${workspace}/graphs${params.has('graph') ? '/os' : ''}`]}>
      <Routes><Route path="/w/:workspaceId/graphs" element={<GraphWorkspacePage />} /><Route path="/w/:workspaceId/graphs/:graphId" element={<GraphWorkspacePage />} /></Routes>
    </MemoryRouter>
  </TooltipProvider></AuthContext.Provider></QueryClientProvider>,
);
