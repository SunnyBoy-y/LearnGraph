import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { GraphImportButton } from './graph-import-button';

const mocks = vi.hoisted(() => ({ import: vi.fn(), error: vi.fn(), success: vi.fn() }));
vi.mock('@/api/graphs', () => ({ importGraphArchive: mocks.import }));
vi.mock('@/lib/notifications', () => ({ toast: { error: mocks.error, success: mocks.success } }));
const sample = { title: '操作系统', nodes: [{ id: 'root', label: '操作系统' }], edges: [] };
function Location() { return <output>{useLocation().pathname}</output>; }
function setup() {
  mocks.import.mockReset();
  mocks.error.mockClear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/w/ws/graphs']}><Routes><Route path="/w/:workspaceId/*" element={<><GraphImportButton /><Location /></>} /></Routes></MemoryRouter></QueryClientProvider>);
  return { invalidate };
}
function upload(value: unknown) {
  const file = new File([], 'graph.json', { type: 'application/json' });
  Object.defineProperty(file, 'text', { value: async () => JSON.stringify(value) });
  fireEvent.change(screen.getByLabelText('选择图谱 JSON 文件'), { target: { files: [file] } });
}
describe('图谱导入交互', () => {
  it('先预览再确认，成功后刷新书架并进入新图谱', async () => {
    const { invalidate } = setup();
    mocks.import.mockResolvedValue([{ id: 'new-graph' }]);
    upload(sample);
    await screen.findByText('1 个节点 · 0 条关系');
    expect(mocks.import).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认导入 1 本图谱' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('/w/ws/graphs/new-graph'));
    expect(mocks.import.mock.calls[0][0].graphs[0].title).toBe('操作系统');
    expect(invalidate).toHaveBeenCalledTimes(2);
  });
  it('取消和非法文件都不写入', async () => {
    setup();
    upload(sample);
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    upload({ title: '损坏' });
    await waitFor(() => expect(mocks.error).toHaveBeenCalled());
    expect(mocks.import).not.toHaveBeenCalled();
  });
  it('失败时保留预览并允许重试，批量成功后回到书架', async () => {
    setup();
    mocks.import.mockRejectedValueOnce(new Error('网络连接失败')).mockResolvedValueOnce([{ id: 'one' }, { id: 'two' }]);
    upload([sample, sample]);
    const confirm = await screen.findByRole('button', { name: '确认导入 2 本图谱' });
    fireEvent.click(confirm);
    expect(await screen.findByRole('alert')).toHaveTextContent('网络连接失败');
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('status')).toHaveTextContent('/w/ws/graphs');
  });
});
