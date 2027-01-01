from __future__ import annotations

from datetime import datetime, timedelta, timezone
from graphlib import CycleError, TopologicalSorter
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.domain.models import (
    ChatSession,
    FileReference,
    Goal,
    Graph,
    GraphChangeSet,
    GraphEdge,
    GraphNode,
    GraphRelationEvidence,
    GraphRevision,
    Message,
    MessagePartRecord,
    MessageVersion,
    utc_now,
)
from app.domain.schemas.graphs import GraphChangeSetProposal, GraphDraftEdit, ModelConversationGraphProposal
from app.services.graph_drafts import GraphDraft, check_version, item_counts, project, version
from app.repositories.audit import AuditRepository
from app.repositories.domain import GraphChangeSetRepository, GraphNodeRepository
from app.services.graph_cover import generate_automatic_graph_cover, generate_graph_cover
from app.services.learning_materials import LearningMaterialReader


class GraphChangeSetService:
    """Persist, review, and atomically apply conversation graph proposals."""

    def __init__(self, db: Session, workspace_id: str, actor_id: str) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.change_sets = GraphChangeSetRepository(db, workspace_id)
        self.nodes = GraphNodeRepository(db, workspace_id)
        self.audit = AuditRepository(db, workspace_id)

    @staticmethod
    def _normalize_label(label: str) -> str:
        """Collapse trivial label variants so near-duplicate adds are rejected."""
        return " ".join((label or "").casefold().split())

    def _session(self, session_id: str) -> ChatSession:
        session = self.db.scalar(
            select(ChatSession).where(
                ChatSession.workspace_id == self.workspace_id,
                ChatSession.id == session_id,
            )
        )
        if session is None:
            raise AppError(404, "not_found", "session not found in this workspace")
        return session

    def _change_set(self, session_id: str, change_set_id: str) -> GraphChangeSet:
        self._session(session_id)
        item = self.change_sets.require(change_set_id, "graph change set")
        if item.session_id != session_id:
            raise AppError(
                404,
                "graph_change_set_not_in_session",
                "Graph change set does not belong to this session",
            )
        return item

    def ensure_can_propose(self, session_id: str) -> None:
        self._session(session_id)
        pending = self.db.scalar(
            self.change_sets.query().where(
                GraphChangeSet.session_id == session_id,
                GraphChangeSet.status == "proposed",
            )
        )
        if pending is not None:
            raise AppError(
                409,
                "graph_change_pending_review",
                "Confirm or reject the current graph proposal before generating another one",
                {"proposal_id": pending.id},
            )

    def list_for_session(self, session_id: str) -> list[GraphChangeSet]:
        self._session(session_id)
        return list(
            self.db.scalars(
                self.change_sets.query()
                .where(GraphChangeSet.session_id == session_id)
                .order_by(GraphChangeSet.created_at.desc())
            ).all()
        )

    @staticmethod
    def _has_prerequisite_cycle(prereq_edges: list[tuple[str, str]]) -> bool:
        """Detect directed cycles over prerequisite edges (source -> target)."""

        sorter = TopologicalSorter()
        for source, target in prereq_edges:
            sorter.add(target, source)
        try:
            sorter.prepare()
        except CycleError:
            return True
        return False

    @staticmethod
    def _contains_depths(
        *,
        root_id: str,
        node_ids: set[str],
        contains_edges: list[tuple[str, str]],
    ) -> tuple[dict[str, int], dict[str, list[str]], dict[str, list[str]]]:
        """BFS depths over contains edges (parent -> child). Root is layer 0."""

        children: dict[str, list[str]] = {node_id: [] for node_id in node_ids}
        parents: dict[str, list[str]] = {node_id: [] for node_id in node_ids}
        for source, target in contains_edges:
            if source not in node_ids or target not in node_ids:
                continue
            children.setdefault(source, []).append(target)
            parents.setdefault(target, []).append(source)

        depths: dict[str, int] = {root_id: 0}
        queue = [root_id]
        while queue:
            current = queue.pop(0)
            current_depth = depths[current]
            for child in children.get(current, []):
                # Prefer the shallowest path when multiple parents exist.
                next_depth = current_depth + 1
                if child not in depths or next_depth < depths[child]:
                    depths[child] = next_depth
                    queue.append(child)
        return depths, children, parents

    def _validate_contains_hierarchy(
        self,
        proposal: ModelConversationGraphProposal,
        *,
        mode: str,
        existing_ids: set[str],
        existing_nodes: list[GraphNode],
        existing_edges: list[GraphEdge],
        projected_node_types: dict[str, str],
    ) -> None:
        """Validate the projected containment tree independently of prerequisites."""

        root_ids = [node_id for node_id, node_type in projected_node_types.items() if node_type == "root"]
        if len(root_ids) != 1:
            raise AppError(
                502,
                "graph_proposal_invalid",
                "Graph proposals require exactly one root at layer 0",
                {"root_count": len(root_ids)},
            )
        root_id = root_ids[0]

        added_refs = {node.ref for node in proposal.nodes if node.change == "add"}
        # For create mode every node is newly added; for update, only proposal adds.
        proposed_contains: list[tuple[str, str]] = [
            (edge.source_ref, edge.target_ref)
            for edge in proposal.edges
            if edge.relation == "contains"
        ]
        existing_contains: list[tuple[str, str]] = [
            (edge.source_node_id, edge.target_node_id)
            for edge in existing_edges
            if edge.relation == "contains"
        ]
        projected_contains = existing_contains + proposed_contains
        projected_node_ids = set(projected_node_types)

        # Reject contains self-loops / endpoints outside projected nodes early.
        for source, target in proposed_contains:
            if source not in projected_node_ids or target not in projected_node_ids:
                raise AppError(
                    502,
                    "graph_proposal_out_of_scope",
                    "A contains edge must connect nodes inside the projected graph",
                    {"source_ref": source, "target_ref": target},
                )
            if source == target:
                raise AppError(
                    502,
                    "graph_proposal_hierarchy_invalid",
                    "A contains edge cannot connect a node to itself",
                    {"node_ref": source},
                )

        # Detect contains cycles over the projected teaching tree.
        if self._has_prerequisite_cycle(projected_contains):
            raise AppError(
                502,
                "graph_proposal_contains_cycle",
                "The proposal would introduce a contains cycle and break the teaching hierarchy",
            )

        depths, _children, parents = self._contains_depths(
            root_id=root_id,
            node_ids=projected_node_ids,
            contains_edges=projected_contains,
        )

        # Root must stay at layer 0 and never become a contains child.
        if parents.get(root_id):
            raise AppError(
                502,
                "graph_proposal_hierarchy_invalid",
                "The root node is layer 0 and cannot be the child of a contains edge",
                {"root_id": root_id, "parents": parents.get(root_id, [])},
            )

        # Prefer a single contains parent; multi-parent trees confuse layering.
        multi_parent = {
            node_id: parent_ids
            for node_id, parent_ids in parents.items()
            if node_id != root_id and len(set(parent_ids)) > 1
        }
        if multi_parent:
            raise AppError(
                502,
                "graph_proposal_hierarchy_invalid",
                "Each non-root node must have exactly one contains parent so layers stay unambiguous",
                {
                    "multi_parent_nodes": {
                        node_id: sorted(set(parent_ids))
                        for node_id, parent_ids in multi_parent.items()
                    }
                },
            )

        # Every non-root projected node must be reachable from root via contains.
        orphaned = sorted(
            node_id
            for node_id in projected_node_ids
            if node_id != root_id and node_id not in depths
        )
        if orphaned:
            raise AppError(
                502,
                "graph_proposal_orphaned_nodes",
                "Every non-root node must connect to the root through contains edges; orphaned or hierarchy-disconnected nodes are not allowed",
                {"orphaned_refs": orphaned},
            )

        # Non-root nodes without a contains parent are structural orphans even if
        # reachable somehow (should not happen after BFS, but keep explicit).
        missing_parent = sorted(
            node_id
            for node_id in projected_node_ids
            if node_id != root_id and not parents.get(node_id)
        )
        if missing_parent:
            raise AppError(
                502,
                "graph_proposal_orphaned_nodes",
                "Every non-root node must have exactly one contains parent",
                {"orphaned_refs": missing_parent},
            )

        if mode == "create":
            layer_one = [node_id for node_id, depth in depths.items() if depth == 1]
            if not layer_one:
                raise AppError(
                    502,
                    "graph_proposal_hierarchy_invalid",
                    "A new graph must include layer 0 (root) and at least one layer-1 child connected by contains",
                    {"root_id": root_id},
                )
            too_deep = sorted(
                node_id for node_id, depth in depths.items() if depth > 12
            )
            if too_deep:
                raise AppError(
                    502,
                    "graph_proposal_hierarchy_invalid",
                    "Initial graph exceeds the maximum containment depth",
                    {"deep_refs": too_deep, "max_allowed_depth": 12},
                )
            # Progressive layers: every node must hang directly under exactly
            # one contains parent exactly one layer above — no skipped layers,
            # no cross-layer attachments, no direct-child-of-root-only shortcut.
            non_progressive = sorted(
                node_id
                for node_id in projected_node_ids
                if node_id != root_id
                and depths.get(node_id)
                != depths.get(parents[node_id][0]) + 1
            )
            if non_progressive:
                raise AppError(
                    502,
                    "graph_proposal_hierarchy_invalid",
                    "Initial graph layers must be progressive: every node attaches directly under a contains parent exactly one layer above",
                    {"invalid_refs": non_progressive, "root_id": root_id},
                )
            return

        # Update mode may add a connected subtree in the same reviewed draft.
        if not added_refs:
            return

        # Existing graphs may already be imperfect; still require the projected
        # root to exist among current nodes.
        if root_id not in existing_ids:
            raise AppError(
                502,
                "graph_proposal_hierarchy_invalid",
                "An update must preserve the existing layer-0 root",
                {"root_id": root_id},
            )

        for ref in sorted(added_refs):
            parent_ids = parents.get(ref) or []
            if len(parent_ids) != 1:
                raise AppError(
                    502,
                    "graph_proposal_orphaned_nodes",
                    "Each added node must attach under exactly one contains parent",
                    {"orphaned_refs": [ref], "parents": parent_ids},
                )
            parent_id = parent_ids[0]
            parent_depth = depths.get(parent_id)
            if parent_depth is None:
                raise AppError(
                    502,
                    "graph_proposal_hierarchy_invalid",
                    "Cannot split under a parent that is not connected to the root through contains edges",
                    {"added_ref": ref, "parent_id": parent_id},
                )
            child_depth = depths.get(ref)
            expected_depth = parent_depth + 1
            if child_depth != expected_depth or expected_depth > 12:
                raise AppError(
                    502,
                    "graph_proposal_hierarchy_invalid",
                    "The new node must stay under its parent and within the depth budget",
                    {
                        "added_ref": ref,
                        "parent_id": parent_id,
                        "parent_depth": parent_depth,
                        "child_depth": child_depth,
                        "expected_depth": expected_depth,
                    },
                )

    def validate_proposal(
        self,
        proposal: ModelConversationGraphProposal,
        *,
        mode: str,
        graph: Graph | None,
    ) -> None:
        if not (proposal.nodes or proposal.edges or proposal.materials):
            raise AppError(422, "graph_proposal_empty", "A proposed change must include nodes, edges, or materials")
        proposal_refs = {node.ref for node in proposal.nodes}
        existing_ids: set[str] = set()
        existing_nodes: list[GraphNode] = []
        existing_edges: list[GraphEdge] = []
        if mode == "create":
            if graph is not None:
                raise AppError(409, "graph_create_target_invalid", "A create proposal cannot target an existing graph")
            if len(proposal.nodes) < 2:
                raise AppError(502, "graph_proposal_invalid", "A new candidate graph requires at least two nodes")
            if any(node.change != "add" for node in proposal.nodes):
                raise AppError(502, "graph_proposal_invalid", "A new graph proposal may only add nodes")
            roots = [node for node in proposal.nodes if node.node_type == "root"]
            if len(roots) != 1:
                raise AppError(502, "graph_proposal_invalid", "A new graph proposal requires exactly one root node")
            allowed_refs = proposal_refs
            projected_node_types = {node.ref: node.node_type for node in proposal.nodes}
            projected_labels = {
                self._normalize_label(node.label): node.ref for node in proposal.nodes
            }
            if len(projected_labels) != len(proposal.nodes):
                raise AppError(
                    502,
                    "graph_proposal_duplicate_label",
                    "A new graph proposal contains duplicate or near-duplicate node labels",
                )
        elif mode == "update":
            if graph is None:
                raise AppError(409, "graph_update_target_required", "An update proposal requires a graph")
            existing_nodes = list(
                self.db.scalars(
                    select(GraphNode).where(
                        GraphNode.workspace_id == self.workspace_id,
                        GraphNode.graph_id == graph.id,
                    )
                ).all()
            )
            existing_edges = list(
                self.db.scalars(
                    select(GraphEdge).where(
                        GraphEdge.workspace_id == self.workspace_id,
                        GraphEdge.graph_id == graph.id,
                    )
                ).all()
            )
            existing_ids = {node.id for node in existing_nodes}
            existing_labels = {
                self._normalize_label(node.label): node.id for node in existing_nodes
            }
            projected_node_types = {node.id: node.node_type for node in existing_nodes}
            projected_labels: dict[str, str] = dict(existing_labels)
            updated_node_ids: set[str] = set()
            for node in proposal.nodes:
                if node.change == "update" and node.node_id not in existing_ids:
                    raise AppError(
                        502,
                        "graph_proposal_out_of_scope",
                        "The model attempted to update a node outside the target graph",
                        {"node_id": node.node_id},
                    )
                if node.change == "update":
                    assert node.node_id is not None
                    if node.node_id in updated_node_ids:
                        raise AppError(
                            502,
                            "graph_proposal_invalid",
                            "A proposal cannot update the same graph node more than once",
                            {"node_id": node.node_id},
                        )
                    updated_node_ids.add(node.node_id)
                    projected_node_types[node.node_id] = node.node_type
                    normalized = self._normalize_label(node.label)
                    owner = projected_labels.get(normalized)
                    if owner is not None and owner != node.node_id:
                        raise AppError(
                            502,
                            "graph_proposal_duplicate_label",
                            "An update would create a duplicate label already present on another node",
                            {"node_id": node.node_id, "label": node.label, "existing_node_id": owner},
                        )
                    # Drop the previous normalized label of this node so renames free the old key.
                    for key, owner_id in list(projected_labels.items()):
                        if owner_id == node.node_id:
                            del projected_labels[key]
                    projected_labels[normalized] = node.node_id
                if node.change == "add" and node.node_type == "root":
                    raise AppError(502, "graph_proposal_invalid", "An incremental update cannot add another root node")
                if node.change == "add":
                    normalized = self._normalize_label(node.label)
                    owner = projected_labels.get(normalized)
                    if owner is not None:
                        raise AppError(
                            502,
                            "graph_proposal_duplicate_label",
                            "An added node duplicates an existing concept; update that node instead of re-adding it",
                            {"label": node.label, "existing_node_id": owner},
                        )
                    projected_labels[normalized] = node.ref
                    projected_node_types[node.ref] = node.node_type
                if node.ref in existing_ids:
                    raise AppError(502, "graph_proposal_invalid", "A proposal ref cannot shadow an existing node ID")
            if sum(node_type == "root" for node_type in projected_node_types.values()) != 1:
                raise AppError(
                    502,
                    "graph_proposal_invalid",
                    "An incremental update must preserve exactly one root node",
                )
            allowed_refs = proposal_refs | existing_ids
        else:
            raise AppError(422, "graph_change_mode_invalid", "Unsupported graph change mode")

        if len(proposal_refs) != len(proposal.nodes):
            raise AppError(422, "graph_proposal_duplicate_ref", "Node references must be unique")
        reader = LearningMaterialReader(self.db, self.workspace_id, self.actor_id)
        reader.preload([*proposal.materials, *(p for e in proposal.edges for p in e.evidence)])
        if proposal.materials:
            for material in proposal.materials:
                if material.node_ref not in allowed_refs or not reader.source(material, bind=True):
                    raise AppError(422, "graph_material_unavailable", "A material reference targets an unknown node or an unavailable source chunk")

        aliases = {n.ref: n.node_id for n in proposal.nodes if n.node_id}
        if aliases:
            proposal = proposal.model_copy(update={"edges": [e.model_copy(update={
                "source_ref": aliases.get(e.source_ref, e.source_ref), "target_ref": aliases.get(e.target_ref, e.target_ref),
            }) for e in proposal.edges]})
        replaced: set[str] = set()
        by_id = {e.id: e for e in existing_edges}
        edge_keys: set[tuple[str, str, str]] = set()
        for edge in proposal.edges:
            for pin in edge.evidence:
                if not reader.source(pin, bind=True):
                    raise AppError(422, "graph_material_unavailable", "关系依据已换版或不可访问。")
            if edge.replace_edge_id:
                old = by_id.get(edge.replace_edge_id)
                if not old or old.id in replaced or (old.source_node_id, old.target_node_id, old.relation) != (
                        edge.source_ref, edge.target_ref, edge.previous_relation):
                    raise AppError(409, "graph_relation_changed", "不能替换其他节点或已变更的关系。")
                replaced.add(old.id)
            if edge.source_ref not in allowed_refs or edge.target_ref not in allowed_refs:
                raise AppError(
                    502,
                    "graph_proposal_out_of_scope",
                    "A proposed edge references a node outside the proposal and target graph",
                    {"source_ref": edge.source_ref, "target_ref": edge.target_ref},
                )
            if edge.source_ref == edge.target_ref:
                raise AppError(
                    502,
                    "graph_proposal_self_loop",
                    "A graph proposal cannot contain a self-loop edge",
                    {"source_ref": edge.source_ref, "target_ref": edge.target_ref},
                )
            key = (edge.source_ref, edge.target_ref, edge.relation)
            if key in edge_keys:
                raise AppError(502, "graph_proposal_invalid", "A graph proposal contains a duplicate edge")
            edge_keys.add(key)

        # Added nodes must attach via at least one edge so the tree does not fragment.
        # Stronger contains-tree connectivity is enforced below.
        added_refs = {node.ref for node in proposal.nodes if node.change == "add"}
        if added_refs:
            attached: set[str] = set()
            for edge in proposal.edges:
                if edge.source_ref in added_refs:
                    attached.add(edge.source_ref)
                if edge.target_ref in added_refs:
                    attached.add(edge.target_ref)
            orphaned = sorted(added_refs - attached)
            if orphaned:
                raise AppError(
                    502,
                    "graph_proposal_orphaned_nodes",
                    "Every added node must connect through at least one edge so the graph stays connected",
                    {"orphaned_refs": orphaned},
                )

        # Project prerequisite edges (existing + proposed) and reject cycles.
        prereq_edges: list[tuple[str, str]] = []
        if mode == "update":
            for edge in existing_edges:
                if edge.relation == "prerequisite" and edge.id not in replaced:
                    prereq_edges.append((edge.source_node_id, edge.target_node_id))
        for edge in proposal.edges:
            if edge.relation == "prerequisite":
                prereq_edges.append((edge.source_ref, edge.target_ref))
        if self._has_prerequisite_cycle(prereq_edges):
            raise AppError(
                502,
                "graph_proposal_prerequisite_cycle",
                "The proposal would introduce a prerequisite cycle and break the learning order",
            )

        if mode == "update" and not proposal.nodes and not any(e.relation == "contains" for e in proposal.edges):
            return
        self._validate_contains_hierarchy(
            proposal,
            mode=mode,
            existing_ids=existing_ids,
            existing_nodes=existing_nodes,
            existing_edges=existing_edges,
            projected_node_types=projected_node_types,
        )

    def create_proposal(
        self,
        *,
        session: ChatSession,
        goal: Goal,
        graph: Graph | None,
        source_user_message: Message,
        source_assistant_message: Message,
        mode: str,
        base_revision: int,
        proposal: ModelConversationGraphProposal,
        provider_trace: dict[str, Any],
    ) -> GraphChangeSet:
        self.validate_proposal(proposal, mode=mode, graph=graph)
        item = self.change_sets.add(
            GraphChangeSet(
                workspace_id=self.workspace_id,
                session_id=session.id,
                goal_id=goal.id,
                graph_id=graph.id if graph else None,
                source_user_message_id=source_user_message.id,
                source_assistant_message_id=source_assistant_message.id,
                mode=mode,
                status="proposed",
                base_revision=base_revision,
                proposal=proposal.model_dump(mode="json"),
                provider_trace=dict(provider_trace),
            )
        )
        draft = GraphDraft(self.db, item, self.actor_id)
        draft.remember_nodes(graph)
        draft.save(new=True)
        self.audit.record(
            actor_id=self.actor_id,
            action="graph.change_set_proposed",
            resource_type="graph_change_set",
            resource_id=item.id,
            details={
                "session_id": session.id,
                "goal_id": goal.id,
                "graph_id": graph.id if graph else None,
                "mode": mode,
                "base_revision": base_revision,
                "source_user_message_id": source_user_message.id,
                "source_assistant_message_id": source_assistant_message.id,
                "provider_id": provider_trace.get("provider_id"),
            },
        )
        return item

    def append_batch(self, item: GraphChangeSet, batch: ModelConversationGraphProposal, graph: Graph | None,
                     *, replace_refs: set[str] | None = None, replace_relations: dict[int, str] | None = None,
                     expected_version: int | None = None) -> None:
        """Extend a pending review without changing any live graph facts."""
        if item.status != "proposed" or (graph and graph.revision != item.base_revision):
            raise AppError(409, "graph_draft_changed", "The draft or its base graph changed; refresh before appending")
        check_version(item, expected_version)
        if item.workspace_id != self.workspace_id or item.graph_id != (graph.id if graph else None):
            raise AppError(404, "graph_draft_not_found", "草案与目标图谱不匹配。")
        draft = GraphDraft(self.db, item, self.actor_id)
        previous = draft.data
        nodes = {node.ref: node for node in previous.nodes}
        for node in batch.nodes:
            old = nodes.get(node.ref)
            if old and old != node and (node.ref not in (replace_refs or set()) or
                                        (old.node_id, old.change) != (node.node_id, node.change)):
                raise AppError(409, "graph_draft_ref_conflict", "Reuse draft refs in edges or materials, not for different node definitions")
            nodes[node.ref] = node
        edges = {(e.source_ref, e.target_ref, e.relation): e for e in previous.edges}
        for i, e in enumerate(batch.edges):
            key = (e.source_ref, e.target_ref, e.relation)
            prior = (replace_relations or {}).get(i)
            if prior:
                old_key = (e.source_ref, e.target_ref, prior)
                if old_key not in edges or "contains" in (prior, e.relation) or key in edges:
                    raise AppError(409, "graph_relation_changed", "原草案关系不存在，或新关系已存在。")
                edges = {(key if k == old_key else k): (e if k == old_key else value) for k, value in edges.items()}
            else:
                edges.setdefault(key, e)
        materials = {(m.node_ref, m.file_id, m.chunk_id, m.relation_type): m for m in previous.materials}
        for m in batch.materials:
            materials.setdefault((m.node_ref, m.file_id, m.chunk_id, m.relation_type), m)
        draft.data = previous.model_copy(update=dict(summary=batch.summary, nodes=list(nodes.values()),
            edges=list(edges.values()), materials=list(materials.values())))
        active, _ = project(draft.data, draft.excluded)
        self.validate_proposal(active, mode=item.mode, graph=graph)
        draft.remember_nodes(graph)
        draft.save(batch=True)
        self._sync_component_snapshot(item)

    def review(self, session_id: str, change_set_id: str, *, edit: GraphDraftEdit | None = None,
               start: int = 0, limit: int = 50) -> dict[str, Any]:
        item = self._change_set(session_id, change_set_id)
        graph = self.db.scalar(select(Graph).where(Graph.workspace_id == self.workspace_id,
                                                    Graph.id == item.graph_id)) if item.graph_id else None
        if item.mode == "update" and graph is None:
            raise AppError(404, "graph_not_found", "原图不存在。")
        draft = GraphDraft(self.db, item, self.actor_id)
        if edit:
            draft.edit(edit, graph)
            if edit.action == "rebase":
                self.validate_proposal(project(draft.data, draft.excluded)[0], mode=item.mode, graph=graph)
            draft.remember_nodes(graph)
            draft.save()
            self._sync_component_snapshot(item)
            self.db.commit()
        active, ignored = project(draft.data, draft.excluded)
        issues, rows = draft.row_issues(graph, start=start, end=start + limit, include_sources=True)
        if item.status != "proposed":
            issues = {}
            for row in rows:
                if "材料已换版" not in (row["issue"] or ""):
                    row["issue"] = None
        aliases = {n.ref: n.node_id for n in draft.data.nodes if n.node_id}
        overlay = None
        if item.status == "proposed" and item.mode == "update":
            overlay = {
                "nodes": [{"id": n.node_id or n.ref, "label": n.label, "description": n.description,
                           "key": f"nodes:{i}", "added": not n.node_id}
                          for i, n in enumerate(draft.data.nodes) if f"nodes:{i}" not in ignored],
                "edges": [{"source": aliases.get(e.source_ref, e.source_ref), "target": aliases.get(e.target_ref, e.target_ref),
                           "relation": e.relation, "key": f"edges:{i}", "replace_edge_id": e.replace_edge_id,
                           "previous_relation": e.previous_relation}
                          for i, e in enumerate(draft.data.edges) if f"edges:{i}" not in ignored],
                "materials": [{"node": aliases.get(m.node_ref, m.node_ref), "key": f"materials:{i}"}
                              for i, m in enumerate(draft.data.materials) if f"materials:{i}" not in ignored],
            }
        return {"id": item.id, "session_id": session_id, "graph_id": item.graph_id, "mode": item.mode,
                "overlay": overlay, "conflicts": {k: v for k, v in issues.items() if k not in ignored},
                "can_undo": bool(draft.history['undo'] if item.status == 'proposed' else
                                 item.status == "confirmed" and graph and item.confirmed_revision == graph.revision),
                "can_redo": bool(draft.history['redo'] if item.status == 'proposed' else self._can_redo(item, graph)),
                "status": item.status, "title": draft.data.graph_title, "summary": draft.data.summary,
                "version": version(item), "base_revision": item.base_revision,
                "current_revision": graph.revision if graph else 0, "batches": draft.meta.get("batches", 1),
                "excluded": sorted(draft.excluded), "ignored": sorted(ignored), "active": item_counts(active),
                "total": item_counts(draft.data), "rows": rows, "start": start}

    @staticmethod
    def _can_redo(item: GraphChangeSet, graph: Graph | None) -> bool:
        return bool(item.status == 'undone' and item.mode == 'update' and graph and
                    (item.result or {}).get('restored_tip_revision') == graph.revision)

    @staticmethod
    def component_data(item: GraphChangeSet, *, can_undo: bool | None = None, can_redo: bool = False) -> dict[str, Any]:
        proposal = GraphChangeSetProposal.model_validate(item.proposal)
        result = dict(item.result or {})
        status = item.status
        undo_allowed = bool(can_undo) if can_undo is not None else status == "confirmed"
        if status == "proposed":
            allowed_events = ["confirm", "reject"]
        elif status == "confirmed" and undo_allowed:
            # Confirmed proposals keep an undo affordance only while the applied
            # revision is still the graph tip (checked again at undo time).
            allowed_events = ["undo"]
        elif status == 'undone' and can_redo:
            allowed_events = ['redo']
        else:
            allowed_events = []
        props = {
            "proposal_id": item.id,
            "session_id": item.session_id,
            "review": proposal.review,
            "mode": item.mode,
            "graph_id": item.graph_id,
            "goal_id": item.goal_id,
            "base_revision": item.base_revision,
            "confirmed_revision": item.confirmed_revision,
            "title": proposal.graph_title,
            "summary": proposal.summary,
            "status": status,
            "nodes": [
                {
                    "id": node.node_id or node.ref,
                    "ref": node.ref,
                    "node_id": node.node_id,
                    "label": node.label,
                    "description": node.description,
                    "node_type": node.node_type,
                    "change": node.change,
                    "rationale": node.rationale,
                }
                for node in proposal.nodes
            ],
            "edges": [dict(source_ref=e.source_ref, target_ref=e.target_ref, relation=e.relation,
                           rationale="" if e.evidence else e.rationale) for e in proposal.edges],
            "material_count": proposal.review.get("active", {}).get("materials", len(proposal.materials)),
            "confirmation_required": status == "proposed",
            "confirmed_node_ids": result.get("node_ids", {}),
            "rejection_reason": item.rejection_reason,
            "can_undo": status == "confirmed" and undo_allowed,
            "can_redo": status == "undone" and can_redo,
        }
        return {
            "component_type": "graph_update_proposal",
            "schema_version": "1.0",
            "props": props,
            "allowed_events": allowed_events,
        }

    def bind_component(self, item: GraphChangeSet, part: MessagePartRecord) -> None:
        item.component_part_id = part.id

    def ensure_component_bound(self, item: GraphChangeSet) -> None:
        """Locate and bind the proposal component part when the agent path skipped it.

        Agent tool emission creates the MessagePart via the generic artifact
        path and historically left ``component_part_id`` null. Confirm/reject
        then could not rewrite the durable card snapshot, so the UI still
        showed confirm buttons after acceptance. Resolve by proposal_id.
        """

        if item.component_part_id:
            return
        assistant = self.db.scalar(
            select(Message).where(
                Message.workspace_id == self.workspace_id,
                Message.id == item.source_assistant_message_id,
            )
        )
        if assistant is not None:
            for snapshot in assistant.parts or []:
                if not isinstance(snapshot, dict):
                    continue
                if snapshot.get("type") != "component":
                    continue
                data = snapshot.get("data")
                if not isinstance(data, dict):
                    continue
                if data.get("component_type") != "graph_update_proposal":
                    continue
                props = data.get("props") if isinstance(data.get("props"), dict) else {}
                if props.get("proposal_id") != item.id:
                    continue
                part_id = snapshot.get("id")
                if isinstance(part_id, str) and part_id:
                    exists = self.db.get(MessagePartRecord, part_id)
                    if exists is not None:
                        item.component_part_id = part_id
                        return
        # Fall back: scan component MessagePart rows for this proposal_id.
        candidates = list(
            self.db.scalars(
                select(MessagePartRecord).where(
                    MessagePartRecord.workspace_id == self.workspace_id,
                    MessagePartRecord.part_type == "component",
                )
            ).all()
        )
        for candidate in candidates:
            data = candidate.data if isinstance(candidate.data, dict) else {}
            if data.get("component_type") != "graph_update_proposal":
                continue
            props = data.get("props") if isinstance(data.get("props"), dict) else {}
            if props.get("proposal_id") == item.id:
                item.component_part_id = candidate.id
                return

    @staticmethod
    def _node_snapshot(node: GraphNode) -> dict[str, Any]:
        return {
            "id": node.id,
            "label": node.label,
            "description": node.description,
            "node_type": node.node_type,
        }

    @staticmethod
    def _material_snapshot(link: FileReference) -> dict[str, Any]:
        return dict(file_id=link.file_id, target_type=link.target_type, target_id=link.target_id,
                    relation=link.relation, locator=link.locator, metadata=link.metadata_json)

    def _sync_component_snapshot(self, item: GraphChangeSet) -> None:
        self.ensure_component_bound(item)
        graph = None
        if item.status in {"confirmed", "undone"} and item.graph_id:
            graph = self.db.scalar(
                select(Graph).where(
                    Graph.workspace_id == self.workspace_id,
                    Graph.id == item.graph_id,
                )
            )
        component = self.component_data(item, can_undo=graph is not None and graph.revision == item.confirmed_revision,
                                        can_redo=self._can_redo(item, graph))
        # A draft may be extended on later turns. Keep earlier review cards
        # consistent as well, particularly after acceptance or rejection.
        for part in self.db.scalars(select(MessagePartRecord)
            .join(MessageVersion, MessageVersion.id == MessagePartRecord.message_version_id)
            .join(Message, Message.id == MessageVersion.message_id).where(
            MessagePartRecord.workspace_id == self.workspace_id,
            Message.workspace_id == self.workspace_id,
            Message.session_id == item.session_id,
            MessagePartRecord.part_type == "component",
        )):
            data = part.data if isinstance(part.data, dict) else {}
            props = data.get("props")
            if part.id == item.component_part_id or (
                data.get("component_type") == "graph_update_proposal"
                and isinstance(props, dict) and props.get("proposal_id") == item.id
            ):
                part.data = component
        assistant = self.db.scalar(
            select(Message).where(
                Message.workspace_id == self.workspace_id,
                Message.id == item.source_assistant_message_id,
            )
        )
        if assistant is None:
            return
        updated_parts: list[dict[str, Any]] = []
        matched = False
        for snapshot in assistant.parts or []:
            if not isinstance(snapshot, dict):
                updated_parts.append(snapshot)
                continue
            data = snapshot.get("data") if isinstance(snapshot.get("data"), dict) else None
            props = data.get("props") if isinstance(data, dict) and isinstance(data.get("props"), dict) else {}
            is_target = False
            if item.component_part_id and snapshot.get("id") == item.component_part_id:
                is_target = True
            elif (
                snapshot.get("type") == "component"
                and isinstance(data, dict)
                and data.get("component_type") == "graph_update_proposal"
                and props.get("proposal_id") == item.id
            ):
                is_target = True
                if not item.component_part_id and isinstance(snapshot.get("id"), str):
                    if self.db.get(MessagePartRecord, snapshot["id"]) is not None:
                        item.component_part_id = snapshot["id"]
            if is_target:
                matched = True
                updated_parts.append(
                    {
                        **snapshot,
                        "status": "completed",
                        "data": dict(component),
                    }
                )
            else:
                updated_parts.append(snapshot)
        if matched:
            assistant.parts = updated_parts

    def _claim_review(self, item: GraphChangeSet, expected_version: int | None) -> None:
        check_version(item, expected_version)
        conditions = [GraphChangeSet.workspace_id == self.workspace_id, GraphChangeSet.id == item.id,
                      GraphChangeSet.status == item.status]
        stored = GraphChangeSet.proposal["review"]["version"].as_integer()
        conditions.append(stored == version(item) if item.proposal.get("review") else stored.is_(None))
        matched = self.db.execute(update(GraphChangeSet).where(*conditions).values(status=item.status)
                                  .execution_options(synchronize_session=False))
        if matched.rowcount != 1:
            raise AppError(409, "graph_draft_changed", "草案已改变，请刷新后重新审阅。")

    def confirm(self, session_id: str, change_set_id: str, *, expected_version: int | None = None) -> GraphChangeSet:
        return self._apply(session_id, change_set_id, expected_version=expected_version)

    def redo(self, session_id: str, change_set_id: str, *, expected_revision: int) -> GraphChangeSet:
        return self._apply(session_id, change_set_id, redo_revision=expected_revision)

    def _apply(self, session_id: str, change_set_id: str, *, expected_version: int | None = None,
               redo_revision: int | None = None) -> GraphChangeSet:
        self._session(session_id)
        item = self.db.scalar(select(GraphChangeSet).where(
            GraphChangeSet.workspace_id == self.workspace_id,
            GraphChangeSet.session_id == session_id,
            GraphChangeSet.id == change_set_id,
        ).with_for_update().execution_options(populate_existing=True))
        if item is None:
            raise AppError(404, "graph_change_set_not_in_session", "Graph change set does not belong to this session")
        self.ensure_component_bound(item)
        if redo_revision is not None:
            if (item.status != 'undone' or item.mode != 'update' or
                    (item.result or {}).get('restored_tip_revision') != redo_revision):
                raise AppError(409, 'graph_revision_conflict', '这次撤销已失效，请刷新图谱。')
        elif item.status == "confirmed":
            # Still re-sync the durable card so older agent-emitted proposals
            # that never bound component_part_id pick up the accepted UI.
            self._sync_component_snapshot(item)
            self.db.commit()
            self.db.refresh(item)
            return item
        elif item.status == "undone":
            raise AppError(409, "graph_change_set_undone", "已撤销的提案不能再次确认，请使用重做。")
        if item.status == "rejected":
            raise AppError(409, "graph_change_set_rejected", "A rejected graph change set cannot be confirmed")

        self._claim_review(item, expected_version)
        session = self._session(session_id)
        goal = self.db.scalar(
            select(Goal).where(
                Goal.workspace_id == self.workspace_id,
                Goal.id == item.goal_id,
            )
        )
        if goal is None:
            raise AppError(404, "goal_not_found", "The proposal goal no longer exists")
        draft = GraphDraft(self.db, item, self.actor_id)
        graph: Graph | None = None
        if item.mode == "update":
            graph = self.db.scalar(
                select(Graph).where(
                    Graph.workspace_id == self.workspace_id,
                    Graph.id == item.graph_id,
                ).with_for_update().execution_options(populate_existing=True)
            )
            if graph is None:
                raise AppError(404, "graph_not_found", "The proposal graph no longer exists")
            if graph.goal_id != goal.id:
                raise AppError(409, "graph_goal_mismatch", "The target graph no longer belongs to the proposal goal")
            expected_revision = item.base_revision if redo_revision is None else redo_revision
            if graph.revision != expected_revision:
                raise AppError(
                    409,
                    "graph_revision_conflict",
                    "图谱已有其他修改，不能直接重做。" if redo_revision is not None else
                    "The graph changed after this proposal was generated; generate a fresh proposal",
                    {"expected_revision": expected_revision, "current_revision": graph.revision},
                )
            if redo_revision is not None:
                for old in draft.baseline.get('__applied__', {}).get('replaced_edges', []):
                    evidence = self.db.get(GraphRelationEvidence, old['id'])
                    if (evidence.judgement if evidence else None) != old['judgement']:
                        raise AppError(409, 'graph_revision_conflict', '原关系的依据已被修改，不能直接重做。')
        elif goal.status not in {"confirmed", "candidate_ready", "approved"}:
            raise AppError(
                409,
                "goal_not_confirmed_for_graph",
                "Confirm the Goal before materializing a candidate graph",
            )

        proposal = draft.check(graph)
        self.validate_proposal(proposal, mode=item.mode, graph=graph)
        before_revision = graph.revision if graph else 0
        before_nodes: list[dict[str, Any]] = []
        if graph is None:
            graph = Graph(
                workspace_id=self.workspace_id,
                goal_id=goal.id,
                title=proposal.graph_title,
                status="candidate",
                revision=1,
            )
            self.db.add(graph)
            self.db.flush()
            confirmed_revision = 1
            if goal.status == "confirmed":
                goal.status = "candidate_ready"
        else:
            graph.revision += 1
            confirmed_revision = graph.revision

        ref_to_node_id: dict[str, str] = {}
        changed_nodes: list[GraphNode] = []
        previous_created_at: datetime | None = None
        for change in proposal.nodes:
            if change.change == "add":
                # study_route orders siblings by creation time, then UUID. Keep the
                # proposal's chapter order even when the clock repeats or goes back.
                created_at = utc_now()
                if previous_created_at is not None and created_at <= previous_created_at:
                    created_at = previous_created_at + timedelta(microseconds=1)
                previous_created_at = created_at
                # The repository flushes the node and then opens its eligibility
                # guard, so the guard never shares a flush with the node row it
                # references.
                node = self.nodes.add(
                    GraphNode(
                        workspace_id=self.workspace_id,
                        graph_id=graph.id,
                        label=change.label,
                        description=change.description,
                        node_type=change.node_type,
                        created_at=created_at,
                        updated_at=created_at,
                        retrieval_state="unverified",
                        evidence_state="none",
                    )
                )
            else:
                node = self.db.scalar(
                    select(GraphNode).where(
                        GraphNode.workspace_id == self.workspace_id,
                        GraphNode.graph_id == graph.id,
                        GraphNode.id == change.node_id,
                    )
                )
                if node is None:
                    raise AppError(409, "graph_node_changed", "A proposed graph node no longer exists")
                before_nodes.append(self._node_snapshot(node))
                node.label = change.label
                node.description = change.description
                node.node_type = change.node_type
            ref_to_node_id[change.ref] = node.id
            changed_nodes.append(node)

        existing_node_ids = set(
            self.db.scalars(
                select(GraphNode.id).where(
                    GraphNode.workspace_id == self.workspace_id,
                    GraphNode.graph_id == graph.id,
                )
            ).all()
        )

        def resolve_ref(ref: str) -> str:
            if ref in ref_to_node_id:
                return ref_to_node_id[ref]
            if ref in existing_node_ids:
                return ref
            raise AppError(409, "graph_edge_target_changed", "A proposed graph edge target no longer exists")

        existing_edge_keys = set(
            self.db.execute(
                select(GraphEdge.source_node_id, GraphEdge.target_node_id, GraphEdge.relation).where(
                    GraphEdge.workspace_id == self.workspace_id,
                    GraphEdge.graph_id == graph.id,
                )
            ).all()
        )
        created_edges: list[GraphEdge] = []
        replaced_edges = []
        applied_edges = {}
        for edge_change in proposal.edges:
            source_id = resolve_ref(edge_change.source_ref)
            target_id = resolve_ref(edge_change.target_ref)
            key = (source_id, target_id, edge_change.relation)
            if key in existing_edge_keys:
                continue
            judgement = edge_change.model_dump(mode="json", include={"rationale", "origin", "conditions", "evidence"})
            evidence = None
            if edge_change.replace_edge_id:
                edge = self.db.get(GraphEdge, edge_change.replace_edge_id)
                evidence = self.db.get(GraphRelationEvidence, edge.id)
                replaced_edges.append({"id": edge.id, "relation": edge.relation,
                                       "judgement": evidence.judgement if evidence else None})
                edge.relation = edge_change.relation
            else:
                edge = GraphEdge(workspace_id=self.workspace_id, graph_id=graph.id, source_node_id=source_id,
                                 target_node_id=target_id, relation=edge_change.relation)
                self.db.add(edge)
                self.db.flush()
                created_edges.append(edge)
            if edge.relation != "contains":
                if evidence is None:
                    evidence = GraphRelationEvidence(workspace_id=self.workspace_id, edge_id=edge.id)
                    self.db.add(evidence)
                evidence.judgement = judgement
            applied_edges[edge.id] = [source_id, target_id, edge.relation, judgement if evidence else None]
            existing_edge_keys.add(key)

        created_material_ids: list[str] = []
        applied_materials = {}
        if proposal.materials:
            reader = LearningMaterialReader(self.db, self.workspace_id, self.actor_id)
            reader.preload(proposal.materials)
            for material in proposal.materials:
                resolved = reader.resolve(material.file_id, material.chunk_id)
                if resolved is None:
                    raise AppError(422, "graph_material_unavailable", "A source chunk is no longer available")
                file, chunk = resolved
                target_id = resolve_ref(material.node_ref)
                # Distinct chunks may share a PDF page or slide locator.
                locator = f"chunk:{chunk.id}"
                existing = self.db.scalar(select(FileReference.id).where(
                    FileReference.workspace_id == self.workspace_id,
                    FileReference.file_id == file.id,
                    FileReference.target_type == "node", FileReference.target_id == target_id,
                    FileReference.relation == material.relation_type, FileReference.locator == locator,
                ))
                if existing:
                    continue
                link = FileReference(
                    workspace_id=self.workspace_id, file_id=file.id, target_type="node",
                    target_id=target_id, relation=material.relation_type, locator=locator,
                    metadata_json={
                        "chunk_id": chunk.id, "document_revision_id": chunk.document_revision_id,
                        "content_hash": chunk.content_hash, "source_locator": chunk.locator,
                        "fragment_label": chunk.locator, "relation_type": material.relation_type,
                        "source": "ai", "status": "confirmed",
                    },
                )
                self.db.add(link)
                self.db.flush()
                created_material_ids.append(link.id)
                applied_materials[link.id] = self._material_snapshot(link)

        after_nodes = [self._node_snapshot(node) for node in changed_nodes]
        draft.baseline.pop('__history__', None)
        draft.baseline['__applied__'] = {'edges': applied_edges, 'materials': applied_materials,
                                         'replaced_edges': replaced_edges}
        if 0 in draft.pages:
            draft.pages[0].changes = draft.baseline
        else:
            from app.domain.models import GraphDraftPage
            self.db.add(GraphDraftPage(workspace_id=self.workspace_id, change_set_id=item.id, page=0, changes=draft.baseline))
        revision = GraphRevision(
            workspace_id=self.workspace_id,
            graph_id=graph.id,
            revision=confirmed_revision,
            change_type='conversation_graph_redo' if redo_revision is not None else (
                "conversation_graph_create" if item.mode == "create" else "conversation_graph_update"
            ),
            resource_id=item.id,
            before={
                "graph_revision": before_revision,
                "nodes": before_nodes,
                "replaced_edges": [{"id": old["id"], "relation": old["relation"]} for old in replaced_edges],
            },
            after={
                "graph_revision": confirmed_revision,
                "summary": proposal.summary,
                "nodes": after_nodes,
                "edges": [
                    {
                        "id": edge.id,
                        "source_node_id": edge.source_node_id,
                        "target_node_id": edge.target_node_id,
                        "relation": edge.relation,
                    }
                    for edge in created_edges
                ],
                "evidence_refs": {
                    "session_id": session.id,
                    "user_message_id": item.source_user_message_id,
                    "assistant_message_id": item.source_assistant_message_id,
                    "graph_change_set_id": item.id,
                },
                "mastery_evidence_created": False,
            },
            actor_id=self.actor_id,
        )
        self.db.add(revision)

        item.graph_id = graph.id
        item.status = "confirmed"
        item.confirmed_revision = confirmed_revision
        item.reviewed_by = self.actor_id
        item.reviewed_at = datetime.now(timezone.utc)
        item.result = {
            "node_ids": ref_to_node_id,
            "edge_ids": [edge.id for edge in created_edges],
            "added_node_ids": [ref_to_node_id[n.ref] for n in proposal.nodes if n.change == "add"],
            "material_ids": created_material_ids,
        }
        if item.mode == "create":
            # 确认 create 提案视作通过审核：直接发布为正式图谱。提案校验已经
            # 保证结构合规（单根、每个非根节点恰好一个 contains 父、无环、
            # 无重复标签/边、无孤立节点），物化后的候选图谱天然满足可发布性
            # 门槛。智能体模式没有单独的发布步骤，发布后学习会话才能绑定图谱。
            self._publish_created_graph(graph, goal, item)
        else:
            # A learning Session can only bind a published Graph. The candidate graph
            # is addressable through the Goal; the session is bound when the graph is
            # published (GoalService.publish), so an un-reviewed candidate is never
            # bound to a session that the model can treat as its learning graph.
            if graph.status == "published":
                session.graph_id = graph.id
        if session.goal_id is None:
            session.goal_id = goal.id
        if item.mode == "create":
            graph.cover_svg = generate_automatic_graph_cover(
                graph.title, node_labels=[node.label for node in changed_nodes if node.node_type != "root"]
            )
            cover = graph.cover_svg
        else:
            # Preserve the update preview without changing a saved bookshelf cover.
            cover_nodes = self.db.scalars(
                select(GraphNode).where(
                    GraphNode.workspace_id == self.workspace_id,
                    GraphNode.graph_id == graph.id,
                ).order_by(GraphNode.id)
            ).all()
            cover = generate_graph_cover(
                graph.title,
                node_labels=[node.label for node in cover_nodes],
                progress=sum(node.mastery_stars >= 3 for node in cover_nodes) / len(cover_nodes) if cover_nodes else 0.0,
            )
        item.result = {**item.result, "cover_svg": cover}
        self._sync_component_snapshot(item)
        self.audit.record(
            actor_id=self.actor_id,
            action="graph.change_set_redone" if redo_revision is not None else "graph.change_set_confirmed",
            resource_type="graph_change_set",
            resource_id=item.id,
            details={
                "session_id": session.id,
                "goal_id": goal.id,
                "graph_id": graph.id,
                "revision": confirmed_revision,
                "node_change_count": len(proposal.nodes),
                "edge_add_count": len(created_edges),
                "source_user_message_id": item.source_user_message_id,
                "source_assistant_message_id": item.source_assistant_message_id,
                "mastery_evidence_created": False,
            },
        )
        from app.services.project_activity import touch_project_activity
        touch_project_activity(self.db, self.workspace_id, graph_id=graph.id, goal_id=goal.id)
        self.db.commit()
        self.db.refresh(item)
        return item

    def _publish_created_graph(
        self,
        graph: Graph,
        goal: Goal,
        item: GraphChangeSet,
    ) -> None:
        """Publish a just-materialized create-mode graph immediately.

        智能体模式的 create 提案没有独立发布步骤：用户点击「确认」即视为审核
        通过，图谱直接进入 published，Goal 进入 approved。学习会话随后绑定该
        图谱（学习会话只能绑定已发布的图谱）。
        """
        if graph.status != "candidate":
            return
        graph.status = "published"
        graph.published_at = utc_now()
        goal.status = "approved"
        session_ids = set(
            self.db.scalars(
                select(GraphChangeSet.session_id).where(
                    GraphChangeSet.workspace_id == self.workspace_id,
                    GraphChangeSet.graph_id == graph.id,
                    GraphChangeSet.status == "confirmed",
                )
            ).all()
        )
        if not session_ids:
            return
        self.db.execute(
            update(ChatSession)
            .where(
                ChatSession.workspace_id == self.workspace_id,
                ChatSession.id.in_(session_ids),
                ChatSession.goal_id == goal.id,
                ChatSession.graph_id.is_(None),
                ChatSession.status == "active",
            )
            .values(graph_id=graph.id)
            .execution_options(synchronize_session=False)
        )

    def reject(self, session_id: str, change_set_id: str, reason: str = "", *, expected_version: int | None = None) -> GraphChangeSet:
        item = self._change_set(session_id, change_set_id)
        self.ensure_component_bound(item)
        if item.status == "rejected":
            self._sync_component_snapshot(item)
            self.db.commit()
            self.db.refresh(item)
            return item
        if item.status == "confirmed":
            raise AppError(409, "graph_change_set_confirmed", "A confirmed graph change set cannot be rejected; use undo instead")
        if item.status == "undone":
            raise AppError(409, "graph_change_set_undone", "An undone graph change set cannot be rejected")
        self._claim_review(item, expected_version)
        item.status = "rejected"
        item.reviewed_by = self.actor_id
        item.reviewed_at = datetime.now(timezone.utc)
        item.rejection_reason = reason.strip()
        self._sync_component_snapshot(item)
        self.audit.record(
            actor_id=self.actor_id,
            action="graph.change_set_rejected",
            resource_type="graph_change_set",
            resource_id=item.id,
            details={"session_id": session_id, "reason": item.rejection_reason},
        )
        self.db.commit()
        self.db.refresh(item)
        return item

    def undo(self, session_id: str, change_set_id: str, *, expected_revision: int | None = None) -> GraphChangeSet:
        """Reverse a confirmed conversation graph change set if it is still the tip.

        - create mode: delete nodes/edges created by this proposal when the
          resulting graph would otherwise only contain those nodes, then drop
          the empty candidate graph.
        - update mode: delete edges created by this proposal, delete nodes
          added by this proposal, and restore updated node fields from the
          revision before-snapshot. Only allowed when the graph revision is
          still the confirmed tip so later edits are not silently discarded.
        """

        item = self._change_set(session_id, change_set_id)
        self.ensure_component_bound(item)
        if item.status == "undone":
            self._sync_component_snapshot(item)
            self.db.commit()
            self.db.refresh(item)
            return item
        if item.status != "confirmed":
            raise AppError(
                409,
                "graph_change_set_not_confirmed",
                "Only a confirmed graph change set can be undone",
                {"status": item.status},
            )
        if not item.graph_id or item.confirmed_revision is None:
            raise AppError(
                409,
                "graph_change_set_missing_result",
                "This confirmed proposal is missing the applied graph revision metadata",
            )

        self._claim_review(item, None)
        graph = self.db.scalar(
            select(Graph).where(
                Graph.workspace_id == self.workspace_id,
                Graph.id == item.graph_id,
            ).with_for_update().execution_options(populate_existing=True)
        )
        if graph is None:
            raise AppError(404, "graph_not_found", "The proposal graph no longer exists")
        if graph.revision != item.confirmed_revision or (expected_revision is not None and graph.revision != expected_revision):
            raise AppError(
                409,
                "graph_revision_conflict",
                "The graph has newer revisions; undo is only available for the latest applied proposal",
                {
                    "expected_revision": item.confirmed_revision,
                    "current_revision": graph.revision,
                },
            )

        revision = self.db.scalar(
            select(GraphRevision).where(
                GraphRevision.workspace_id == self.workspace_id,
                GraphRevision.graph_id == graph.id,
                GraphRevision.revision == item.confirmed_revision,
                GraphRevision.resource_id == item.id,
            )
        )
        if revision is None:
            raise AppError(
                409,
                "graph_revision_missing",
                "The applied graph revision for this proposal could not be found",
            )

        result = dict(item.result or {})
        created_node_ids = set(result["added_node_ids"]) if "added_node_ids" in result else {
            node_id
            for ref, node_id in dict(result.get("node_ids") or {}).items()
            if isinstance(node_id, str)
            and any(
                change.change == "add" and change.ref == ref
                for change in GraphChangeSetProposal.model_validate(item.proposal).nodes
            )
        }
        # Prefer explicit edge ids recorded at confirm time.
        created_edge_ids = {
            edge_id for edge_id in (result.get("edge_ids") or []) if isinstance(edge_id, str)
        }

        before = dict(revision.before or {})
        saved_draft = GraphDraft(self.db, item, self.actor_id)
        applied = saved_draft.baseline.get('__applied__', {})
        if applied:
            edge_snapshots = applied['edges']
            current_edges = {e.id: [e.source_node_id, e.target_node_id, e.relation, judgement]
                for e, judgement in self.db.execute(select(GraphEdge, GraphRelationEvidence.judgement).outerjoin(
                    GraphRelationEvidence, GraphRelationEvidence.edge_id == GraphEdge.id).where(
                    GraphEdge.workspace_id == self.workspace_id, GraphEdge.graph_id == graph.id,
                    GraphEdge.id.in_(edge_snapshots)))}
            current_materials = {link.id: self._material_snapshot(link) for link in self.db.scalars(
                select(FileReference).where(FileReference.workspace_id == self.workspace_id,
                                            FileReference.id.in_(applied['materials'])))}
            nodes = {snap['id']: snap for snap in revision.after.get('nodes', [])}
            current_nodes = {n.id: self._node_snapshot(n) for n in self.db.scalars(select(GraphNode).where(
                GraphNode.workspace_id == self.workspace_id, GraphNode.graph_id == graph.id, GraphNode.id.in_(nodes)))}
            if edge_snapshots != current_edges or applied['materials'] != current_materials or nodes != current_nodes:
                raise AppError(409, 'graph_revision_conflict', '本次写入的节点、关系或资料已被修改，不能直接撤销。')
        if created_node_ids and self.db.scalar(select(FileReference.id).where(
            FileReference.workspace_id == self.workspace_id, FileReference.target_type == "node",
            FileReference.target_id.in_(created_node_ids), FileReference.id.not_in(result.get("material_ids", []))
        ).limit(1)):
            raise AppError(409, "graph_revision_conflict", "新增节点已有其他资料，不能直接撤销。")
        for saved in applied.get('replaced_edges', before.get("replaced_edges", [])):
            edge = self.db.get(GraphEdge, saved["id"])
            if not edge or edge.workspace_id != self.workspace_id or edge.graph_id != graph.id:
                raise AppError(409, "graph_revision_conflict", "被替换的关系已改变，不能直接撤销。")
            edge.relation = saved["relation"]
            evidence = self.db.get(GraphRelationEvidence, edge.id)
            if saved["judgement"]:
                if not evidence:
                    evidence = GraphRelationEvidence(workspace_id=self.workspace_id, edge_id=edge.id)
                    self.db.add(evidence)
                evidence.judgement = saved["judgement"]
            elif evidence:
                self.db.delete(evidence)
        for link in self.db.scalars(select(FileReference).where(
            FileReference.workspace_id == self.workspace_id,
            FileReference.id.in_(result.get("material_ids") or []),
        )):
            self.db.delete(link)
        before_nodes = {
            snap["id"]: snap
            for snap in (before.get("nodes") or [])
            if isinstance(snap, dict) and isinstance(snap.get("id"), str)
        }

        # 1) Delete edges created by this proposal.
        if created_edge_ids:
            edges = list(
                self.db.scalars(
                    select(GraphEdge).where(
                        GraphEdge.workspace_id == self.workspace_id,
                        GraphEdge.graph_id == graph.id,
                        GraphEdge.id.in_(created_edge_ids),
                    )
                ).all()
            )
            for edge in edges:
                self.db.delete(edge)

        # 2) Restore updated nodes from before-snapshot.
        for node_id, snap in before_nodes.items():
            node = self.db.scalar(
                select(GraphNode).where(
                    GraphNode.workspace_id == self.workspace_id,
                    GraphNode.graph_id == graph.id,
                    GraphNode.id == node_id,
                )
            )
            if node is None:
                continue
            if "label" in snap:
                node.label = str(snap["label"] or node.label)
            if "description" in snap:
                node.description = str(snap.get("description") or "")
            if "node_type" in snap and snap["node_type"]:
                node.node_type = str(snap["node_type"])

        # 3) Delete nodes added by this proposal (and any remaining edges on them).
        if created_node_ids:
            dangling_edges = list(
                self.db.scalars(
                    select(GraphEdge).where(
                        GraphEdge.workspace_id == self.workspace_id,
                        GraphEdge.graph_id == graph.id,
                    ).where(
                        (GraphEdge.source_node_id.in_(created_node_ids))
                        | (GraphEdge.target_node_id.in_(created_node_ids))
                    )
                ).all()
            )
            for edge in dangling_edges:
                if edge.id not in created_edge_ids:
                    raise AppError(409, "graph_revision_conflict", "新增节点已有其他关系，不能直接撤销。")
            for node_id in created_node_ids:
                node = self.db.scalar(
                    select(GraphNode).where(
                        GraphNode.workspace_id == self.workspace_id,
                        GraphNode.graph_id == graph.id,
                        GraphNode.id == node_id,
                    )
                )
                if node is not None:
                    self.db.delete(node)

        before_revision = int(before.get("graph_revision") or item.base_revision or 0)
        remaining_nodes = list(
            self.db.scalars(
                select(GraphNode).where(
                    GraphNode.workspace_id == self.workspace_id,
                    GraphNode.graph_id == graph.id,
                )
            ).all()
        )
        session = self._session(session_id)
        deleted_graph = False
        restored_tip: int | None = None
        if item.mode == "create" and not remaining_nodes:
            residual_edges = list(
                self.db.scalars(
                    select(GraphEdge).where(
                        GraphEdge.workspace_id == self.workspace_id,
                        GraphEdge.graph_id == graph.id,
                    )
                ).all()
            )
            for edge in residual_edges:
                self.db.delete(edge)
            # Drop tip revision rows owned by this change set, then the empty graph.
            tip_revisions = list(
                self.db.scalars(
                    select(GraphRevision).where(
                        GraphRevision.workspace_id == self.workspace_id,
                        GraphRevision.graph_id == graph.id,
                        GraphRevision.resource_id == item.id,
                    )
                ).all()
            )
            for tip in tip_revisions:
                self.db.delete(tip)
            # No ORM relationship orders these deletes under foreign keys.
            self.db.flush()
            self.db.delete(graph)
            deleted_graph = True
            if session.graph_id == item.graph_id:
                session.graph_id = None
            item.graph_id = None
            item.confirmed_revision = None
        else:
            # Advance tip with an undo revision so history stays monotonic and
            # subsequent proposals target the restored tip cleanly.
            undo_revision_number = graph.revision + 1
            self.db.add(
                GraphRevision(
                    workspace_id=self.workspace_id,
                    graph_id=graph.id,
                    revision=undo_revision_number,
                    change_type="conversation_graph_undo",
                    resource_id=item.id,
                    before={
                        "graph_revision": graph.revision,
                        "undone_change_set_id": item.id,
                        "undone_confirmed_revision": item.confirmed_revision,
                    },
                    after={
                        "graph_revision": undo_revision_number,
                        "content_restored_to_revision": before_revision,
                        "restored_nodes": list(before_nodes.values()),
                        "deleted_node_ids": sorted(created_node_ids),
                        "deleted_edge_ids": sorted(created_edge_ids),
                    },
                    actor_id=self.actor_id,
                )
            )
            graph.revision = undo_revision_number
            restored_tip = undo_revision_number
            item.confirmed_revision = None

        item.status = "undone"
        item.reviewed_by = self.actor_id
        item.reviewed_at = datetime.now(timezone.utc)
        item.result = {
            **result,
            "undone": True,
            "deleted_graph": deleted_graph,
            "restored_tip_revision": restored_tip,
            "content_restored_to_revision": before_revision if not deleted_graph else None,
        }
        self._sync_component_snapshot(item)
        self.audit.record(
            actor_id=self.actor_id,
            action="graph.change_set_undone",
            resource_type="graph_change_set",
            resource_id=item.id,
            details={
                "session_id": session_id,
                "graph_id": graph.id if not deleted_graph else None,
                "deleted_graph": deleted_graph,
                "restored_tip_revision": restored_tip,
                "content_restored_to_revision": before_revision if not deleted_graph else None,
                "deleted_node_count": len(created_node_ids),
                "deleted_edge_count": len(created_edge_ids),
            },
        )
        if not deleted_graph:
            from app.services.project_activity import touch_project_activity
            touch_project_activity(self.db, self.workspace_id, graph_id=graph.id)
        self.db.commit()
        self.db.refresh(item)
        return item
