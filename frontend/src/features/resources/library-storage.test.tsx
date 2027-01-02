import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { cleanLibrary, restoreLibraryFile, scanLibrary, type StorageReport } from '@/api/file-library';
import { renderWithProviders } from '@/test/render';
import { LibraryCleanup } from './library-storage';

vi.mock('@/api/file-library', () => ({scanLibrary: vi.fn(), cleanLibrary: vi.fn(), restoreLibraryFile: vi.fn()}));
const empty: StorageReport = {items: [], missing: [], managed_bytes: 20, library_bytes: 30};
const original = {id: 'original', name: '报告.pdf', size_bytes: 4, references: 2, recoverable: false};
const mount = (workspaceId = 'ws') => renderWithProviders(<LibraryCleanup workspaceId={workspaceId} bytes={n => `${n} B`} />);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', {name}));

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
});

it('scans on demand, excludes work and unknown files, and waits for confirmation', async () => {
  vi.mocked(scanLibrary).mockResolvedValue({...empty, items: (['work', 'duplicate', 'orphan', 'unregistered'] as const)
    .map(kind => ({kind, id: kind, name: `${kind}.txt`, size_bytes: 5, session: null}))});
  vi.mocked(cleanLibrary).mockResolvedValue({released_bytes: 5, count: 2, pending: 1});
  mount();
  expect(scanLibrary).not.toHaveBeenCalled();
  click('垃圾清理');
  expect(await screen.findByText('扫描完成')).toBeInTheDocument();
  expect(screen.getByText('20 B')).toBeInTheDocument();
  expect(screen.getByText('30 B')).toBeInTheDocument();
  expect(screen.getByRole('checkbox', {name: /未登记文件/})).not.toBeChecked();
  expect(screen.getByRole('checkbox', {name: 'AI 临时文件'})).not.toBeChecked();
  click(/清理所选 · 10 B/);
  expect(screen.getByRole('alert')).toHaveTextContent('合并 1 份副本，保留原有文件和引用。将永久删除 1 项');
  expect(cleanLibrary).not.toHaveBeenCalled();
  click('确认清理');
  expect(await screen.findByText('清理完成')).toBeInTheDocument();
  expect(vi.mocked(cleanLibrary).mock.calls[0][0]).toEqual(['duplicate', 'orphan']);
  expect(screen.getByText('1 个文件待回收')).toBeInTheDocument();
});

it('keeps missing originals separate and lets the user retry with the same file', async () => {
  vi.mocked(scanLibrary).mockResolvedValueOnce({...empty, missing: [original]}).mockResolvedValue(empty);
  vi.mocked(restoreLibraryFile).mockRejectedValueOnce(new Error('内容与原件不符')).mockResolvedValue({});
  mount();
  click('垃圾清理');
  fireEvent.click(await screen.findByText(/缺失原件 · 1/));
  const file = new File(['test'], '报告.pdf');
  const choose = () => fireEvent.change(screen.getByLabelText('选择原件：报告.pdf'), {target: {files: [file]}});
  choose();
  expect(await screen.findByRole('alert')).toHaveTextContent('内容与原件不符');
  choose();
  expect(await screen.findByText(/原件已恢复/)).toBeInTheDocument();
  expect(vi.mocked(restoreLibraryFile).mock.calls[1][0]).toEqual({id: 'original', file});
  expect(screen.queryByText(/缺失原件 ·/)).not.toBeInTheDocument();
  expect(cleanLibrary).not.toHaveBeenCalled();
});

it('ignores only the chosen original and never adds missing IDs or bytes to cleanup', async () => {
  vi.mocked(scanLibrary).mockResolvedValue({...empty,
    items: [{id: 'cache', kind: 'orphan', name: '缓存', size_bytes: 7, session: null}],
    missing: [original, {...original, id: 'another', recoverable: true}],
  });
  vi.mocked(cleanLibrary).mockResolvedValue({released_bytes: 7, count: 1, pending: 0});
  mount();
  click('垃圾清理');
  fireEvent.click(await screen.findByText(/缺失原件 · 2/));
  fireEvent.click(screen.getAllByRole('button', {name: '忽略：报告.pdf'})[0]);
  expect(screen.getByText(/缺失原件 · 1/)).toBeInTheDocument();
  expect(screen.getByText(/已忽略 · 1/)).toBeInTheDocument();
  expect(screen.queryByLabelText('选择原件：报告.pdf')).not.toBeInTheDocument();
  expect(screen.getByRole('button', {name: '恢复副本'})).toBeVisible();
  click('忽略：报告.pdf');
  expect(screen.getByText('扫描完成')).toBeInTheDocument();
  expect(screen.getByText(/已忽略 · 2/)).toBeInTheDocument();
  expect(cleanLibrary).not.toHaveBeenCalled();
  expect(restoreLibraryFile).not.toHaveBeenCalled();
  click('清理所选 · 7 B');
  click('确认清理');
  await screen.findByText('清理完成');
  expect(vi.mocked(cleanLibrary).mock.calls[0][0]).toEqual(['cache']);
});

it('remembers ignored originals per workspace across scans and allows undo and recovery', async () => {
  vi.mocked(scanLibrary).mockResolvedValue({...empty, missing: [{...original, recoverable: true}]});
  const first = mount();
  click('垃圾清理');
  fireEvent.click(await screen.findByText(/缺失原件 · 1/));
  click('忽略：报告.pdf');
  expect(screen.getByText('暂无可清理文件')).toBeInTheDocument();
  click('重新扫描');
  await screen.findByText(/已忽略 · 1/);
  expect(screen.queryByText('有原件需要恢复')).not.toBeInTheDocument();
  first.unmount();
  const other = mount('other');
  click('垃圾清理');
  expect(await screen.findByText('有原件需要恢复')).toBeInTheDocument();
  other.unmount();
  mount();
  click('垃圾清理');
  fireEvent.click(await screen.findByText(/已忽略 · 1/));
  click('取消忽略：报告.pdf');
  expect(screen.queryByText(/已忽略 ·/)).not.toBeInTheDocument();
  expect(screen.getByText('有原件需要恢复')).toBeInTheDocument();
  fireEvent.click(screen.getByText(/缺失原件 · 1/));
  vi.mocked(restoreLibraryFile).mockResolvedValue({});
  vi.mocked(scanLibrary).mockResolvedValue(empty);
  click('恢复副本');
  await screen.findByText(/原件已恢复/);
  expect(vi.mocked(restoreLibraryFile).mock.calls[0][0]).toEqual({id: original.id});
  expect(cleanLibrary).not.toHaveBeenCalled();
});

it('retains ignores on failed scans but warns again if a returned original goes missing', async () => {
  const report = {...empty, missing: [original]};
  vi.mocked(scanLibrary).mockResolvedValueOnce(report).mockRejectedValueOnce(new Error('扫描失败'))
    .mockResolvedValueOnce(report).mockResolvedValueOnce(empty).mockResolvedValue(report);
  mount();
  click('垃圾清理');
  fireEvent.click(await screen.findByText(/缺失原件 · 1/));
  click('忽略：报告.pdf');
  click('重新扫描');
  await screen.findByText('扫描失败');
  click('重新扫描');
  await screen.findByText(/已忽略 · 1/);
  click('重新扫描');
  await screen.findByText('暂无可清理文件');
  expect(screen.queryByText(/已忽略 ·/)).not.toBeInTheDocument();
  click('重新扫描');
  expect(await screen.findByText('有原件需要恢复')).toBeInTheDocument();
});

it('cancels an in-flight scan on close and refreshes when reopened', async () => {
  vi.mocked(scanLibrary).mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(empty);
  mount();
  click('垃圾清理');
  await screen.findByText('正在扫描');
  const signal = vi.mocked(scanLibrary).mock.calls[0][0];
  click('关闭');
  await waitFor(() => expect(signal.aborted).toBe(true));
  click('垃圾清理');
  expect(await screen.findByText('暂无可清理文件')).toBeInTheDocument();
});
