from __future__ import annotations

from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.domain.models import FileRecord, FileTextChunk, SourceRecord
from app.domain.schemas.node_resources import (
    NodeResourceLinkCreateRequest,
    ResourceKind,
)
from app.services.node_resources import MaterialReadingService, NodeResourceService


RESOURCE_TOOL_NAMES = frozenset(
    {
        "resource_search",
        "resource_inspect",
        "resource_read",
        "resource_link_node",
        "resource_get_links",
        "resource_open",
    }
)


def tool_definitions() -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": "resource_search",
                "description": "在当前工作区的学习材料（已上传文件、解析文本片段、已抓取网页来源）中检索与关键词或主题匹配的资料与片段，不虚构不存在的文件或页码。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "搜索关键词或主题短语"},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 20, "default": 8},
                    },
                    "required": ["query"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "resource_inspect",
                "description": "查看指定学习材料（file 或 source）的元数据、目录/分段摘要、持久化阅读进度以及已关联的知识节点。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "resource_kind": {"type": "string", "enum": ["file", "source"], "default": "file"},
                        "resource_id": {"type": "string", "description": "文件 ID 或网页来源 ID"},
                    },
                    "required": ["resource_id"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "resource_read",
                "description": "精确读取指定学习材料中某一页、某一 locator 或片段范围的真实原文，用于回答问题与引用定位。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "resource_kind": {"type": "string", "enum": ["file", "source"], "default": "file"},
                        "resource_id": {"type": "string"},
                        "page": {"type": "integer", "minimum": 1},
                        "page_end": {"type": "integer", "minimum": 1},
                        "locator": {"type": "string"},
                        "max_chars": {"type": "integer", "minimum": 200, "maximum": 12000, "default": 4000},
                    },
                    "required": ["resource_id"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "resource_link_node",
                "description": "将真实存在的工作区文件片段或网页来源关联到指定知识节点（支持设为 candidate 候选待确认或 confirmed）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "node_id": {"type": "string"},
                        "resource_kind": {"type": "string", "enum": ["file", "source"], "default": "file"},
                        "resource_id": {"type": "string"},
                        "relation_type": {
                            "type": "string",
                            "enum": ["core", "supplement", "example", "exercise", "extension"],
                            "default": "core",
                        },
                        "fragment_label": {"type": "string"},
                        "locator": {"type": "string"},
                        "page_start": {"type": "integer", "minimum": 1},
                        "page_end": {"type": "integer", "minimum": 1},
                        "reason": {"type": "string"},
                        "relevance_score": {"type": "number", "minimum": 0, "maximum": 1},
                        "status": {"type": "string", "enum": ["candidate", "confirmed"], "default": "candidate"},
                    },
                    "required": ["node_id", "resource_id"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "resource_get_links",
                "description": "查询知识节点关联了哪些学习材料，或反查某份材料关联了哪些知识节点。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "node_id": {"type": "string"},
                        "resource_kind": {"type": "string", "enum": ["file", "source"], "default": "file"},
                        "resource_id": {"type": "string"},
                        "page": {"type": "integer", "minimum": 1},
                    },
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "resource_open",
                "description": "通知前端在右侧工作区打开指定材料并定位到具体页码或原文片段（不覆盖用户未保存内容）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "file_id": {"type": "string"},
                        "page": {"type": "integer", "minimum": 1},
                        "locator": {"type": "string"},
                        "highlight_text": {"type": "string"},
                    },
                    "required": ["file_id"],
                },
            },
        },
    ]


def execute_resource_tool(
    *,
    db: Session,
    workspace_id: str,
    user_id: str | None,
    name: str,
    arguments: dict[str, Any],
) -> dict[str, Any]:
    node_svc = NodeResourceService(db, workspace_id, user_id)
    reading_svc = MaterialReadingService(db, workspace_id, user_id)

    if name == "resource_search":
        query = str(arguments.get("query") or "").strip()
        limit = max(1, min(20, int(arguments.get("limit") or 8)))
        if not query:
            return {"ok": False, "error": "query is required"}
        pattern = f"%{query}%"
        files = db.scalars(
            select(FileRecord)
            .where(
                FileRecord.workspace_id == workspace_id,
                FileRecord.original_name.ilike(pattern),
            )
            .order_by(FileRecord.created_at.desc())
            .limit(limit)
        ).all()
        chunks = db.scalars(
            select(FileTextChunk)
            .where(
                FileTextChunk.workspace_id == workspace_id,
                FileTextChunk.content.ilike(pattern),
            )
            .order_by(FileTextChunk.ordinal.asc())
            .limit(limit)
        ).all()
        chunk_file_ids = list({c.file_id for c in chunks})
        chunk_files = {
            f.id: f
            for f in db.scalars(
                select(FileRecord).where(
                    FileRecord.workspace_id == workspace_id,
                    FileRecord.id.in_(chunk_file_ids),
                )
            ).all()
        } if chunk_file_ids else {}
        sources = db.scalars(
            select(SourceRecord)
            .where(
                SourceRecord.workspace_id == workspace_id,
                or_(
                    SourceRecord.title.ilike(pattern),
                    SourceRecord.content.ilike(pattern),
                ),
            )
            .order_by(SourceRecord.created_at.desc())
            .limit(limit)
        ).all()
        return {
            "ok": True,
            "files": [
                {
                    "resource_kind": "file",
                    "resource_id": f.id,
                    "title": f.original_name,
                    "mime_type": f.mime_type,
                    "size_bytes": f.size_bytes,
                }
                for f in files
            ],
            "fragments": [
                {
                    "resource_kind": "file",
                    "resource_id": c.file_id,
                    "title": chunk_files[c.file_id].original_name if c.file_id in chunk_files else c.file_id,
                    "locator": c.locator,
                    "page": (c.locator_json or {}).get("page"),
                    "section_path": c.section_path or [],
                    "snippet": c.content[:320],
                }
                for c in chunks
            ],
            "sources": [
                {
                    "resource_kind": "source",
                    "resource_id": s.id,
                    "title": s.title or s.final_url,
                    "url": s.final_url or s.source_url,
                    "snippet": (s.content or "")[:240],
                }
                for s in sources
            ],
        }

    if name == "resource_inspect":
        resource_kind: ResourceKind = "source" if arguments.get("resource_kind") == "source" else "file"
        resource_id = str(arguments.get("resource_id") or "").strip()
        if not resource_id:
            return {"ok": False, "error": "resource_id is required"}
        summary = reading_svc.get_summary(resource_kind, resource_id)
        if resource_kind == "file":
            file_rec = db.scalar(
                select(FileRecord).where(
                    FileRecord.workspace_id == workspace_id,
                    FileRecord.id == resource_id,
                )
            )
            if file_rec is None:
                return {"ok": False, "error": "file_not_found"}
            chunks = db.scalars(
                select(FileTextChunk)
                .where(
                    FileTextChunk.workspace_id == workspace_id,
                    FileTextChunk.file_id == resource_id,
                )
                .order_by(FileTextChunk.ordinal.asc())
                .limit(30)
            ).all()
            return {
                "ok": True,
                "resource_kind": "file",
                "resource_id": file_rec.id,
                "title": file_rec.original_name,
                "mime_type": file_rec.mime_type,
                "size_bytes": file_rec.size_bytes,
                "outline": [
                    {
                        "locator": c.locator,
                        "page": (c.locator_json or {}).get("page"),
                        "section_path": c.section_path or [],
                    }
                    for c in chunks
                ],
                "reading_state": summary.state.model_dump(mode="json"),
                "linked_nodes": [n.model_dump(mode="json") for n in summary.linked_nodes],
            }
        src = db.scalar(
            select(SourceRecord).where(
                SourceRecord.workspace_id == workspace_id,
                SourceRecord.id == resource_id,
            )
        )
        if src is None:
            return {"ok": False, "error": "source_not_found"}
        return {
            "ok": True,
            "resource_kind": "source",
            "resource_id": src.id,
            "title": src.title or src.final_url,
            "url": src.final_url or src.source_url,
            "content_length": len(src.content or ""),
            "reading_state": summary.state.model_dump(mode="json"),
            "linked_nodes": [n.model_dump(mode="json") for n in summary.linked_nodes],
        }

    if name == "resource_read":
        resource_kind = "source" if arguments.get("resource_kind") == "source" else "file"
        resource_id = str(arguments.get("resource_id") or "").strip()
        max_chars = max(200, min(12000, int(arguments.get("max_chars") or 4000)))
        if resource_kind == "source":
            src = db.scalar(
                select(SourceRecord).where(
                    SourceRecord.workspace_id == workspace_id,
                    SourceRecord.id == resource_id,
                )
            )
            if src is None:
                return {"ok": False, "error": "source_not_found"}
            return {
                "ok": True,
                "resource_kind": "source",
                "resource_id": src.id,
                "title": src.title or src.final_url,
                "url": src.final_url or src.source_url,
                "content": (src.content or "")[:max_chars],
            }
        file_rec = db.scalar(
            select(FileRecord).where(
                FileRecord.workspace_id == workspace_id,
                FileRecord.id == resource_id,
            )
        )
        if file_rec is None:
            return {"ok": False, "error": "file_not_found"}
        page = arguments.get("page")
        page_end = arguments.get("page_end") or page
        locator = str(arguments.get("locator") or "").strip()
        stmt = (
            select(FileTextChunk)
            .where(
                FileTextChunk.workspace_id == workspace_id,
                FileTextChunk.file_id == resource_id,
            )
            .order_by(FileTextChunk.ordinal.asc())
        )
        chunks = db.scalars(stmt).all()
        selected: list[FileTextChunk] = []
        for c in chunks:
            if locator and c.locator == locator:
                selected.append(c)
                continue
            if isinstance(page, int):
                c_page = (c.locator_json or {}).get("page")
                if isinstance(c_page, int) and page <= c_page <= int(page_end):
                    selected.append(c)
        if not selected and not locator and page is None:
            selected = list(chunks[:6])
        assembled: list[dict[str, Any]] = []
        used = 0
        for c in selected:
            if used >= max_chars:
                break
            piece = c.content[: max_chars - used]
            used += len(piece)
            assembled.append(
                {
                    "locator": c.locator,
                    "page": (c.locator_json or {}).get("page"),
                    "section_path": c.section_path or [],
                    "content": piece,
                }
            )
        return {
            "ok": True,
            "resource_kind": "file",
            "resource_id": file_rec.id,
            "title": file_rec.original_name,
            "chunks": assembled,
        }

    if name == "resource_link_node":
        node_id = str(arguments.get("node_id") or "").strip()
        resource_kind = "source" if arguments.get("resource_kind") == "source" else "file"
        resource_id = str(arguments.get("resource_id") or "").strip()
        payload = NodeResourceLinkCreateRequest(
            resource_kind=resource_kind,
            file_id=resource_id if resource_kind == "file" else None,
            source_id=resource_id if resource_kind == "source" else None,
            relation_type=arguments.get("relation_type") or "core",
            fragment_label=str(arguments.get("fragment_label") or ""),
            locator=str(arguments.get("locator") or ""),
            page_start=arguments.get("page_start"),
            page_end=arguments.get("page_end"),
            reason=str(arguments.get("reason") or ""),
            relevance_score=arguments.get("relevance_score"),
            source="ai",
            status=arguments.get("status") or "candidate",
        )
        item = node_svc.link_resource(node_id, payload)
        db.commit()
        return {"ok": True, "link": item.model_dump(mode="json")}

    if name == "resource_get_links":
        node_id = str(arguments.get("node_id") or "").strip()
        if node_id:
            result = node_svc.list_for_node(node_id)
            return {"ok": True, **result.model_dump(mode="json")}
        resource_id = str(arguments.get("resource_id") or "").strip()
        resource_kind = "source" if arguments.get("resource_kind") == "source" else "file"
        if resource_id:
            nodes = node_svc.list_nodes_for_resource(
                resource_kind, resource_id, page=arguments.get("page")
            )
            return {"ok": True, "linked_nodes": [n.model_dump(mode="json") for n in nodes]}
        return {"ok": False, "error": "Provide either node_id or resource_id"}

    if name == "resource_open":
        file_id = str(arguments.get("file_id") or "").strip()
        file_rec = db.scalar(
            select(FileRecord).where(
                FileRecord.workspace_id == workspace_id,
                FileRecord.id == file_id,
            )
        )
        if file_rec is None:
            return {"ok": False, "error": "file_not_found"}
        return {
            "ok": True,
            "action": "open_resource",
            "file_id": file_rec.id,
            "filename": file_rec.original_name,
            "mime_type": file_rec.mime_type,
            "page": arguments.get("page"),
            "locator": arguments.get("locator"),
            "highlight_text": arguments.get("highlight_text"),
        }

    return {"ok": False, "error": f"Unknown resource tool: {name}"}
