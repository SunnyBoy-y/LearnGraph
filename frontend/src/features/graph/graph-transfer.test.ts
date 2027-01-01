import { describe, expect, it, vi } from 'vitest';
import { exportGraphArchive, parseGraphArchive, readGraphArchive, GRAPH_IMPORT_MAX_BYTES } from './graph-transfer';
import type { Graph } from '@/types/graphs';

const downloads = vi.hoisted(() => ({ native: vi.fn().mockResolvedValue(false), browser: vi.fn() }));
vi.mock('@/lib/native-download', () => ({ saveBlobViaNative: downloads.native }));
vi.mock('@/lib/browser-download', () => ({ downloadBlobInBrowser: downloads.browser }));
const graph = {
  title: '进程与线程', workspace_id: 'private', goal_id: 'goal', status: 'published',
  nodes: [{ id: 'a', label: '进程', mastery_stars: 5 }, { id: 'b', label: '线程', teaching_strategy: '调度实验', target_weight: 80 }],
  edges: [{ source_node_id: 'a', target_node_id: 'b', relation: 'contains' }],
};
describe('图谱交换格式', () => {
  it('读取旧版单本和批量导出，移除工作区和个人学习状态', () => {
    for (const value of [graph, [graph], { format: 'learngraph', version: 1, graphs: [graph] }]) {
      const result = parseGraphArchive(value);
      expect(result.graphs[0]).not.toHaveProperty('workspace_id');
      expect(result.graphs[0].nodes[0]).not.toHaveProperty('mastery_stars');
      expect(result.graphs[0].nodes[1].teaching_strategy).toBe('调度实验');
      expect(result.graphs[0].edges).toEqual(graph.edges);
    }
  });
  it.each([
    { ...graph, nodes: [graph.nodes[0], graph.nodes[0]] },
    { ...graph, edges: [{ source_node_id: 'a', target_node_id: 'missing' }] },
    { ...graph, edges: [{ source_node_id: 'a', target_node_id: 'a' }] },
    { ...graph, nodes: [] },
    { ...graph, title: '   ' },
    { format: 'learngraph', version: 2, graphs: [graph] },
    [graph, { title: 'broken' }],
  ])('拒绝损坏的图谱及混合批次 %#', value => {
    expect(() => parseGraphArchive(value)).toThrow('图谱文件格式不正确');
  });
  it('支持 BOM，拒绝损坏 JSON 及过大文件', async () => {
    const text = vi.fn().mockResolvedValue('\uFEFF' + JSON.stringify(graph));
    expect((await readGraphArchive({ size: 10, text } as unknown as File)).graphs).toHaveLength(1);
    await expect(readGraphArchive({ size: GRAPH_IMPORT_MAX_BYTES + 1, text } as unknown as File)).rejects.toThrow('20 MB');
    text.mockResolvedValue('{');
    await expect(readGraphArchive({ size: 1, text } as unknown as File)).rejects.toThrow('无法读取 JSON');
  });
  it('导出版本化文件并能重新解析，复用浏览器和原生下载通道', async () => {
    await exportGraphArchive([graph as unknown as Graph], '进程/线程');
    const [blob, filename] = downloads.browser.mock.calls.at(-1)!;
    expect(filename).toBe('进程-线程.json');
    const raw = await new Promise<string>(resolve => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(blob); });
    expect(parseGraphArchive(JSON.parse(raw))).toEqual(parseGraphArchive(graph));
    downloads.browser.mockClear();
    downloads.native.mockResolvedValueOnce(true);
    await exportGraphArchive([graph as unknown as Graph]);
    expect(downloads.browser).not.toHaveBeenCalled();
  });
});
