import { apiClient } from './client'

export const relationNames = {
  contains: '包含', prerequisite: '先修', analogy: '结构类比', application: '应用', contrast: '对比', related: '相关',
}
export const originNames = { inferred: '系统推断', explicit: '教材明说', user: '人工修订', model: '模型建议' }
export type RelationKind = keyof typeof relationNames
export type Source = {
  file_id: string; chunk_id: string; filename: string; locator: string; excerpt: string
  side?: 'source' | 'target'; document_revision_id: string | null; start?: number; length?: number
}
export function sourceParams(source: Source) {
  const params = new URLSearchParams({ chunk: source.chunk_id, locator: source.locator })
  params.set('offset', String(source.start ?? 0))
  params.set('length', String(source.length ?? Array.from(source.excerpt).length))
  return params
}
export type Judgement = {
  edge_id: string; source_label: string; target_label: string; relation: RelationKind
  origin: keyof typeof originNames; conditions: string; rationale: string; sources: Source[]; stale: boolean
}
export type DraftTarget = { id: string; session_id: string; graph_id: string }
export type Counts = { nodes: number; edges: number; materials: number }
export type GraphComparison = 'original' | 'diff' | 'preview'
export type DraftOverlay = {
  nodes: { key: string; id: string; label: string; description?: string; added: boolean }[]
  edges: { key: string; source: string; target: string; relation: RelationKind; replace_edge_id?: string | null; previous_relation?: RelationKind | null }[]
  materials?: { key: string; node: string }[]
}
export type ReviewRow = {
  key: string; group: keyof Counts; index: number; labels: string[]; before?: string[]; issue?: string
  alternatives?: { id: string; relation: RelationKind }[]
  replacement_pending?: boolean
  sources: Source[]; change: {
    replace_edge_id?: string
    relation?: RelationKind; previous_relation?: RelationKind; source_ref?: string; target_ref?: string
    origin?: keyof typeof originNames; conditions?: string; rationale?: string; relation_type?: string
    label?: string; description?: string; node_id?: string; ref?: string; node_ref?: string
  }
}
export type DraftReview = {
  id: string; session_id: string; graph_id?: string | null; version: number; base_revision: number; current_revision: number
  mode: 'create' | 'update'; title: string; summary: string; status: 'proposed' | 'confirmed' | 'rejected' | 'undone'
  batches: number; ignored: string[]; excluded: string[]; active: Counts; total: Counts; rows: ReviewRow[]; start: number
  conflicts: Record<string, string>; can_undo: boolean; can_redo?: boolean; overlay?: DraftOverlay | null
}
export type DraftEdit = {
  version: number; action: 'exclude' | 'restore' | 'edit' | 'rebase' | 'replace' | 'undo' | 'redo'; group?: keyof Counts; index?: number
  replace_edge_id?: string | null
  relation?: RelationKind; rationale?: string; conditions?: string; label?: string; description?: string
}
export const reviewPageSize = 12
export function readReview(session: string, id: string, start: number, edit?: DraftEdit) {
  const path = `/sessions/${encodeURIComponent(session)}/graph-change-sets/${encodeURIComponent(id)}/review?start=${start}&limit=${reviewPageSize}`
  return edit ? apiClient.patch<DraftReview, DraftEdit>(path, edit) : apiClient.get<DraftReview>(path)
}
export function readRelations(graph: string, node: string) {
  return apiClient.get<Judgement[]>(`/graphs/${encodeURIComponent(graph)}/nodes/${encodeURIComponent(node)}/relations`)
}
export type Scan = {
  id: string; topic: string; cursor: number; total: number; complete: boolean; reading_batches: number; limited: boolean
  files: { file_id: string; name: string; incomplete: boolean; missing: number[]; covered_pages: number; pages: number | null; segments: number }[]
  branches: string[]; finding: 'unknown' | 'unused' | 'explained' | 'missing'; first_use: number | null
  observations: { role: 'explain' | 'use' | 'assess' | 'uncertain'; topic: string; source: Source }[]
  relations: (Pick<Judgement, 'relation' | 'origin' | 'sources' | 'rationale' | 'conditions'> & { labels: string[] })[]
  proposal: DraftTarget | null
}
type ScanRequest = { topic: string; file_ids: string[]; graph_id?: string; branch_ids: string[] }
type Recent = Pick<Scan, 'id' | 'topic' | 'complete' | 'proposal'> & { updated_at: string }
const scans = '/graphs/knowledge/scans'
export const listScans = (graph: string, file: string) => apiClient.get<Recent[]>(`${scans}?${graph ? `graph_id=${encodeURIComponent(graph)}` : `file_id=${encodeURIComponent(file)}`}`)
export const readScan = (id: string) => apiClient.get<Scan>(`${scans}/${encodeURIComponent(id)}`)
export const startScan = (data: ScanRequest) => apiClient.post<Scan, ScanRequest>(scans, data)
export const advanceScan = (scan: Scan) => apiClient.post<Scan>(`${scans}/${encodeURIComponent(scan.id)}/advance?cursor=${scan.cursor}`)
export const proposeScan = (id: string) => apiClient.post<DraftTarget>(`${scans}/${encodeURIComponent(id)}/proposal`)
