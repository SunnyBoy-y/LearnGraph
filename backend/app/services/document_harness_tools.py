"""Tool definitions and runtime dispatch for LearnGraph Document Harness."""
from __future__ import annotations

from typing import Any

from app.core.errors import AppError
from app.services.document_harness import DocumentHarnessService
from app.services.tool_results import ToolResultStore

DOCUMENT_HARNESS_TOOL_NAMES = frozenset(
    {
        "file_inspect",
        "file_outline",
        "file_search",
        "file_read",
        "file_read_table",
        "file_read_image",
        "file_scan",
        "file_summary",
        "read_tool_result",
    }
)


def document_harness_tool_definitions() -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": "file_inspect",
                "description": (
                    "Inspect document metadata, page/chunk counts, estimated token size, "
                    "section/table/image counts, and parse status without loading document text."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "file_id": {"type": "string", "minLength": 1},
                        "max_tokens": {"type": "integer", "minimum": 100, "maximum": 1000},
                    },
                    "required": ["file_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "file_outline",
                "description": (
                    "Read a document's hierarchical table of contents / section index with "
                    "chunk ranges, locators, and token estimates. Supports cursor pagination."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "file_id": {"type": "string", "minLength": 1},
                        "cursor": {"type": "string"},
                        "max_tokens": {"type": "integer", "minimum": 200, "maximum": 4000},
                    },
                    "required": ["file_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "file_search",
                "description": (
                    "Mode A (Retrieval): search across one or more indexed documents with "
                    "FTS5 keyword/hybrid retrieval, optional section filter, citations, and pagination."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "minLength": 1},
                        "file_id": {"type": "string"},
                        "file_ids": {"type": "array", "minItems": 1, "items": {"type": "string"},
                                     "description": "Explicit document IDs from list_session_files. Supply file_ids or file_id; scope is never guessed."},
                        "section": {"type": "string"},
                        "cursor": {"type": "string"},
                        "max_tokens": {"type": "integer", "minimum": 200, "maximum": 8000},
                    },
                    "required": ["query"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "file_read",
                "description": (
                    "Mode B (Sequential Read): read document content by page range, section, "
                    "chunk range, paragraph range, or cursor within a strict token budget. "
                    "Returns has_more and next_cursor instead of silently truncating."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "file_id": {"type": "string", "minLength": 1},
                        "page_start": {"type": "integer", "minimum": 1},
                        "page_end": {"type": "integer", "minimum": 1},
                        "section": {"type": "string"},
                        "chunk_start": {"type": "integer", "minimum": 1},
                        "chunk_end": {"type": "integer", "minimum": 1},
                        "paragraph_start": {"type": "integer", "minimum": 1},
                        "paragraph_end": {"type": "integer", "minimum": 1},
                        "cursor": {"type": "string"},
                        "max_tokens": {"type": "integer", "minimum": 200, "maximum": 12000},
                    },
                    "required": ["file_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "file_read_table",
                "description": (
                    "Read structured tables from spreadsheets, DOCX, Markdown, or PDF documents "
                    "on demand with table_index, sheet, or page filters and cursor pagination."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "file_id": {"type": "string", "minLength": 1},
                        "table_index": {"type": "integer", "minimum": 1},
                        "sheet": {"type": "string"},
                        "page": {"type": "integer", "minimum": 1},
                        "cursor": {"type": "string"},
                        "max_tokens": {"type": "integer", "minimum": 200, "maximum": 8000},
                    },
                    "required": ["file_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "file_read_image",
                "description": (
                    "After file_outline or file_search, inspect selected PDF pages as images in request order. "
                    "Use page=4 or pages=[2,5,9] (1-based, up to four). Text-only models get bounded page text instead."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "file_id": {"type": "string", "minLength": 1},
                        "page": {"type": "integer", "minimum": 1},
                        "pages": {"type": "array", "items": {"type": "integer", "minimum": 1}, "minItems": 1, "maxItems": 4, "uniqueItems": True},
                        "image_index": {"type": "integer", "minimum": 1},
                        "max_tokens": {"type": "integer", "minimum": 200, "maximum": 4000},
                    },
                    "required": ["file_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "file_scan",
                "description": (
                    "Mode C (Map-Reduce Full Scan): orchestrate full-document batch traversal "
                    "with section-aligned batches, durable checkpoints, coverage tracking, and "
                    "hierarchical aggregation. Actions: start, status, next_batch, record_batch, "
                    "aggregate, pause, resume, cancel."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": [
                                "start",
                                "status",
                                "next_batch",
                                "record_batch",
                                "aggregate",
                                "pause",
                                "resume",
                                "cancel",
                            ],
                        },
                        "file_id": {"type": "string"},
                        "scan_id": {"type": "string"},
                        "task": {"type": "string"},
                        "batch_index": {"type": "integer", "minimum": 0},
                        "summary": {"type": "string"},
                        "findings": {},
                        "error": {"type": "string"},
                        "batch_tokens": {"type": "integer", "minimum": 1000, "maximum": 12000},
                        "max_workers": {"type": "integer", "minimum": 1, "maximum": 8},
                    },
                    "required": ["action"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "file_summary",
                "description": (
                    "Retrieve hierarchical summaries for a document or section from completed "
                    "scan artifacts or structured outline extracts."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "file_id": {"type": "string", "minLength": 1},
                        "section": {"type": "string"},
                        "scan_id": {"type": "string"},
                        "cursor": {"type": "string"},
                        "max_tokens": {"type": "integer", "minimum": 200, "maximum": 4000},
                    },
                    "required": ["file_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "read_tool_result",
                "description": (
                    "Recover exact text or a specific field from an offloaded tool result "
                    "using its result_ref, with cursor pagination and literal pattern filtering."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "result_ref": {"type": "string", "minLength": 1},
                        "field": {"type": "string"},
                        "cursor": {"type": "string"},
                        "max_chars": {"type": "integer", "minimum": 200, "maximum": 16000},
                        "pattern": {"type": "string"},
                    },
                    "required": ["result_ref"],
                    "additionalProperties": False,
                },
            },
        },
    ]


def execute_document_harness_tool(
    runtime: Any,
    name: str,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
    model_supports_image_input: bool = False,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    if name == "read_tool_result":
        store = ToolResultStore(
            runtime.settings.storage_root,
            runtime.workspace_id,
            runtime.actor_id,
            chat_session_id,
        )
        result = store.read(
            str(arguments.get("result_ref") or ""),
            field=arguments.get("field"),
            cursor=arguments.get("cursor"),
            max_chars=min(16_000, max(200, int(arguments.get("max_chars") or 8_000))),
            pattern=arguments.get("pattern"),
        )
        return runtime._success(result, {"tool": "read_tool_result", "result_ref": result.get("result_ref")}, [])

    harness = DocumentHarnessService(
        runtime.extensions.db,
        runtime.workspace_id,
        runtime.actor_id,
        runtime.settings,
        chat_session_id=chat_session_id,
        budget_snapshot=getattr(runtime, "_context_budget_snapshot", None),
    )

    if name == "file_inspect":
        data = harness.file_inspect(
            str(arguments.get("file_id") or "").strip(),
            max_tokens=arguments.get("max_tokens"),
        )
        return runtime._success(data, {"tool": name, "file_id": data["file_id"]}, [])

    if name == "file_outline":
        data = harness.file_outline(
            str(arguments.get("file_id") or "").strip(),
            cursor=arguments.get("cursor"),
            max_tokens=arguments.get("max_tokens"),
        )
        return runtime._success(data, {"tool": name, "file_id": data["file_id"]}, [])

    if name == "file_search":
        data = harness.file_search(
            query=str(arguments.get("query") or "").strip(),
            file_id=arguments.get("file_id"),
            file_ids=arguments.get("file_ids"),
            section=arguments.get("section"),
            cursor=arguments.get("cursor"),
            max_tokens=arguments.get("max_tokens"),
        )
        sources = [
            {
                "title": f"{hit['filename']} · {hit['locator']}",
                "url": hit["citation"],
                "file_id": hit["file_id"],
                "filename": hit["filename"],
                "chunk_id": hit["chunk_id"],
                "locator": hit["locator"],
            }
            for hit in data.get("hits", [])
        ]
        return runtime._success(data, {"tool": name, "hit_count": len(data.get("hits", []))}, sources)

    if name == "file_read":
        data = harness.file_read(
            str(arguments.get("file_id") or "").strip(),
            page_start=arguments.get("page_start"),
            page_end=arguments.get("page_end"),
            section=arguments.get("section"),
            chunk_start=arguments.get("chunk_start"),
            chunk_end=arguments.get("chunk_end"),
            paragraph_start=arguments.get("paragraph_start"),
            paragraph_end=arguments.get("paragraph_end"),
            cursor=arguments.get("cursor"),
            max_tokens=arguments.get("max_tokens"),
        )
        sources = [
            {
                "title": f"{data['filename']} · {chunk['locator']}",
                "url": chunk["citation"],
                "file_id": data["file_id"],
                "filename": data["filename"],
                "chunk_id": chunk["chunk_id"],
                "locator": chunk["locator"],
            }
            for chunk in data.get("chunks", [])
        ]
        return runtime._success(data, {"tool": name, "file_id": data["file_id"]}, sources)

    if name == "file_read_table":
        data = harness.file_read_table(
            str(arguments.get("file_id") or "").strip(),
            table_index=arguments.get("table_index"),
            sheet=arguments.get("sheet"),
            page=arguments.get("page"),
            cursor=arguments.get("cursor"),
            max_tokens=arguments.get("max_tokens"),
        )
        sources = [
            {
                "title": f"{data['filename']} · {tbl['locator']}",
                "url": tbl["citation"],
                "file_id": data["file_id"],
                "filename": data["filename"],
                "chunk_id": tbl["chunk_id"],
                "locator": tbl["locator"],
            }
            for tbl in data.get("tables", [])
        ]
        return runtime._success(data, {"tool": name, "file_id": data["file_id"]}, sources)

    if name == "file_read_image":
        from app.core.errors import AppError

        file_id = str(arguments.get("file_id") or "").strip()
        access = runtime.session_retrieval
        if access is None or not access.authorization.can_access_resource(access.workspace, "file", file_id, "read"):
            raise AppError(404, "file_not_found", "File not found")
        images: list[dict] = []
        data = harness.file_read_image(
            file_id,
            page=arguments.get("page"),
            pages=arguments.get("pages"),
            read_bytes=runtime._read_stored_file_bytes,
            image_parts=images,
            image_index=arguments.get("image_index"),
            max_tokens=arguments.get("max_tokens"),
            model_supports_image_input=model_supports_image_input,
        )
        meta = {"tool": name, "file_id": file_id}
        if images:
            meta["model_image_parts"] = images
        return runtime._success(data, meta, [])

    if name == "file_scan":
        data = harness.file_scan(
            action=str(arguments.get("action") or "").strip(),
            file_id=arguments.get("file_id"),
            scan_id=arguments.get("scan_id"),
            task=arguments.get("task"),
            batch_index=arguments.get("batch_index"),
            summary=arguments.get("summary"),
            findings=arguments.get("findings"),
            error=arguments.get("error"),
            batch_tokens=arguments.get("batch_tokens"),
            max_workers=int(arguments.get("max_workers") or 4),
        )
        meta = {
            "tool": name,
            "scan_id": data.get("scan_id"),
            "file_id": data.get("file_id"),
            "document_scan": data,
        }
        return runtime._success(data, meta, [])

    if name == "file_summary":
        data = harness.file_summary(
            str(arguments.get("file_id") or "").strip(),
            section=arguments.get("section"),
            scan_id=arguments.get("scan_id"),
            cursor=arguments.get("cursor"),
            max_tokens=arguments.get("max_tokens"),
        )
        return runtime._success(data, {"tool": name, "file_id": data["file_id"]}, [])

    raise AppError(404, "unknown_tool", f"Unknown document harness tool: {name}")
