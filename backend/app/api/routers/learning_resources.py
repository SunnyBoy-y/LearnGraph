from __future__ import annotations

from fastapi import APIRouter, Query

from app.api.deps import CurrentWorkspace, DB
from app.domain.schemas.node_resources import (
    MaterialReadingStateUpdateRequest,
    MaterialReadingStateView,
    MaterialReadingSummaryView,
    ResourceKind,
    ResourceLinkedNodeView,
)
from app.services.node_resources import MaterialReadingService, NodeResourceService


router = APIRouter(prefix="/resources", tags=["learning-resources"])


@router.get(
    "/{resource_kind}/{resource_id}/reading-state",
    response_model=MaterialReadingSummaryView,
)
def get_material_reading_summary(
    resource_kind: ResourceKind,
    resource_id: str,
    db: DB,
    context: CurrentWorkspace,
    page: int | None = Query(default=None, ge=1),
    locator: str | None = Query(default=None, max_length=255),
) -> MaterialReadingSummaryView:
    """读取材料持久化阅读进度、关联知识点与相关问答数。"""
    svc = MaterialReadingService(db, context.workspace_id, context.principal.user_id)
    return svc.get_summary(resource_kind, resource_id, page=page, locator=locator)


@router.put(
    "/{resource_kind}/{resource_id}/reading-state",
    response_model=MaterialReadingStateView,
)
def update_material_reading_state(
    resource_kind: ResourceKind,
    resource_id: str,
    payload: MaterialReadingStateUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
) -> MaterialReadingStateView:
    """更新材料的阅读位置与已读覆盖率（与知识掌握度独立）。"""
    svc = MaterialReadingService(db, context.workspace_id, context.principal.user_id)
    state = svc.upsert_state(resource_kind, resource_id, payload)
    db.commit()
    return state


@router.get(
    "/{resource_kind}/{resource_id}/nodes",
    response_model=list[ResourceLinkedNodeView],
)
def list_resource_linked_nodes(
    resource_kind: ResourceKind,
    resource_id: str,
    db: DB,
    context: CurrentWorkspace,
    page: int | None = Query(default=None, ge=1),
    locator: str | None = Query(default=None, max_length=255),
) -> list[ResourceLinkedNodeView]:
    """按材料（及可选页码/定位）反查关联的图谱知识节点。"""
    svc = NodeResourceService(db, context.workspace_id, context.principal.user_id)
    return svc.list_nodes_for_resource(resource_kind, resource_id, page=page, locator=locator)
