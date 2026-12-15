import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { apiClient } from '@/api/client';
import { renderWithProviders } from '@/test/render';
import type { WebFetchRuntimeSettings } from '@/types/fetch-authorization';
import { SearchFetchPage } from './search-fetch-page';

let nativeRuntime: 'windows' | null;
let runtime: WebFetchRuntimeSettings;

beforeEach(() => {
  nativeRuntime = 'windows';
  runtime = {
    sandbox_enabled: true, priority: ['sandbox', 'remote', 'hosted'], persisted: true,
    global_sandbox_gate: false, egress_enabled: false, allowlist_count: 0, allow_all: true,
    image_available: false, sandbox_effective: false, remote_configured: false,
    hosted_configured: false, effective_channel: 'native', native_effective: true,
    native_browser_available: true, native_browser_name: 'Microsoft Edge',
  };
  vi.spyOn(apiClient, 'get').mockImplementation(async path => {
    switch (path) {
      case '/deployment/profile':
        return { deployment_profile: 'personal_desktop', native_runtime: nativeRuntime };
      case '/fetch-authorizations/settings': return structuredClone(runtime);
      case '/settings': return [];
      case '/browser-profiles': return { items: [] };
      case '/fetch-authorizations/user-policy':
        return { allowed_domains: [], allow_without_confirmation: false };
      case '/egress-approvals':
      case '/fetch-authorizations':
      case '/sandbox-net/audit': return { items: [], total: 0, offset: 0, limit: 20 };
      default: throw new Error(`Unexpected API GET ${path}`);
    }
  });
});

function renderPage() {
  return renderWithProviders(
    <Routes><Route path="/w/:workspaceId/settings/search" element={<SearchFetchPage />} /></Routes>,
    { initialEntries: ['/w/fetch-test/settings/search'] },
  );
}

function openAdvanced(label: string) {
  const details = screen.getByText(label, { exact: true }).closest('details')!;
  details.open = true;
  fireEvent(details, new Event('toggle'));
  return details;
}

describe('desktop web fetch settings', () => {
  it.each(['Microsoft Edge', 'Google Chrome'])('shows the host and detected %s without container diagnostics', async name => {
    runtime.native_browser_name = name;
    renderPage();
    await screen.findByText('本机抓取：就绪');
    expect(screen.getByText(`已检测到 ${name}`)).toBeInTheDocument();
    expect(screen.getByText('网络访问：不拦截')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByText('拦截策略', { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText('审批队列', { exact: true })).not.toBeInTheDocument();
  });

  it('uses native_effective when the deployment profile has not reported a native runtime', async () => {
    nativeRuntime = null;
    renderPage();
    await screen.findByText('本机抓取：就绪');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('explains that the sandbox fetch gate does not apply to the native desktop', async () => {
    renderPage();
    await screen.findByText('本机抓取：就绪');
    expect(screen.getByRole('link', { name: '管理搜索服务连接' })).toHaveAttribute(
      'href', '/w/fetch-test/settings/models?role=search',
    );
    const channels = openAdvanced('其他抓取通道');
    expect(await within(channels).findByText(/本机抓取使用此电脑的网络/)).toBeInTheDocument();
    expect(within(channels).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps basic fetch ready when no browser is installed and refreshes detection', async () => {
    runtime.native_browser_available = false;
    runtime.native_browser_name = null;
    renderPage();
    await screen.findByText('未检测到 Chrome / Edge');
    expect(screen.getByText('本机抓取：就绪')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    runtime.native_browser_available = true;
    runtime.native_browser_name = 'Google Chrome';
    fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
    await screen.findByText('已检测到 Google Chrome');
  });

  it('uses a generic browser name when the backend reports availability without a name', async () => {
    runtime.native_browser_name = null;
    renderPage();
    await screen.findByText('已检测到 Chrome / Edge');
  });

  it('shows an unknown status for older desktop responses', async () => {
    delete runtime.native_effective;
    delete runtime.native_browser_available;
    delete runtime.native_browser_name;
    runtime.effective_channel = null;
    renderPage();
    await screen.findByText('本机抓取状态待更新');
    expect(screen.getByText('浏览器状态待更新')).toBeInTheDocument();
    expect(screen.queryByText('本机抓取：就绪')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('reports native unavailability and an explicit workspace policy accurately', async () => {
    runtime.native_effective = false;
    runtime.effective_channel = null;
    runtime.allow_all = false;
    renderPage();
    await screen.findByText('本机抓取：未就绪');
    expect(screen.getByText('网络访问：按工作区策略')).toBeInTheDocument();
    expect(screen.queryByText('本机抓取：就绪')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps advanced policies accessible and saves only the existing writable channel preferences', async () => {
    const put = vi.spyOn(apiClient, 'put').mockImplementation(async (_path, payload) => ({ ...runtime, ...payload as object }));
    renderPage();
    await screen.findByText('本机抓取：就绪');
    const advanced = openAdvanced('高级工具设置');
    expect(await within(advanced).findByText('拦截策略', { exact: true })).toBeInTheDocument();
    const channels = openAdvanced('其他抓取通道');
    fireEvent.click(await within(channels).findByRole('switch'));
    fireEvent.click(within(channels).getByRole('button', { name: '保存设置', exact: true }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/fetch-authorizations/settings', {
      sandbox_enabled: false, priority: ['sandbox', 'remote', 'hosted'],
    }));
    expect(screen.getByText('本机抓取：就绪')).toBeInTheDocument();
    expect(within(channels).getByText('当前生效通道：本机网络抓取')).toBeInTheDocument();
  });

  it('keeps the web UI for personal_desktop deployments without native host capabilities', async () => {
    nativeRuntime = null;
    runtime.native_effective = false;
    runtime.native_browser_available = false;
    runtime.native_browser_name = null;
    runtime.effective_channel = null;
    renderPage();
    await screen.findByText('当前生效通道：当前无可用抓取通道');
    expect(screen.getByText('拦截策略', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('审批队列', { exact: true })).toBeInTheDocument();
    expect(screen.getByText(/全局沙箱抓取开关/)).toHaveAttribute('role', 'alert');
    expect(screen.getAllByRole('switch')).toHaveLength(2);
    expect(screen.queryByText('本机网络', { exact: true })).not.toBeInTheDocument();
  });

  it.each(['sandbox', 'remote', 'hosted'] as const)('retains the web %s channel and existing priority controls', async channel => {
    nativeRuntime = null;
    delete runtime.native_effective;
    delete runtime.native_browser_available;
    delete runtime.native_browser_name;
    runtime.effective_channel = channel;
    runtime.sandbox_effective = channel === 'sandbox';
    const labels = { sandbox: '沙箱隔离抓取', remote: '远程抓取 Provider', hosted: 'Qwen 托管抓取' };
    renderPage();
    await screen.findByText(`当前生效通道：${labels[channel]}`);
    expect(screen.getAllByRole('combobox')).toHaveLength(3);
    expect(screen.queryByText('本机网络', { exact: true })).not.toBeInTheDocument();
  });
});
