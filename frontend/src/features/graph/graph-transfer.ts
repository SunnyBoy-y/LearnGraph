import { z } from 'zod';
import type { Graph } from '@/types/graphs';
import { saveBlobViaNative } from '@/lib/native-download';
import { downloadBlobInBrowser } from '@/lib/browser-download';
import { sanitizeFilename } from '@/components/graph/graph-export';

export const GRAPH_IMPORT_MAX_BYTES = 20 * 1024 * 1024;

const nodeSchema = z.object({
  id: z.string().trim().min(1).max(200),
  label: z.string().trim().min(1).max(200),
  description: z.string().max(100_000).default(''),
  node_type: z.string().trim().min(1).max(40).default('concept'),
  target_weight: z.number().int().min(0).max(100).default(50),
  teaching_strategy: z.string().max(100_000).default(''),
  external_concept_id: z.string().max(255).nullable().default(null),
});
const graphSchema = z.object({
  title: z.string().trim().min(1).max(240),
  nodes: z.array(nodeSchema).min(1).max(5_000),
  edges: z.array(z.object({
    source_node_id: z.string().trim().min(1).max(200),
    target_node_id: z.string().trim().min(1).max(200),
    relation: z.string().trim().min(1).max(80).default('prerequisite'),
  })).max(20_000).default([]),
}).superRefine((graph, ctx) => {
  const ids = new Set(graph.nodes.map(node => node.id));
  if (ids.size !== graph.nodes.length) ctx.addIssue({ code: 'custom', message: '节点 ID 重复' });
  for (const edge of graph.edges) {
    if (!ids.has(edge.source_node_id) || !ids.has(edge.target_node_id))
      ctx.addIssue({ code: 'custom', message: '关系引用了不存在的节点' });
    if (edge.source_node_id === edge.target_node_id)
      ctx.addIssue({ code: 'custom', message: '关系不能指向节点自身' });
  }
});
const archiveSchema = z.object({
  format: z.literal('learngraph'),
  version: z.literal(1),
  graphs: z.array(graphSchema).min(1).max(50),
}).superRefine((archive, ctx) => {
  if (archive.graphs.reduce((sum, graph) => sum + graph.nodes.length, 0) > 10_000)
    ctx.addIssue({ code: 'custom', message: '一次最多导入 10000 个节点' });
  if (archive.graphs.reduce((sum, graph) => sum + graph.edges.length, 0) > 40_000)
    ctx.addIssue({ code: 'custom', message: '一次最多导入 40000 条关系' });
});
export type GraphArchive = z.infer<typeof archiveSchema>;

/** Also read the single GraphView and GraphView[] produced by older versions. */
export function parseGraphArchive(value: unknown): GraphArchive {
  const legacy = Array.isArray(value) ? value
    : value && typeof value === 'object' && !('format' in value) && 'nodes' in value ? [value] : undefined;
  const result = archiveSchema.safeParse(legacy ? { format: 'learngraph', version: 1, graphs: legacy } : value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`图谱文件格式不正确（${issue.path.join('.') || '文件'}）：${issue.message}`);
  }
  return result.data;
}

export async function readGraphArchive(file: File): Promise<GraphArchive> {
  if (file.size > GRAPH_IMPORT_MAX_BYTES) throw new Error('请选择不超过 20 MB 的图谱 JSON 文件');
  let value: unknown;
  try { value = JSON.parse((await file.text()).replace(/^\uFEFF/, '')); }
  catch { throw new Error('无法读取 JSON 文件，请检查文件内容'); }
  return parseGraphArchive(value);
}

export async function exportGraphArchive(graphs: Graph[], title?: string): Promise<void> {
  const archive = parseGraphArchive({ format: 'learngraph', version: 1, graphs });
  const blob = new Blob([JSON.stringify(archive, null, 2)], { type: 'application/json;charset=utf-8' });
  if (blob.size > GRAPH_IMPORT_MAX_BYTES) throw new Error('导出文件超过 20 MB，请减少批量选择的图谱');
  const filename = `${sanitizeFilename(title ?? `learngraph-graphs-${graphs.length}`)}.json`;
  if (await saveBlobViaNative(blob, filename)) return;
  downloadBlobInBrowser(blob, filename);
}
