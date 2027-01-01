"""组织内成员越权测试（S1-1/S1-2 修复固化）。

场景：A 创建组织工作区（Admin），B 以 Member 身份加入同一组织工作区。
- A 创建 FetchAuthorizationRequest（付费/敏感资源）
- B 尝试 decision / resume → 期望 403（修复已生效）
- A（Admin/owner）同操作 → 200（对照）

工作树已含 S1-1/S1-2 修复（actor/manage 校验 + owner 过滤），本套件固化这些修复。
"""
from __future__ import annotations

import json
import uuid

import pytest
from sqlalchemy import text

from app.core.database import SessionLocal


def _insert_fetch_auth(client, headers, ws: str, actor_id: str, status: str = "pending") -> str:
    # chat_session_id 有外键约束，先通过 API 建真实会话
    r = client.post(
        "/api/v1/sessions", headers=headers, json={"title": "审批测试会话"}
    )
    assert r.status_code in (200, 201), r.text
    session_id = r.json()["id"]
    rid = str(uuid.uuid4())
    with SessionLocal() as db:
        db.execute(
            text(
                """INSERT INTO fetch_authorization_requests
                   (id, workspace_id, chat_session_id, actor_id, tool_call_id, tool_name,
                    requested_url, hostname, status, resume_payload, created_at, updated_at)
                   VALUES (:id, :ws, :sid, :actor, 'tc-1', 'fetch_web_page',
                    'https://example.com', 'example.com', :status,
                    :payload, :now, :now)"""
            ),
            {
                "id": rid,
                "ws": ws,
                "sid": session_id,
                "actor": actor_id,
                "status": status,
                "payload": json.dumps({"request": {"url": "https://example.com"}})
                if status == "approved"
                else None,
                "now": __import__("datetime").datetime.now(__import__("datetime").UTC).isoformat(),
            },
        )
        db.commit()
    return rid




def test_member_cannot_decide_others_fetch_auth(client, legacy_shared_workspace, auth_headers):
    """S1-1 固化：B（Member）对 A 的 fetch 审批做 decision → 403。"""
    ws, token_a, token_b, *_ = legacy_shared_workspace
    me_a = client.get("/api/v1/auth/me", headers=auth_headers(token_a)).json()
    rid = _insert_fetch_auth(client, auth_headers(token_a, ws), ws, me_a["id"], "pending")
    r = client.post(
        f"/api/v1/fetch-authorizations/{rid}/decision",
        headers=auth_headers(token_b, ws),
        json={"decision": "allow_once"},
    )
    assert r.status_code == 403, f"Member 代决定他人 fetch 审批应 403，实际 {r.status_code}"


def test_owner_can_decide_own_fetch_auth(client, legacy_shared_workspace, auth_headers):
    """对照：A（owner）决定自己的 fetch 审批 → 200。"""
    ws, token_a, *_ = legacy_shared_workspace
    me_a = client.get("/api/v1/auth/me", headers=auth_headers(token_a)).json()
    rid = _insert_fetch_auth(client, auth_headers(token_a, ws), ws, me_a["id"], "pending")
    r = client.post(
        f"/api/v1/fetch-authorizations/{rid}/decision",
        headers=auth_headers(token_a, ws),
        json={"decision": "allow_once"},
    )
    assert r.status_code == 200, r.text


def test_member_cannot_resume_others_fetch_auth(client, legacy_shared_workspace, auth_headers):
    """S1-1 固化：B 对 A 的 approved+resume_payload 请求做 resume → 403。"""
    ws, token_a, token_b, *_ = legacy_shared_workspace
    me_a = client.get("/api/v1/auth/me", headers=auth_headers(token_a)).json()
    rid = _insert_fetch_auth(client, auth_headers(token_a, ws), ws, me_a["id"], "approved")
    r = client.post(
        f"/api/v1/fetch-authorizations/{rid}/resume",
        headers=auth_headers(token_b, ws),
    )
    assert r.status_code == 403, f"Member 恢复他人付费抓取应 403，实际 {r.status_code}"
