import type { IsoDateTime, UnknownRecord } from './common'

export type ProjectSortMode = 'recent_activity' | 'created_desc' | 'created_asc' | 'title_asc'
export interface Project { id: string; workspace_id: string; title: string; local_path?: string | null; status: string; primary_goal_id: string | null; primary_graph_id: string | null; position: number; is_pinned?: boolean; last_activity_at?: IsoDateTime | null; archived_at: IsoDateTime | null; created_at: IsoDateTime; updated_at: IsoDateTime }
export interface ProjectCreate { title: string; local_path?: string | null; primary_goal_id?: string | null; primary_graph_id?: string | null }
export interface DeleteImpact { resource_type: string; resource_id: string; title: string; confirmation_text: string; impacts: Array<{ resource_type: string; count: number; action: string }> }
export interface SourceRecord { id: string; workspace_id: string; provider_id: string; source_url: string; final_url: string; title: string; content: string; content_hash: string; content_type: string; authorized_domain: string; cache_status: string; metadata_json: UnknownRecord; created_at: IsoDateTime }
export type SourceTargetType = 'project' | 'goal' | 'graph' | 'node'
export interface SourceLink { id: string; source_id: string; target_type: SourceTargetType; target_id: string; relation: string; created_at: IsoDateTime }
export interface ActionItem { id: string; title: string; description: string; status: string; source: string; action_type: string; project_id: string | null; goal_id: string | null; graph_id: string | null; node_id: string | null; roadmap_id: string | null; day_index: number; duration_minutes: number; due_at: IsoDateTime | null; priority: number; position: number; completed_at: IsoDateTime | null; metadata_json: UnknownRecord }
export interface CompositeDraft { id: string; target_message_id: string; source_version_ids: string[]; content: string; parts: UnknownRecord[]; status: string; confirmed_version_id: string | null; created_at: IsoDateTime; updated_at: IsoDateTime }
export interface Roadmap { id: string; goal_id: string; graph_id: string | null; graph_revision: number | null; title: string; version: number; status: string; rationale: string; planning_snapshot: UnknownRecord; published_at: IsoDateTime | null; items: ActionItem[]; created_at: IsoDateTime; updated_at: IsoDateTime }
export type RoadmapVersion = Omit<Roadmap, 'planning_snapshot' | 'items'>
export interface RoadmapItemRescheduleRequest { base_version: number; day_index: number; position: number; duration_minutes?: number; rationale: string }
/** 手动把一个图谱节点加入当前生效的学习计划（Graph「加入计划」的最小必要能力）。 */
export interface RoadmapItemInsertRequest { base_version: number; node_id: string; day_index?: number | null; position?: number | null; duration_minutes?: number | null; rationale?: string }
export interface RoadmapRejectRequest { base_version: number; rationale: string }
