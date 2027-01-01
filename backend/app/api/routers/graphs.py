from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Query
from sqlalchemy import func, select

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.providers.factory import model_provider_for_workspace
from app.domain.schemas.common import ActionResponse
from app.domain.schemas.graph_transfer import GraphArchive
from app.services.graph_transfer import import_graphs
from app.domain.memory_event_models import LearningNodeState
from app.domain.models import Graph, GraphNode
from app.core.errors import AppError
from app.services.user_preferences import CanvasPositionPatch, WorkspaceUserPreferences
from app.domain.graph_cover_models import COVER_ACTIVE_STATUSES, GraphCoverJob
from app.domain.schemas.graphs import (
    GraphCoverAIJobView,
    GraphCoverAIRequest,
    GraphCoverDraftRequest,
    GraphCoverDraftView,
    GraphCoverUpdateRequest,
    GraphCoverView,
    GraphNodeView,
    GraphRevisionView,
    GraphSummary,
    GraphView,
    MultiNodeStudyRequest,
    MultiNodeStudyResponse,
    NodeMergeDecisionRequest,
    NodeMergePreview,
    NodeMergePreviewRequest,
    NodeMergeView,
    NodeQuestionView,
    RetryNodeRequest,
    UpdateNodeRequest,
)
from app.domain.schemas.node_resources import (
    NodeResourceItemView,
    NodeResourceLinkCreateRequest,
    NodeResourceLinkUpdateRequest,
    NodeResourcesResponse,
    ResourceKind,
)
from app.services.graphs import GraphService
from app.services.authorization import AuthorizationService
from app.services.graph_cover import resolve_graph_cover
from app.services.graph_cover_ai import GraphCoverAIService
from app.services.graph_cover_management import GraphCoverService
from app.services.node_resources import NodeResourceService
from app.services.knowledge_discovery import KnowledgeDiscovery, ScanRequest


router = APIRouter(prefix="/graphs", tags=["graphs"])


def discovery(db: DB, context: CurrentWorkspace) -> KnowledgeDiscovery:
    return KnowledgeDiscovery(db, context.workspace_id, context.principal.user_id)


@router.post("/knowledge/scans", status_code=201)
def start_knowledge_scan(payload: ScanRequest, db: DB, context: CurrentWorkspace):
    context.require_permission("workspace.write")
    return discovery(db, context).start(payload)


@router.get("/knowledge/scans")
def recent_knowledge_scans(db: DB, context: CurrentWorkspace, graph_id: str | None = None, file_id: str | None = None):
    return discovery(db, context).recent(graph_id, file_id)


@router.get("/knowledge/scans/{scan_id}")
def knowledge_scan(scan_id: str, db: DB, context: CurrentWorkspace):
    svc = discovery(db, context)
    return svc.view(svc.get(scan_id))


@router.post("/knowledge/scans/{scan_id}/advance")
def advance_knowledge_scan(scan_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
                           cursor: int = Query(ge=0)):
    from app.services.chat_service_factory import build_chat_service

    context.require_permission("workspace.write")
    chat = build_chat_service(db, workspace_context=context, settings=settings, agent_mode=False)
    return discovery(db, context).advance(scan_id, cursor, chat)


@router.post("/knowledge/scans/{scan_id}/proposal")
def knowledge_scan_proposal(scan_id: str, db: DB, context: CurrentWorkspace):
    context.require_permission("workspace.write")
    return discovery(db, context).propose(scan_id)


@router.get("/{graph_id}/nodes/{node_id}/relations")
def node_relations(graph_id: str, node_id: str, db: DB, context: CurrentWorkspace):
    svc = discovery(db, context)
    svc.graph(graph_id)
    node = db.get(GraphNode, node_id)
    if not node or node.workspace_id != context.workspace_id or node.graph_id != graph_id:
        raise AppError(404, "graph_node_not_found", "节点不存在。")
    return svc.reader.judgements(graph_id, [node_id])


def service(db: DB, context: CurrentWorkspace, settings: AppSettings) -> GraphService:
    authorization = AuthorizationService(db, context.principal)
    return GraphService(
        db,
        context.workspace_id,
        context.principal.user_id,
        model_provider_for_workspace(db, context.workspace_id, settings),
        graph_access_checker=lambda graph_id, permission: authorization.can_access_bindings(
            context.workspace,
            permission,
            graph_id=graph_id,
        ),
    )


@router.get("", response_model=list[GraphSummary])
def list_graphs(db: DB, context: CurrentWorkspace, settings: AppSettings) -> list[GraphSummary]:
    """列出当前工作区的目标图谱。无请求体，输出图谱 ID、名称、状态和节点统计。"""
    authz = AuthorizationService(db, context.principal)
    all_graphs = service(db, context, settings).list()
    accessible_ids = authz.filter_accessible_ids(
        context.workspace, "graph", [item.id for item in all_graphs], "read"
    )
    graph_items = [item for item in all_graphs if item.id in accessible_ids]
    node_labels: dict[str, list[str]] = {}
    mastered_counts: dict[str, int] = {}
    ai_cover_active: set[str] = set()
    last_studied: dict[str, datetime] = {}
    if graph_items:
        graph_ids = [item.id for item in graph_items]
        nodes = db.execute(
            select(GraphNode.graph_id, GraphNode.label, GraphNode.mastery_stars)
            .where(
                GraphNode.workspace_id == context.workspace_id,
                GraphNode.graph_id.in_(graph_ids),
            )
            .order_by(GraphNode.graph_id, GraphNode.id)
        ).all()
        for graph_id, label, mastery_stars in nodes:
            node_labels.setdefault(graph_id, []).append(label)
            if mastery_stars >= 3:
                mastered_counts[graph_id] = mastered_counts.get(graph_id, 0) + 1
        # Read personal learning evidence in one batch; graph edits and cover changes
        # are not learning events. Assessment counts as learning activity too.
        activity_rows = db.execute(
            select(
                GraphNode.graph_id,
                func.max(LearningNodeState.last_studied_at),
                func.max(LearningNodeState.last_assessed_at),
            )
            .join(LearningNodeState, LearningNodeState.knowledge_node_id == GraphNode.id)
            .where(
                GraphNode.workspace_id == context.workspace_id,
                GraphNode.graph_id.in_(graph_ids),
                LearningNodeState.workspace_id == context.workspace_id,
                LearningNodeState.tenant_id == context.principal.tenant_id,
                LearningNodeState.subject_user_id == context.principal.user_id,
            )
            .group_by(GraphNode.graph_id)
        )
        for graph_id, studied_at, assessed_at in activity_rows:
            timestamps = [
                value if value.tzinfo else value.replace(tzinfo=timezone.utc)
                for value in (studied_at, assessed_at) if value is not None
            ]
            if timestamps:
                last_studied[graph_id] = max(timestamps)
        # One batched lookup keeps the shelf able to show an in-flight AI cover
        # after a reload, instead of polling every card.
        ai_cover_active = set(
            db.scalars(
                select(GraphCoverJob.graph_id).where(
                    GraphCoverJob.workspace_id == context.workspace_id,
                    GraphCoverJob.graph_id.in_(graph_ids),
                    GraphCoverJob.status.in_(COVER_ACTIVE_STATUSES),
                )
            ).all()
        )
    return [
        GraphSummary.model_validate({
            **item.__dict__,
            "cover_svg": resolve_graph_cover(
                item.cover_svg, item.title,
                node_labels=node_labels.get(item.id),
                progress=mastered_counts.get(item.id, 0) / max(1, len(node_labels.get(item.id, []))),
            ),
            "cover_ai_active": item.id in ai_cover_active,
            "node_count": len(node_labels.get(item.id, [])),
            "mastered_node_count": mastered_counts.get(item.id, 0),
            "last_studied_at": last_studied.get(item.id),
        })
        for item in graph_items
    ]


@router.post("/import", response_model=list[GraphSummary], status_code=201)
def import_graph_archive(
    payload: GraphArchive, db: DB, context: CurrentWorkspace,
) -> list[GraphSummary]:
    context.require_permission("workspace.write")
    return [GraphSummary.model_validate(graph) for graph in import_graphs(
        db, context.workspace_id, context.principal.user_id, payload,
    )]


@router.patch("/{graph_id}/cover", response_model=GraphCoverView)
def update_graph_cover(
    graph_id: str,
    payload: GraphCoverUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> GraphCoverView:
    """Select a generated/template/image cover without changing graph revision."""
    authz = AuthorizationService(db, context.principal)
    service = GraphCoverService(
        db, context.workspace_id, context.principal.user_id,
        can_access=lambda target_id, permission: authz.can_access_resource(context.workspace, "graph", target_id, permission),
    )
    return service.update(graph_id, payload)


@router.get("/{graph_id}/cover", response_model=GraphCoverView)
def graph_cover(graph_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> GraphCoverView:
    authz = AuthorizationService(db, context.principal)
    return GraphCoverService(
        db, context.workspace_id, context.principal.user_id,
        can_access=lambda target_id, permission: authz.can_access_resource(context.workspace, "graph", target_id, permission),
    ).read(graph_id)


def _cover_ai_service(db, context) -> GraphCoverAIService:
    authz = AuthorizationService(db, context.principal)
    return GraphCoverAIService(
        db, context.workspace_id, context.principal.user_id,
        can_access=lambda target_id, permission: authz.can_access_resource(context.workspace, "graph", target_id, permission),
    )


@router.post("/{graph_id}/cover/ai/draft", response_model=GraphCoverDraftView)
def draft_ai_graph_cover(
    graph_id: str,
    payload: GraphCoverDraftRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> GraphCoverDraftView:
    """Phase 1: let the model propose a cover brief the user can edit.

    Synchronous on purpose — the draft is one short text response, and the user
    is waiting to *read* it before deciding whether to spend image-model money.
    """
    return GraphCoverDraftView.model_validate(
        _cover_ai_service(db, context).draft(
            graph_id,
            engine=payload.engine,
            hint=payload.hint,
            provider_id=payload.provider_id,
            model_id=payload.model_id,
        )
    )


@router.post("/{graph_id}/cover/ai", response_model=GraphCoverAIJobView, status_code=202)
def start_ai_graph_cover(
    graph_id: str,
    payload: GraphCoverAIRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> GraphCoverAIJobView:
    """Phase 2: submit the confirmed brief; the worker draws it in the background."""
    return GraphCoverAIJobView.model_validate(
        _cover_ai_service(db, context).submit(
            graph_id,
            engine=payload.engine,
            prompt=payload.prompt,
            prompt_source=payload.prompt_source,
            provider_id=payload.provider_id,
            model_id=payload.model_id,
        )
    )


@router.get("/{graph_id}/cover/ai", response_model=GraphCoverAIJobView)
def ai_graph_cover_status(graph_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> GraphCoverAIJobView:
    return GraphCoverAIJobView.model_validate(_cover_ai_service(db, context).status(graph_id))


@router.post("/{graph_id}/cover/ai/cancel", response_model=GraphCoverAIJobView)
def cancel_ai_graph_cover(graph_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> GraphCoverAIJobView:
    return GraphCoverAIJobView.model_validate(_cover_ai_service(db, context).cancel(graph_id))


@router.get("/merges", response_model=list[NodeMergeView])
def list_node_merges(db: DB, context: CurrentWorkspace, settings: AppSettings) -> list[NodeMergeView]:
    return [NodeMergeView.model_validate(item) for item in service(db, context, settings).list_node_merges()]


@router.post("/merges/preview", response_model=NodeMergePreview)
def preview_node_merge(
    payload: NodeMergePreviewRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> NodeMergePreview:
    return service(db, context, settings).preview_node_merge(payload)


@router.post("/merges", response_model=NodeMergeView, status_code=201)
def decide_node_merge(
    payload: NodeMergeDecisionRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> NodeMergeView:
    return NodeMergeView.model_validate(service(db, context, settings).decide_node_merge(payload))


@router.post("/merges/{merge_id}/undo", response_model=NodeMergeView)
def undo_node_merge(
    merge_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> NodeMergeView:
    return NodeMergeView.model_validate(service(db, context, settings).undo_node_merge(merge_id))


@router.get("/{graph_id}", response_model=GraphView)
def graph_detail(graph_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> GraphView:
    """读取图谱详情。输入图谱 ID，输出图谱状态、节点、边和审核相关信息。"""
    return service(db, context, settings).detail(graph_id)


def _canvas_preferences(graph_id: str, db: DB, context: CurrentWorkspace) -> WorkspaceUserPreferences:
    graph = db.get(Graph, graph_id)
    if graph is None or graph.workspace_id != context.workspace_id or not AuthorizationService(
        db, context.principal,
    ).can_access_bindings(context.workspace, "read", graph_id=graph_id):
        raise AppError(404, "graph_not_found", "Graph was not found")
    return WorkspaceUserPreferences(db, context.workspace_id, context.principal.user_id)


@router.get("/{graph_id}/canvas-positions")
def read_canvas_positions(graph_id: str, db: DB, context: CurrentWorkspace) -> dict:
    return _canvas_preferences(graph_id, db, context).read(f"graph-layout:{graph_id}", {})


@router.patch("/{graph_id}/canvas-positions")
def patch_canvas_positions(graph_id: str, payload: CanvasPositionPatch, db: DB, context: CurrentWorkspace) -> dict:
    preferences = _canvas_preferences(graph_id, db, context)
    if (payload.node_id is None) != (payload.position is None):
        raise AppError(422, "invalid_position", "Provide both node_id and position, or neither to reset the view")
    if payload.node_id is not None:
        node = db.get(GraphNode, payload.node_id)
        if node is None or node.workspace_id != context.workspace_id or node.graph_id != graph_id:
            raise AppError(404, "graph_node_not_found", "Graph node was not found")

    def apply(current):
        views = dict(current or {})
        if payload.node_id is None or payload.position is None:
            views.pop(payload.view, None)
        else:
            views[payload.view] = {**views.get(payload.view, {}), payload.node_id: payload.position.model_dump()}
        return views

    return preferences.write(f"graph-layout:{graph_id}", apply)


@router.get("/{graph_id}/revisions", response_model=list[GraphRevisionView])
def graph_revisions(graph_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> list[GraphRevisionView]:
    return [GraphRevisionView.model_validate(item) for item in service(db, context, settings).revisions(graph_id)]


@router.get("/{graph_id}/nodes/{node_id}/questions", response_model=list[NodeQuestionView])
def node_questions(graph_id: str, node_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> list[NodeQuestionView]:
    return [NodeQuestionView.model_validate(item) for item in service(db, context, settings).node_questions(graph_id, node_id)]


@router.patch("/{graph_id}/nodes/{node_id}", response_model=GraphNodeView)
def update_node(
    graph_id: str,
    node_id: str,
    payload: UpdateNodeRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> GraphNodeView:
    """编辑候选图谱节点。输入图谱 ID、节点 ID 和允许修改的字段，输出更新后的节点；已发布图谱不会被静默修改。"""
    return GraphNodeView.model_validate(service(db, context, settings).update_node(graph_id, node_id, payload))


@router.post("/{graph_id}/nodes/{node_id}/retry", response_model=GraphNodeView)
def retry_node(
    graph_id: str,
    node_id: str,
    payload: RetryNodeRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> GraphNodeView:
    return GraphNodeView.model_validate(
        service(db, context, settings).retry_node(graph_id, node_id, payload)
    )


@router.delete("/{graph_id}/nodes/{node_id}", response_model=ActionResponse)
def delete_node(
    graph_id: str,
    node_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    expected_revision: int = Query(ge=1),
) -> ActionResponse:
    deleted_id = service(db, context, settings).delete_node(
        graph_id,
        node_id,
        expected_revision,
    )
    return ActionResponse(
        status="deleted",
        message="Candidate graph node and its connected edges were deleted",
        resource_id=deleted_id,
    )


@router.post("/{graph_id}/multi-node-study", response_model=MultiNodeStudyResponse)
def multi_node_study(
    graph_id: str,
    payload: MultiNodeStudyRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MultiNodeStudyResponse:
    """创建多节点学习关联。输入图谱 ID 与节点 ID 列表，输出可供学习会话使用的节点关系说明。"""
    return service(db, context, settings).multi_node_study(graph_id, payload)


@router.get("/{graph_id}/nodes/{node_id}/resources", response_model=NodeResourcesResponse)
def list_node_resources(
    graph_id: str,
    node_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> NodeResourcesResponse:
    """列出知识节点关联的真实学习材料（文件片段与网页来源）及三维学习进度。"""
    svc = NodeResourceService(db, context.workspace_id, context.principal.user_id)
    return svc.list_for_node(node_id, graph_id=graph_id)


@router.post("/{graph_id}/nodes/{node_id}/resources", response_model=NodeResourceItemView)
def link_node_resource(
    graph_id: str,
    node_id: str,
    payload: NodeResourceLinkCreateRequest,
    db: DB,
    context: CurrentWorkspace,
) -> NodeResourceItemView:
    """为知识节点关联文件片段或网页学习资源。"""
    svc = NodeResourceService(db, context.workspace_id, context.principal.user_id)
    item = svc.link_resource(node_id, payload, graph_id=graph_id)
    db.commit()
    return item


@router.patch(
    "/{graph_id}/nodes/{node_id}/resources/{link_id}",
    response_model=NodeResourceItemView,
)
def update_node_resource(
    graph_id: str,
    node_id: str,
    link_id: str,
    payload: NodeResourceLinkUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
) -> NodeResourceItemView:
    """确认 AI 推荐候选资源或更新关联类型、片段说明与原因。"""
    svc = NodeResourceService(db, context.workspace_id, context.principal.user_id)
    item = svc.update_link(node_id, link_id, payload, graph_id=graph_id)
    db.commit()
    return item


@router.delete(
    "/{graph_id}/nodes/{node_id}/resources/{link_id}",
    response_model=ActionResponse,
)
def unlink_node_resource(
    graph_id: str,
    node_id: str,
    link_id: str,
    db: DB,
    context: CurrentWorkspace,
    resource_kind: ResourceKind = Query(default="file"),
) -> ActionResponse:
    """解除知识节点与学习材料的关联（不删除原始文件或网页记录）。"""
    svc = NodeResourceService(db, context.workspace_id, context.principal.user_id)
    svc.unlink_resource(node_id, link_id, resource_kind=resource_kind, graph_id=graph_id)
    db.commit()
    return ActionResponse(
        status="deleted",
        message="Node resource link removed",
        resource_id=link_id,
    )
