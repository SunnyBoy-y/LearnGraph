"""Portable graph structure; learner evidence and workspace bindings are excluded."""
from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints, model_validator

TrimmedText = Annotated[str, StringConstraints(strip_whitespace=True)]


class PortableNode(BaseModel):
    # Legacy GraphView exports contain runtime fields; accept but never import them.
    id: TrimmedText = Field(min_length=1, max_length=200)
    label: TrimmedText = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=100_000)
    node_type: TrimmedText = Field(default="concept", min_length=1, max_length=40)
    target_weight: int = Field(default=50, ge=0, le=100, strict=True)
    teaching_strategy: str = Field(default="", max_length=100_000)
    external_concept_id: str | None = Field(default=None, max_length=255)


class PortableEdge(BaseModel):
    source_node_id: TrimmedText = Field(min_length=1, max_length=200)
    target_node_id: TrimmedText = Field(min_length=1, max_length=200)
    relation: TrimmedText = Field(default="prerequisite", min_length=1, max_length=80)


class PortableGraph(BaseModel):
    title: TrimmedText = Field(min_length=1, max_length=240)
    nodes: list[PortableNode] = Field(min_length=1, max_length=5_000)
    edges: list[PortableEdge] = Field(default_factory=list, max_length=20_000)

    @model_validator(mode="after")
    def validate_references(self):
        ids = {node.id for node in self.nodes}
        if len(ids) != len(self.nodes):
            raise ValueError("节点 ID 重复，请修正后重新导入")
        for edge in self.edges:
            if edge.source_node_id not in ids or edge.target_node_id not in ids:
                raise ValueError("关系引用了不存在的节点")
            if edge.source_node_id == edge.target_node_id:
                raise ValueError("关系不能指向节点自身")
        return self


class GraphArchive(BaseModel):
    format: Literal["learngraph"] = "learngraph"
    version: Literal[1] = 1
    graphs: list[PortableGraph] = Field(min_length=1, max_length=50)

    @model_validator(mode="after")
    def limit_batch(self):
        if sum(len(graph.nodes) for graph in self.graphs) > 10_000:
            raise ValueError("一次最多导入 10000 个节点")
        if sum(len(graph.edges) for graph in self.graphs) > 40_000:
            raise ValueError("一次最多导入 40000 条关系")
        return self
