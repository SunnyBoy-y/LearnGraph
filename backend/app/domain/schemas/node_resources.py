from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator


ResourceKind = Literal["file", "source"]
NodeResourceRelationType = Literal["core", "supplement", "example", "exercise", "extension"]
NodeResourceSource = Literal["user", "ai"]
NodeResourceStatus = Literal["candidate", "confirmed", "stale"]


class NodeResourceItemView(BaseModel):
    link_id: str
    node_id: str
    resource_kind: ResourceKind
    resource_id: str
    title: str
    mime_type: str = ""
    url: str | None = None
    file_size_bytes: int | None = None
    locator: str = ""
    fragment_label: str = ""
    page_start: int | None = None
    page_end: int | None = None
    timestamp_start: str | None = None
    timestamp_end: str | None = None
    relation_type: NodeResourceRelationType = "core"
    relevance_score: float | None = None
    reason: str = ""
    source: NodeResourceSource = "user"
    status: NodeResourceStatus = "confirmed"
    reading_progress: float = 0.0
    visited_units: int = 0
    total_units: int = 0
    last_location: dict[str, Any] = Field(default_factory=dict)
    last_read_at: datetime | None = None
    created_at: datetime


class NodeProgressBreakdownView(BaseModel):
    reading_progress: int = Field(default=0, ge=0, le=100)
    has_linked_resources: bool = False
    mastery_progress: int = Field(default=0, ge=0, le=100)
    practice_progress: int = Field(default=0, ge=0, le=100)
    practice_completed: int = 0
    practice_total: int = 0
    next_step_hint: str = ""


class NodeResourcesResponse(BaseModel):
    node_id: str
    items: list[NodeResourceItemView] = Field(default_factory=list)
    progress: NodeProgressBreakdownView


class NodeResourceLinkCreateRequest(BaseModel):
    resource_kind: ResourceKind = "file"
    file_id: str | None = Field(default=None, min_length=1, max_length=36)
    source_id: str | None = Field(default=None, min_length=1, max_length=36)
    locator: str = Field(default="", max_length=255)
    fragment_label: str = Field(default="", max_length=240)
    page_start: int | None = Field(default=None, ge=1, le=50_000)
    page_end: int | None = Field(default=None, ge=1, le=50_000)
    timestamp_start: str | None = Field(default=None, max_length=32)
    timestamp_end: str | None = Field(default=None, max_length=32)
    relation_type: NodeResourceRelationType = "core"
    relevance_score: float | None = Field(default=None, ge=0.0, le=1.0)
    reason: str = Field(default="", max_length=500)
    source: NodeResourceSource = "user"
    status: NodeResourceStatus = "confirmed"

    @model_validator(mode="after")
    def validate_resource_target(self) -> "NodeResourceLinkCreateRequest":
        if self.resource_kind == "file" and not self.file_id:
            raise ValueError("file_id is required when resource_kind is 'file'")
        if self.resource_kind == "source" and not self.source_id:
            raise ValueError("source_id is required when resource_kind is 'source'")
        if (
            self.page_start is not None
            and self.page_end is not None
            and self.page_end < self.page_start
        ):
            raise ValueError("page_end must be greater than or equal to page_start")
        return self


class NodeResourceLinkUpdateRequest(BaseModel):
    resource_kind: ResourceKind = "file"
    relation_type: NodeResourceRelationType | None = None
    reason: str | None = Field(default=None, max_length=500)
    fragment_label: str | None = Field(default=None, max_length=240)
    status: NodeResourceStatus | None = None


class MaterialReadingStateUpdateRequest(BaseModel):
    last_location: dict[str, Any] = Field(default_factory=dict)
    visited_unit: str | None = Field(default=None, max_length=80)
    total_units: int | None = Field(default=None, ge=0, le=100_000)
    reading_progress: float | None = Field(default=None, ge=0.0, le=1.0)


class MaterialReadingStateView(BaseModel):
    resource_kind: ResourceKind
    resource_id: str
    last_location: dict[str, Any] = Field(default_factory=dict)
    visited_locations: list[str] = Field(default_factory=list)
    visited_units: int = 0
    total_units: int = 0
    reading_progress: float = 0.0
    last_read_at: datetime | None = None


class ResourceLinkedNodeView(BaseModel):
    link_id: str
    graph_id: str
    graph_title: str
    node_id: str
    node_label: str
    node_type: str = "concept"
    mastery_stars: float = 0.0
    relation_type: NodeResourceRelationType = "core"
    fragment_label: str = ""
    locator: str = ""
    page_start: int | None = None
    page_end: int | None = None
    status: NodeResourceStatus = "confirmed"
    matches_location: bool = False


class MaterialReadingSummaryView(BaseModel):
    state: MaterialReadingStateView
    linked_nodes: list[ResourceLinkedNodeView] = Field(default_factory=list)
    related_qa_count: int = 0
