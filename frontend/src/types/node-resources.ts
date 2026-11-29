export type ResourceKind = "file" | "source";
export type NodeResourceRelationType =
  | "core"
  | "supplement"
  | "example"
  | "exercise"
  | "extension";
export type NodeResourceSource = "user" | "ai";
export type NodeResourceStatus = "candidate" | "confirmed" | "stale";

export interface NodeResourceItem {
  link_id: string;
  node_id: string;
  resource_kind: ResourceKind;
  resource_id: string;
  title: string;
  mime_type: string;
  url?: string | null;
  file_size_bytes?: number | null;
  locator: string;
  fragment_label: string;
  page_start?: number | null;
  page_end?: number | null;
  timestamp_start?: string | null;
  timestamp_end?: string | null;
  relation_type: NodeResourceRelationType;
  relevance_score?: number | null;
  reason: string;
  source: NodeResourceSource;
  status: NodeResourceStatus;
  reading_progress: number;
  visited_units: number;
  total_units: number;
  last_location: Record<string, unknown>;
  last_read_at?: string | null;
  created_at: string;
}

export interface NodeProgressBreakdown {
  reading_progress: number;
  has_linked_resources: boolean;
  mastery_progress: number;
  practice_progress: number;
  practice_completed: number;
  practice_total: number;
  next_step_hint: string;
}

export interface NodeResourcesResponse {
  node_id: string;
  items: NodeResourceItem[];
  progress: NodeProgressBreakdown;
}

export interface NodeResourceLinkCreatePayload {
  resource_kind?: ResourceKind;
  file_id?: string;
  source_id?: string;
  locator?: string;
  fragment_label?: string;
  page_start?: number;
  page_end?: number;
  timestamp_start?: string;
  timestamp_end?: string;
  relation_type?: NodeResourceRelationType;
  relevance_score?: number;
  reason?: string;
  source?: NodeResourceSource;
  status?: NodeResourceStatus;
}

export interface NodeResourceLinkUpdatePayload {
  resource_kind?: ResourceKind;
  relation_type?: NodeResourceRelationType;
  reason?: string;
  fragment_label?: string;
  status?: NodeResourceStatus;
}

export interface MaterialReadingState {
  resource_kind: ResourceKind;
  resource_id: string;
  last_location: Record<string, unknown>;
  visited_locations: string[];
  visited_units: number;
  total_units: number;
  reading_progress: number;
  last_read_at?: string | null;
}

export interface MaterialReadingStateUpdatePayload {
  last_location?: Record<string, unknown>;
  visited_unit?: string;
  total_units?: number;
  reading_progress?: number;
}

export interface ResourceLinkedNode {
  link_id: string;
  graph_id: string;
  graph_title: string;
  node_id: string;
  node_label: string;
  node_type: string;
  mastery_stars: number;
  relation_type: NodeResourceRelationType;
  fragment_label: string;
  locator: string;
  page_start?: number | null;
  page_end?: number | null;
  status: NodeResourceStatus;
  matches_location: boolean;
}

export interface MaterialReadingSummary {
  state: MaterialReadingState;
  linked_nodes: ResourceLinkedNode[];
  related_qa_count: number;
}

export interface WorkspaceOpenResourceSnapshot {
  kind: string;
  id: string;
  title: string;
}

export interface WorkspaceActiveResourceSnapshot {
  kind: string;
  id: string;
  title: string;
  location: Record<string, unknown>;
}

export interface WorkspaceSelectionSnapshot {
  resource_id?: string | null;
  title: string;
  text: string;
  location: Record<string, unknown>;
  pinned: boolean;
}

export interface WorkspacePinnedReferenceSnapshot {
  kind: string;
  resource_id: string;
  title: string;
  location: Record<string, unknown>;
  selected_text?: string | null;
}

export interface WorkspaceContextSnapshot {
  active_tab_kind: string;
  open_resources: WorkspaceOpenResourceSnapshot[];
  active_resource?: WorkspaceActiveResourceSnapshot | null;
  selection?: WorkspaceSelectionSnapshot | null;
  pinned_references: WorkspacePinnedReferenceSnapshot[];
}
