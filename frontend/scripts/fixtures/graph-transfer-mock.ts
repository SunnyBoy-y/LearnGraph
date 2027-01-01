import type { Graph } from '@/types/graphs';
import type { GraphArchive } from '@/features/graph/graph-transfer';

export const workspace = 'transfer-preview';
export const graphs: Graph[] = [{
  id: 'os', goal_id: 'goal-os', workspace_id: workspace, title: '操作系统原理', status: 'published', revision: 1, published_at: null,
  nodes: ['操作系统原理', '进程与线程', '内存管理'].map((label, index) => ({
    id: `node-${index}`, graph_id: 'os', workspace_id: workspace, label, description: '理解原理，通过实验学习',
    node_type: index === 0 ? 'root' : 'concept', target_weight: 60, teaching_strategy: '通过实验学习', external_concept_id: null,
    mastery_stars: 0, retrieval_state: 'unverified', evidence_state: 'none', attention_state: 'normal',
  })),
  edges: [1, 2].map(index => ({ id: `e-${index}`, graph_id: 'os', workspace_id: workspace, source_node_id: 'node-0', target_node_id: `node-${index}`, relation: 'contains' })),
}];
// Install before importing the API singleton, which captures fetch on construction.
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init);
  const path = url.pathname.replace('/api/v1', '');
  let data: unknown = [];
  let status = 200;
  if (path === '/graphs/import') {
    const archive = JSON.parse(String(init?.body)) as GraphArchive;
    const imported = archive.graphs.map((graph, index) => {
      const id = `import-${graphs.length}-${index}`;
      return { ...graphs[0], ...graph, id, goal_id: `goal-${id}`, status: 'candidate', nodes: graph.nodes.map(node => ({ ...graphs[0].nodes[0], ...node, graph_id: id })), edges: graph.edges.map((edge, i) => ({ ...edge, id: `${id}-e${i}`, workspace_id: workspace, graph_id: id })) } as Graph;
    });
    graphs.push(...imported); data = imported; status = 201;
  } else if (path === '/graphs') data = [...graphs];
  else if (path.endsWith('/canvas-positions')) data = { value: {}, revision: 0 };
  else if (/^\/graphs\/[^/]+$/.test(path)) data = graphs.find(graph => graph.id === path.split('/')[2]);
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
};
