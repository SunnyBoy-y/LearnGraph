"""Feishu OpenAPI ecosystem tools (Docs, Drive, Wiki, Bitable, Sheets, Calendar, Task, and P1/P2 domains)."""
from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote, urlparse
from uuid import uuid4

import httpx

from app.core.errors import AppError
from app.services.feishu_oauth import _resolve_feishu_app, get_valid_user_access_token
from app.services.im_feishu import _tenant_token, open_api_base

_BLOCK_TYPE_MAP = {
    1: "page",
    2: "text",
    3: "heading1",
    4: "heading2",
    5: "heading3",
    6: "heading4",
    7: "heading5",
    8: "heading6",
    9: "heading7",
    10: "heading8",
    11: "heading9",
    12: "bullet",
    13: "ordered",
    14: "code",
    15: "quote",
    17: "todo",
    19: "callout",
    22: "divider",
    27: "image",
    31: "table",
}


def _resolve_token(
    db,
    settings,
    *,
    workspace_id: str,
    user_id: str,
    identity: str = "auto",
) -> tuple[str, str, str]:
    """Return (bearer_token, domain, used_identity)."""
    mode = (identity or "auto").strip().lower()
    if mode not in {"auto", "user", "tenant"}:
        raise AppError(422, "feishu_identity_invalid", "identity 必须是 auto、user 或 tenant")
    if mode == "user":
        tok, dom = get_valid_user_access_token(db, settings, workspace_id=workspace_id, user_id=user_id)
        return tok, dom, "user"
    if mode == "auto":
        try:
            tok, dom = get_valid_user_access_token(db, settings, workspace_id=workspace_id, user_id=user_id)
            return tok, dom, "user"
        except AppError as exc:
            if exc.code not in {"feishu_user_oauth_required", "feishu_user_oauth_expired"}:
                raise
    app_id, app_secret, dom = _resolve_feishu_app(db, settings, workspace_id=workspace_id, user_id=user_id)
    api_base = open_api_base(dom)
    with httpx.Client(timeout=10, follow_redirects=False) as client:
        t_tok = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
    return t_tok, dom, "tenant"


def _feishu_request(
    db,
    settings,
    *,
    workspace_id: str,
    user_id: str,
    method: str,
    path: str,
    identity: str = "auto",
    params: dict[str, Any] | None = None,
    json_body: dict[str, Any] | None = None,
) -> dict[str, Any]:
    token, domain, used_identity = _resolve_token(
        db, settings, workspace_id=workspace_id, user_id=user_id, identity=identity
    )
    api_base = open_api_base(domain)
    clean_path = path if path.startswith("/") else f"/{path}"
    if clean_path.startswith("/open-apis/"):
        clean_path = clean_path[len("/open-apis"):]
    url = f"{api_base}{clean_path}"
    try:
        with httpx.Client(timeout=20, follow_redirects=False) as client:
            resp = client.request(
                method.upper(),
                url,
                headers={"Authorization": f"Bearer {token}"},
                params={k: v for k, v in (params or {}).items() if v is not None},
                json=json_body,
            )
    except httpx.TransportError as exc:
        raise AppError(503, "feishu_unavailable", f"飞书接口请求失败：{exc}") from exc
    try:
        payload = resp.json() if resp.content else ({} if resp.status_code == 204 else None)
    except ValueError as exc:
        raise AppError(502, "feishu_invalid_response", "飞书返回了非 JSON 响应") from exc
    if not isinstance(payload, dict):
        raise AppError(502, "feishu_invalid_response", "飞书返回了无效的 JSON 响应")
    code = payload.get("code")
    if resp.status_code >= 400 or (code is not None and code != 0):
        msg = str((payload or {}).get("msg") or f"HTTP {resp.status_code}")
        if code in {99991672, 99991679}:
            if code == 99991679 and "user access token not supported" in msg.lower():
                raise AppError(403, "feishu_identity_not_supported", "此飞书接口不支持用户身份。", {"feishu_code": code, "identity": used_identity})
            error = payload.get("error")
            violations = error.get("permission_violations") if isinstance(error, dict) else None
            scopes = [v["subject"] for v in (violations or []) if isinstance(v, dict) and isinstance(v.get("subject"), str)]
            if not scopes:
                match = re.search(r"\[([a-zA-Z0-9_:., ,]+)\]", msg)
                scopes = [item.strip() for item in match[1].split(",") if ":" in item] if match else []
            if code == 99991679:
                guidance = "当前飞书账号没有授予所需的用户权限。请在飞书应用开通相应用户权限后，回到 LearnGraph 的飞书设置选择所需权限并重新授权。切换机器人身份不能读取个人内容。"
                error_code = "feishu_user_scope_required"
            else:
                guidance = "飞书应用未开通此接口所需权限。请在飞书开发者后台为对应身份开通权限并发布应用。"
                error_code = "feishu_app_scope_required"
            required = f" 所需权限（任选其一）：{', '.join(scopes)}。" if scopes else ""
            raise AppError(403, error_code, guidance + required, {"feishu_code": code, "identity": used_identity, "required_scopes": scopes})
        if code in {99991663, 99991664, 99991668, 99991671}:
            raise AppError(
                403,
                "feishu_permission_denied",
                f"飞书权限不足或 Token 无效（{code}: {msg}），请检查应用权限或完成飞书个人 OAuth 授权。",
            )
        raise AppError(422, "feishu_api_error", f"飞书接口错误 ({code}): {msg}")
    if payload.get("data") is not None and not isinstance(payload["data"], dict):
        raise AppError(502, "feishu_invalid_response", "飞书返回了无效的数据对象")
    return {"data": payload.get("data"), "identity": used_identity, "domain": domain}


def _resource_token(value: Any, *, name: str) -> str:
    token = str(value or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]+", token):
        raise AppError(422, "feishu_invalid_resource_id", f"需要提供有效的 {name}")
    return token


def _document_token(value: Any, request) -> str:
    raw = str(value or "").strip()
    if not raw:
        raise AppError(422, "feishu_document_id_required", "需要提供 document_id（docx token 或飞书文档链接）")
    if "://" not in raw:
        return _resource_token(raw, name="document_id")
    parsed = urlparse(raw)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or parsed.username is not None or not any(
        host == suffix or host.endswith(f".{suffix}") for suffix in ("feishu.cn", "larksuite.com")
    ):
        raise AppError(422, "feishu_document_url_invalid", "请提供 HTTPS 飞书/Lark 云文档或知识库链接")
    parts = parsed.path.strip("/").split("/")
    if len(parts) != 2 or parts[0] not in {"docx", "wiki"}:
        raise AppError(422, "feishu_document_type_unsupported", "此工具支持新版 docx 云文档及其知识库链接；旧版 doc/sheets 请使用对应接口")
    token = _resource_token(parts[1], name="document_id")
    if parts[0] == "wiki":
        result = request(method="GET", path="/wiki/v2/spaces/get_node", params={"token": token})
        node = (result["data"] or {}).get("node") or {}
        if node.get("obj_type") != "docx":
            raise AppError(422, "feishu_document_type_unsupported", "此知识库节点不是 docx 云文档，请使用对应的表格或文件工具")
        token = _resource_token(node.get("obj_token"), name="obj_token")
    return token


def _page_params(arguments: dict, *, default: int, maximum: int) -> dict:
    size = arguments.get("page_size", default)
    if isinstance(size, bool) or not isinstance(size, int) or not 1 <= size <= maximum:
        raise AppError(422, "feishu_page_size_invalid", f"page_size 必须是 1 到 {maximum} 之间的整数")
    params = {"page_size": size}
    if arguments.get("page_token"):
        params["page_token"] = str(arguments["page_token"])
    return params


def _read_document_blocks(request, doc_id: str) -> dict:
    items: list[dict] = []
    params: dict[str, Any] = {"page_size": 500}
    seen_tokens: set[str] = set()
    for _ in range(100):
        result = request(method="GET", path=f"/docx/v1/documents/{doc_id}/blocks", params=params)
        data = result["data"] or {}
        items.extend(data.get("items") or [])
        if not data.get("has_more"):
            return {**result, "data": {**data, "items": items}}
        token = data.get("page_token")
        if not isinstance(token, str) or not token or token in seen_tokens:
            raise AppError(502, "feishu_invalid_pagination", "飞书分页游标缺失或重复，文档未读取完整")
        seen_tokens.add(token)
        params = {"page_size": 500, "page_token": token}
    raise AppError(422, "feishu_document_too_large", "文档超过自动读取上限，请用 list_blocks 和 page_token 分页读取")


def _append_document_blocks(request, doc_id: str, block_id: str, children: list[dict]) -> dict:
    created: list[dict] = []
    written = 0
    for offset in range(0, len(children), 50):
        batch = children[offset:offset + 50]
        try:
            result = request(
                method="POST", path=f"/docx/v1/documents/{doc_id}/blocks/{block_id}/children",
                params={"client_token": str(uuid4())}, json_body={"children": batch},
            )
        except AppError as exc:
            # Mutations are not transactional, and a timeout may have committed the current batch.
            raise AppError(exc.status_code, exc.code, exc.message + "；请先读取文档核对已写入内容，不要直接重试整段。", {
                **exc.details, "document_id": doc_id, "block_id": block_id,
                "written_block_count": written, "attempted_block_count": written + len(batch),
                "retry_safe": False,
            }) from exc
        created.extend((result["data"] or {}).get("children") or [])
        written += len(batch)
    return {**result, "data": {**(result["data"] or {}), "children": created}, "written_block_count": written}


def _delete_document_block(request, doc_id: str, block_id: str) -> dict:
    if block_id == doc_id:
        raise AppError(422, "feishu_root_block_delete_forbidden", "不能通过 delete_block 删除文档根块")
    metadata = request(method="GET", path=f"/docx/v1/documents/{doc_id}")
    revision = ((metadata["data"] or {}).get("document") or {}).get("revision_id")
    if not isinstance(revision, int) or isinstance(revision, bool) or revision < 0:
        raise AppError(502, "feishu_document_revision_missing", "飞书未返回有效文档版本，已停止删除以避免误删")
    params = {"document_revision_id": revision}
    target = request(method="GET", path=f"/docx/v1/documents/{doc_id}/blocks/{block_id}", params=params)
    parent_id = _resource_token(((target["data"] or {}).get("block") or {}).get("parent_id"), name="parent_id")
    parent = request(method="GET", path=f"/docx/v1/documents/{doc_id}/blocks/{parent_id}", params=params)
    children = ((parent["data"] or {}).get("block") or {}).get("children") or []
    if block_id not in children:
        raise AppError(409, "feishu_block_not_in_parent", "目标块不在父块中，已停止删除；请重新读取文档")
    index = children.index(block_id)
    return request(
        method="DELETE", path=f"/docx/v1/documents/{doc_id}/blocks/{parent_id}/children/batch_delete",
        params=params, json_body={"start_index": index, "end_index": index + 1},
    )


def _extract_block_text(block: dict[str, Any]) -> str:
    btype = int(block.get("block_type") or 0)
    key = _BLOCK_TYPE_MAP.get(btype, "")
    container = block.get(key) if key and isinstance(block.get(key), dict) else None
    if not container:
        for candidate in ("text", "heading1", "heading2", "heading3", "heading4", "bullet", "ordered", "code", "quote", "todo", "page"):
            if isinstance(block.get(candidate), dict):
                container = block[candidate]
                break
    if not container:
        return ""
    elements = container.get("elements") or []
    parts: list[str] = []
    for el in elements:
        if not isinstance(el, dict):
            continue
        if isinstance(el.get("text_run"), dict):
            parts.append(str(el["text_run"].get("content") or ""))
        elif isinstance(el.get("mention_doc"), dict):
            parts.append(str(el["mention_doc"].get("title") or el["mention_doc"].get("url") or ""))
        elif isinstance(el.get("equation"), dict):
            parts.append(f"${el['equation'].get('content', '')}$")
    return "".join(parts)


def blocks_to_markdown(blocks: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for blk in blocks:
        btype = int(blk.get("block_type") or 0)
        text = _extract_block_text(blk).strip()
        if btype == 1:
            if text:
                lines.append(f"# {text}")
        elif 3 <= btype <= 11:
            level = btype - 2
            lines.append(f"{'#' * min(level, 6)} {text}")
        elif btype == 12:
            lines.append(f"- {text}")
        elif btype == 13:
            lines.append(f"1. {text}")
        elif btype == 14:
            lines.append(f"```\n{text}\n```")
        elif btype == 15:
            lines.append(f"> {text}")
        elif btype == 17:
            done = bool((blk.get("todo") or {}).get("style", {}).get("done"))
            lines.append(f"- [{'x' if done else ' '}] {text}")
        elif btype == 22:
            lines.append("---")
        elif btype == 27:
            tok = (blk.get("image") or {}).get("token") or ""
            lines.append(f"[图片: {tok}]")
        elif text:
            lines.append(text)
    return "\n".join(lines).strip()


def markdown_to_docx_blocks(markdown_text: str) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    in_code = False
    code_lines: list[str] = []
    for raw_line in (markdown_text or "").splitlines():
        line = raw_line.rstrip()
        if line.strip().startswith("```"):
            if in_code:
                blocks.append({
                    "block_type": 14,
                    "code": {"elements": [{"text_run": {"content": "\n".join(code_lines)}}]},
                })
                code_lines = []
                in_code = False
            else:
                in_code = True
            continue
        if in_code:
            code_lines.append(raw_line)
            continue
        stripped = line.strip()
        if not stripped:
            continue
        if stripped in {"---", "***"}:
            blocks.append({"block_type": 22, "divider": {}})
            continue
        h_match = re.match(r"^(#{1,6})\s+(.+)$", stripped)
        if h_match:
            lvl = min(len(h_match.group(1)), 6)
            btype = 2 + lvl
            key = f"heading{lvl}"
            blocks.append({"block_type": btype, key: {"elements": [{"text_run": {"content": h_match.group(2)}}]}})
            continue
        if stripped.startswith("- [ ] ") or stripped.startswith("- [x] "):
            done = stripped.startswith("- [x] ")
            blocks.append({
                "block_type": 17,
                "todo": {"elements": [{"text_run": {"content": stripped[6:]}}], "style": {"done": done}},
            })
            continue
        if stripped.startswith("- ") or stripped.startswith("* "):
            blocks.append({"block_type": 12, "bullet": {"elements": [{"text_run": {"content": stripped[2:]}}]}})
            continue
        o_match = re.match(r"^\d+\.\s+(.+)$", stripped)
        if o_match:
            blocks.append({"block_type": 13, "ordered": {"elements": [{"text_run": {"content": o_match.group(1)}}]}})
            continue
        if stripped.startswith("> "):
            blocks.append({"block_type": 15, "quote": {"elements": [{"text_run": {"content": stripped[2:]}}]}})
            continue
        blocks.append({"block_type": 2, "text": {"elements": [{"text_run": {"content": stripped}}]}})
    if in_code and code_lines:
        blocks.append({"block_type": 14, "code": {"elements": [{"text_run": {"content": "\n".join(code_lines)}}]}})
    return blocks


def tool_definitions() -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": "feishu_doc_manage",
                "description": (
                    "管理飞书云文档 (Docx)。支持创建文档、读取文档并转为结构化 Markdown、获取纯文本、"
                    "向文档分批追加 Markdown/文本、获取文档元数据/单块/子块、更新指定 Block 文本、按 ID 安全删除 Block。"
                    "支持 docx token、docx 链接、知识库 wiki 链接；read 自动读取全部分页，list_blocks/list_children 返回单页与游标。"
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["create", "read", "get_document", "get_raw_content", "list_blocks", "get_block", "list_children", "append", "update_block", "delete_block"],
                        },
                        "document_id": {"type": "string", "description": "飞书 docx token、HTTPS docx 链接或 wiki 链接（自动解析节点）"},
                        "title": {"type": "string", "description": "创建文档时的标题"},
                        "folder_token": {"type": "string", "description": "可选，创建文档所在云空间文件夹 token"},
                        "content": {"type": "string", "description": "create/append 时的 Markdown 内容；update_block 时为纯文本（保留 Block 类型）"},
                        "block_id": {"type": "string", "description": "目标 Block ID（append 时默认文档根 ID）"},
                        "page_size": {"type": "integer", "minimum": 1, "maximum": 500, "description": "list_blocks/list_children 的单页数量"},
                        "page_token": {"type": "string", "description": "list_blocks/list_children 的下一页游标"},
                        "identity": {"type": "string", "enum": ["auto", "user", "tenant"], "default": "auto"},
                    },
                    "required": ["action"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "feishu_drive_wiki",
                "description": (
                    "管理飞书云空间 (Drive) 与知识库 (Wiki)：列出/搜索/移动/复制文件、创建文件夹、"
                    "查看与授予协作者权限、列出知识库空间与节点、新建节点、将已有文档移入知识库（move_to_wiki）。"
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": [
                                "list_files", "create_folder", "search_files", "move_file", "copy_file",
                                "list_permissions", "add_permission",
                                "list_spaces", "list_nodes", "get_node", "create_node", "move_to_wiki",
                            ],
                        },
                        "folder_token": {"type": "string"},
                        "file_token": {"type": "string"},
                        "file_type": {"type": "string", "description": "docx | sheet | bitable | folder | file"},
                        "name": {"type": "string"},
                        "query": {"type": "string"},
                        "target_folder_token": {"type": "string"},
                        "space_id": {"type": "string"},
                        "node_token": {"type": "string"},
                        "parent_node_token": {"type": "string"},
                        "obj_type": {"type": "string", "description": "doc | docx | sheet | bitable"},
                        "obj_token": {"type": "string", "description": "已有云文档 token；move_to_wiki 必填；create_node 提供此项时也执行移入而非创建空文档"},
                        "member_type": {"type": "string", "description": "openid | email | userid"},
                        "member_id": {"type": "string"},
                        "perm": {"type": "string", "description": "view | edit | full_access"},
                        "page_size": {"type": "integer", "minimum": 1, "maximum": 200, "description": "list_files 最大 200；list_spaces/list_nodes 最大 50"},
                        "page_token": {"type": "string", "description": "上一次列表接口返回的下一页游标"},
                        "offset": {"type": "integer", "minimum": 0, "description": "search_files 的分页偏移"},
                        "identity": {"type": "string", "enum": ["auto", "user", "tenant"], "default": "auto"},
                    },
                    "required": ["action"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "feishu_bitable_sheets",
                "description": (
                    "管理飞书多维表格 (Bitable) 与电子表格 (Sheets)："
                    "多维表格创建应用/表、查询字段与记录、新增/更新/删除记录；电子表格读取元数据、读写单元格区域、追加行。"
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": [
                                "create_app", "list_tables", "create_table", "list_fields",
                                "list_records", "create_record", "update_record", "delete_record",
                                "get_sheet_meta", "read_range", "write_range", "append_rows",
                            ],
                        },
                        "app_token": {"type": "string", "description": "多维表格 app_token"},
                        "table_id": {"type": "string"},
                        "record_id": {"type": "string"},
                        "name": {"type": "string"},
                        "folder_token": {"type": "string"},
                        "fields": {"type": "object", "description": "记录字段键值对或表定义"},
                        "filter": {"type": "string", "description": "多维表格筛选表达式"},
                        "spreadsheet_token": {"type": "string", "description": "电子表格 token"},
                        "range": {"type": "string", "description": "如 sheetId!A1:D10"},
                        "values": {"type": "array", "description": "二维数组数据"},
                        "identity": {"type": "string", "enum": ["auto", "user", "tenant"], "default": "auto"},
                    },
                    "required": ["action"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "feishu_calendar_manage",
                "description": (
                    "管理飞书日历与日程：获取主日历、列出日历、查询日程、创建/修改/删除日程、"
                    "查询参会人忙闲状态 (freebusy)、添加参会人、查询会议室。"
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": [
                                "primary_calendar", "list_calendars", "list_events",
                                "create_event", "update_event", "delete_event",
                                "query_freebusy", "add_attendees", "list_rooms",
                            ],
                        },
                        "calendar_id": {"type": "string", "default": "primary"},
                        "event_id": {"type": "string"},
                        "summary": {"type": "string", "description": "日程标题"},
                        "description": {"type": "string"},
                        "start_time": {"type": "string", "description": "Unix 秒时间戳字符串或 RFC3339"},
                        "end_time": {"type": "string", "description": "Unix 秒时间戳字符串或 RFC3339"},
                        "attendee_ids": {"type": "array", "items": {"type": "string"}, "description": "参会人 open_id 列表"},
                        "user_ids": {"type": "array", "items": {"type": "string"}, "description": "查询忙闲的用户 open_id 列表"},
                        "identity": {"type": "string", "enum": ["auto", "user", "tenant"], "default": "auto"},
                    },
                    "required": ["action"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "feishu_task_manage",
                "description": (
                    "管理飞书任务 (Task v2)：查询/创建/更新/完成/删除任务、管理任务清单、添加任务评论。"
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": [
                                "list_tasks", "get_task", "create_task", "update_task",
                                "complete_task", "delete_task", "list_tasklists", "create_tasklist", "add_comment",
                            ],
                        },
                        "task_guid": {"type": "string"},
                        "tasklist_guid": {"type": "string"},
                        "summary": {"type": "string"},
                        "description": {"type": "string"},
                        "due_timestamp": {"type": "string", "description": "毫秒时间戳字符串"},
                        "assignee_open_ids": {"type": "array", "items": {"type": "string"}},
                        "comment": {"type": "string"},
                        "identity": {"type": "string", "enum": ["auto", "user", "tenant"], "default": "auto"},
                    },
                    "required": ["action"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "feishu_ecosystem_api",
                "description": (
                    "飞书开放生态扩展能力统一入口（覆盖通讯录、邮件、视频会议/妙记、审批、OKR、幻灯片、考勤等 2500+ OpenAPI）："
                    "内置常用快捷操作，也支持 raw_openapi 直接调用任意 /open-apis/... 接口。"
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["search_users", "list_approvals", "list_mail", "list_meetings", "get_meeting_minutes", "list_okrs", "raw_openapi"],
                        },
                        "query": {"type": "string"},
                        "minute_token": {"type": "string"},
                        "method": {"type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE"], "default": "GET"},
                        "path": {"type": "string", "description": "raw_openapi 时的路径，如 /contact/v3/users"},
                        "params": {"type": "object"},
                        "body": {"type": "object"},
                        "identity": {"type": "string", "enum": ["auto", "user", "tenant"], "default": "auto"},
                    },
                    "required": ["action"],
                },
            },
        },
    ]


def execute(runtime, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    db = runtime.extensions.db
    settings = runtime.settings
    ws_id = runtime.workspace_id
    uid = runtime.actor_id
    identity = str(arguments.get("identity") or "auto")

    def request(**kwargs):
        return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, identity=identity, **kwargs)

    if name == "feishu_doc_manage":
        action = arguments.get("action")
        if action == "create":
            body: dict[str, Any] = {"title": str(arguments.get("title") or "未命名文档")}
            if arguments.get("folder_token"):
                body["folder_token"] = str(arguments["folder_token"])
            res = _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path="/docx/v1/documents", identity=identity, json_body=body)
            doc = (res["data"] or {}).get("document") or {}
            if arguments.get("content") and doc.get("document_id"):
                children = markdown_to_docx_blocks(str(arguments["content"]))
                if children:
                    written = _append_document_blocks(request, doc["document_id"], doc["document_id"], children)
                    res["written_block_count"] = written["written_block_count"]
            return res
        doc_id = _document_token(arguments.get("document_id"), request)
        if action == "get_document":
            return request(method="GET", path=f"/docx/v1/documents/{doc_id}")
        if action == "get_block":
            block_id = _resource_token(arguments.get("block_id"), name="block_id")
            return request(method="GET", path=f"/docx/v1/documents/{doc_id}/blocks/{block_id}")
        if action == "list_children":
            block_id = _resource_token(arguments.get("block_id") or doc_id, name="block_id")
            return request(method="GET", path=f"/docx/v1/documents/{doc_id}/blocks/{block_id}/children", params=_page_params(arguments, default=500, maximum=500))
        if action == "get_raw_content":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path=f"/docx/v1/documents/{doc_id}/raw_content", identity=identity)
        if action in {"read", "list_blocks"}:
            res = _read_document_blocks(request, doc_id) if action == "read" else request(
                method="GET", path=f"/docx/v1/documents/{doc_id}/blocks", params=_page_params(arguments, default=500, maximum=500),
            )
            items = (res["data"] or {}).get("items") or []
            if action == "read":
                return {"document_id": doc_id, "markdown": blocks_to_markdown(items), "block_count": len(items), "identity": res["identity"]}
            return res
        if action == "append":
            block_id = _resource_token(arguments.get("block_id") or doc_id, name="block_id")
            children = markdown_to_docx_blocks(str(arguments.get("content") or ""))
            if not children:
                raise AppError(422, "feishu_content_required", "append 需要提供有效的 content")
            return _append_document_blocks(request, doc_id, block_id, children)
        if action == "update_block":
            block_id = str(arguments.get("block_id") or "").strip()
            if not block_id:
                raise AppError(422, "feishu_block_id_required", "update_block 需要提供 block_id")
            block_id = _resource_token(block_id, name="block_id")
            if not isinstance(arguments.get("content"), str):
                raise AppError(422, "feishu_content_required", "update_block 必须显式提供 content；仅在需要清空时传空字符串")
            return _feishu_request(
                db, settings, workspace_id=ws_id, user_id=uid,
                method="PATCH",
                path=f"/docx/v1/documents/{doc_id}/blocks/{block_id}",
                identity=identity,
                json_body={"update_text_elements": {"elements": [{"text_run": {"content": str(arguments.get("content") or "")}}]}},
            )
        if action == "delete_block":
            block_id = str(arguments.get("block_id") or "").strip()
            if not block_id:
                raise AppError(422, "feishu_block_id_required", "delete_block 需要提供 block_id")
            return _delete_document_block(request, doc_id, _resource_token(block_id, name="block_id"))

    if name == "feishu_drive_wiki":
        action = arguments.get("action")
        if action == "list_files":
            return request(method="GET", path="/drive/v1/files", params={"folder_token": arguments.get("folder_token"), **_page_params(arguments, default=50, maximum=200)})
        if action == "create_folder":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path="/drive/v1/files/create_folder", identity=identity, json_body={"name": arguments.get("name") or "新建文件夹", "folder_token": arguments.get("folder_token") or ""})
        if action == "search_files":
            offset = arguments.get("offset", 0)
            if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
                raise AppError(422, "feishu_offset_invalid", "offset 必须是非负整数")
            return request(method="POST", path="/suite/docs-api/search/object", json_body={"search_key": arguments.get("query") or "", "count": _page_params(arguments, default=20, maximum=50)["page_size"], "offset": offset})
        if action == "move_file":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path=f"/drive/v1/files/{arguments.get('file_token')}/move", identity=identity, json_body={"type": arguments.get("file_type") or "docx", "folder_token": arguments.get("target_folder_token") or ""})
        if action == "copy_file":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path=f"/drive/v1/files/{arguments.get('file_token')}/copy", identity=identity, json_body={"name": arguments.get("name") or "副本", "type": arguments.get("file_type") or "docx", "folder_token": arguments.get("target_folder_token") or ""})
        if action == "list_permissions":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path=f"/drive/v1/permissions/{arguments.get('file_token')}/members", identity=identity, params={"type": arguments.get("file_type") or "docx"})
        if action == "add_permission":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path=f"/drive/v1/permissions/{arguments.get('file_token')}/members", identity=identity, params={"type": arguments.get("file_type") or "docx"}, json_body={"member_type": arguments.get("member_type") or "openid", "member_id": arguments.get("member_id"), "perm": arguments.get("perm") or "view"})
        if action == "list_spaces":
            return request(method="GET", path="/wiki/v2/spaces", params=_page_params(arguments, default=50, maximum=50))
        if action == "list_nodes":
            return request(method="GET", path=f"/wiki/v2/spaces/{arguments.get('space_id')}/nodes", params={"parent_node_token": arguments.get("parent_node_token"), **_page_params(arguments, default=50, maximum=50)})
        if action == "get_node":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path="/wiki/v2/spaces/get_node", identity=identity, params={"token": arguments.get("node_token")})
        if action in {"create_node", "move_to_wiki"}:
            space_id = _resource_token(arguments.get("space_id"), name="space_id")
            if action == "move_to_wiki" or arguments.get("obj_token"):
                body = {"obj_type": arguments.get("obj_type") or "docx", "obj_token": _resource_token(arguments.get("obj_token"), name="obj_token")}
                if arguments.get("parent_node_token"):
                    body["parent_wiki_token"] = _resource_token(arguments["parent_node_token"], name="parent_node_token")
                return request(method="POST", path=f"/wiki/v2/spaces/{space_id}/nodes/move_docs_to_wiki", json_body=body)
            return request(method="POST", path=f"/wiki/v2/spaces/{space_id}/nodes", json_body={"obj_type": arguments.get("obj_type") or "docx", "parent_node_token": arguments.get("parent_node_token") or "", "node_type": "origin", "title": arguments.get("name") or "未命名文档"})

    if name == "feishu_bitable_sheets":
        action = arguments.get("action")
        app_tok = arguments.get("app_token")
        tbl_id = arguments.get("table_id")
        if action == "create_app":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path="/bitable/v1/apps", identity=identity, json_body={"name": arguments.get("name") or "新建多维表格", "folder_token": arguments.get("folder_token") or ""})
        if action == "list_tables":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path=f"/bitable/v1/apps/{app_tok}/tables", identity=identity)
        if action == "create_table":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path=f"/bitable/v1/apps/{app_tok}/tables", identity=identity, json_body={"table": {"name": arguments.get("name") or "数据表"}})
        if action == "list_fields":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path=f"/bitable/v1/apps/{app_tok}/tables/{tbl_id}/fields", identity=identity)
        if action == "list_records":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path=f"/bitable/v1/apps/{app_tok}/tables/{tbl_id}/records", identity=identity, params={"filter": arguments.get("filter"), "page_size": 50})
        if action == "create_record":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path=f"/bitable/v1/apps/{app_tok}/tables/{tbl_id}/records", identity=identity, json_body={"fields": arguments.get("fields") or {}})
        if action == "update_record":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="PUT", path=f"/bitable/v1/apps/{app_tok}/tables/{tbl_id}/records/{arguments.get('record_id')}", identity=identity, json_body={"fields": arguments.get("fields") or {}})
        if action == "delete_record":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="DELETE", path=f"/bitable/v1/apps/{app_tok}/tables/{tbl_id}/records/{arguments.get('record_id')}", identity=identity)
        stoken = arguments.get("spreadsheet_token")
        if action == "get_sheet_meta":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path=f"/sheets/v3/spreadsheets/{stoken}/sheets/query", identity=identity)
        if action == "read_range":
            rng = quote(str(arguments.get("range") or ""), safe="")
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path=f"/sheets/v2/spreadsheets/{stoken}/values/{rng}", identity=identity)
        if action == "write_range":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="PUT", path=f"/sheets/v2/spreadsheets/{stoken}/values", identity=identity, json_body={"valueRange": {"range": arguments.get("range"), "values": arguments.get("values") or []}})
        if action == "append_rows":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path=f"/sheets/v2/spreadsheets/{stoken}/values_append", identity=identity, json_body={"valueRange": {"range": arguments.get("range"), "values": arguments.get("values") or []}})

    if name == "feishu_calendar_manage":
        action = arguments.get("action")
        cal_id = str(arguments.get("calendar_id") or "primary")
        if action == "primary_calendar":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path="/calendar/v4/calendars/primary", identity=identity)
        if action == "list_calendars":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path="/calendar/v4/calendars", identity=identity)
        if action == "list_events" and cal_id == "primary":
            result = _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path="/calendar/v4/calendars/primary", identity=identity)
            calendars = (result["data"] or {}).get("calendars") or []
            calendar = (calendars[0].get("calendar") or {}) if calendars else {}
            cal_id = str(calendar.get("calendar_id") or "")
            if not cal_id:
                raise AppError(422, "feishu_calendar_id_required", "飞书未返回主日历 ID，请先列出日历并指定目标日历。")
        if action == "list_events":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path=f"/calendar/v4/calendars/{cal_id}/events", identity=identity, params={"start_time": arguments.get("start_time"), "end_time": arguments.get("end_time"), "page_size": 50})
        if action == "create_event":
            body: dict[str, Any] = {
                "summary": arguments.get("summary") or "新日程",
                "description": arguments.get("description") or "",
                "start_time": {"timestamp": str(arguments.get("start_time") or "")},
                "end_time": {"timestamp": str(arguments.get("end_time") or "")},
            }
            res = _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path=f"/calendar/v4/calendars/{cal_id}/events", identity=identity, json_body=body)
            ev_id = ((res["data"] or {}).get("event") or {}).get("event_id")
            attendees = arguments.get("attendee_ids") or []
            if ev_id and attendees:
                _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path=f"/calendar/v4/calendars/{cal_id}/events/{ev_id}/attendees", identity=identity, json_body={"attendees": [{"type": "user", "user_id": a} for a in attendees]})
            return res
        if action == "update_event":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="PATCH", path=f"/calendar/v4/calendars/{cal_id}/events/{arguments.get('event_id')}", identity=identity, json_body={k: v for k, v in {"summary": arguments.get("summary"), "description": arguments.get("description")}.items() if v is not None})
        if action == "delete_event":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="DELETE", path=f"/calendar/v4/calendars/{cal_id}/events/{arguments.get('event_id')}", identity=identity)
        if action == "query_freebusy":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path="/calendar/v4/freebusy/list", identity=identity, json_body={"time_min": arguments.get("start_time"), "time_max": arguments.get("end_time"), "user_id": (arguments.get("user_ids") or [None])[0]})
        if action == "add_attendees":
            attendees = [{"type": "user", "user_id": a} for a in (arguments.get("attendee_ids") or [])]
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path=f"/calendar/v4/calendars/{cal_id}/events/{arguments.get('event_id')}/attendees", identity=identity, json_body={"attendees": attendees})
        if action == "list_rooms":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path="/vc/v1/rooms", identity=identity)

    if name == "feishu_task_manage":
        action = arguments.get("action")
        if action == "list_tasks":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path="/task/v2/tasks", identity=identity, params={"page_size": 50})
        if action == "get_task":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path=f"/task/v2/tasks/{arguments.get('task_guid')}", identity=identity)
        if action == "create_task":
            body: dict[str, Any] = {"summary": arguments.get("summary") or "新任务", "description": arguments.get("description") or ""}
            if arguments.get("due_timestamp"):
                body["due"] = {"timestamp": str(arguments["due_timestamp"])}
            if arguments.get("assignee_open_ids"):
                body["members"] = [{"id": oid, "type": "user", "role": "assignee"} for oid in arguments["assignee_open_ids"]]
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path="/task/v2/tasks", identity=identity, json_body=body)
        if action == "update_task":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="PATCH", path=f"/task/v2/tasks/{arguments.get('task_guid')}", identity=identity, json_body={"task": {k: v for k, v in {"summary": arguments.get("summary"), "description": arguments.get("description")}.items() if v is not None}, "update_fields": [k for k in ("summary", "description") if arguments.get(k) is not None]})
        if action == "complete_task":
            import time as _time
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="PATCH", path=f"/task/v2/tasks/{arguments.get('task_guid')}", identity=identity, json_body={"task": {"completed_at": str(int(_time.time() * 1000))}, "update_fields": ["completed_at"]})
        if action == "delete_task":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="DELETE", path=f"/task/v2/tasks/{arguments.get('task_guid')}", identity=identity)
        if action == "list_tasklists":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path="/task/v2/tasklists", identity=identity)
        if action == "create_tasklist":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path="/task/v2/tasklists", identity=identity, json_body={"name": arguments.get("summary") or "新任务清单"})
        if action == "add_comment":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="POST", path="/task/v2/comments", identity=identity, json_body={"content": arguments.get("comment") or "", "resource_type": "task", "resource_id": arguments.get("task_guid")})

    if name == "feishu_ecosystem_api":
        action = arguments.get("action")
        if action == "search_users":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path="/search/v1/user", identity="user" if identity == "auto" else identity, params={"query": arguments.get("query") or "", "page_size": 20})
        if action == "list_approvals":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path="/approval/v4/instances", identity=identity, params={"page_size": 20})
        if action == "list_mail":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path="/mail/v1/user_mailboxes/me/messages", identity="user" if identity == "auto" else identity, params={"page_size": 20})
        if action == "list_meetings":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path="/vc/v1/meetings/list_by_no", identity=identity, params={"meeting_no": arguments.get("query") or ""})
        if action == "get_meeting_minutes":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path=f"/minutes/v1/minutes/{arguments.get('minute_token')}", identity=identity)
        if action == "list_okrs":
            return _feishu_request(db, settings, workspace_id=ws_id, user_id=uid, method="GET", path="/okr/v1/periods", identity=identity)
        if action == "raw_openapi":
            path = str(arguments.get("path") or "").strip()
            if not path:
                raise AppError(422, "feishu_path_required", "raw_openapi 需要提供 path")
            return _feishu_request(
                db, settings, workspace_id=ws_id, user_id=uid,
                method=str(arguments.get("method") or "GET"),
                path=path,
                identity=identity,
                params=arguments.get("params") if isinstance(arguments.get("params"), dict) else None,
                json_body=arguments.get("body") if isinstance(arguments.get("body"), dict) else None,
            )

    raise AppError(400, "feishu_unknown_action", f"未知的飞书工具操作: {name}.{arguments.get('action')}")
