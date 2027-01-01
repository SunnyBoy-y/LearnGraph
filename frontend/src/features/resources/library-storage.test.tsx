import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { cleanLibrary, restoreLibraryFile, scanLibrary, type StorageReport } from '@/api/file-library';
import { renderWithProviders } from '@/test/render';
import { LibraryCleanup } from './library-storage';

vi.mock('@/api/file-library', () => ({scanLibrary: vi.fn(), cleanLibrary: vi.fn(), restoreLibraryFile: vi.fn()}));
const empty: StorageReport = {items: [], missing: [], managed_bytes: 20, library_bytes: 30};
const mount = () => renderWithProviders(<LibraryCleanup workspaceId="ws" bytes={n => `${n} B`} />);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', {name}));

beforeEach(() => vi.resetAllMocks());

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
  vi.mocked(scanLibrary).mockResolvedValueOnce({...empty, missing: [
    {id: 'original', name: '报告.pdf', size_bytes: 4, references: 2, recoverable: false},
  ]}).mockResolvedValue(empty);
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
