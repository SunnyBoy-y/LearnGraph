"""memory 接口补测（HTTP 层）：列表 / 创建 / CRUD / 草稿 / 策略 / profile / V2 检索。"""
from __future__ import annotations

import uuid


def test_memory_list_and_policy(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    r = client.get("/api/v1/memory", headers=headers)
    assert r.status_code == 200, r.text
    r = client.get("/api/v1/memory/policy", headers=headers)
    assert r.status_code == 200, r.text
    r = client.get("/api/v1/memory/views", headers=headers)
    assert r.status_code == 200, r.text
    r = client.get("/api/v1/memory/profile", headers=headers)
    assert r.status_code == 200, r.text


def test_memory_crud_cycle(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    r = client.post(
        "/api/v1/memory",
        headers=headers,
        json={
            "title": "SQL 索引原理",
            "content": "补测记忆条目：SQL 索引原理",
            "namespace": "workspace",
            "zone": "recent",
        },
    )
    assert r.status_code in (200, 201), r.text
    body = r.json()
    mid = body.get("id") or body.get("memory_id")
    assert mid, body
    r = client.get(f"/api/v1/memory/{mid}", headers=headers)
    assert r.status_code == 200, r.text
    r = client.patch(
        f"/api/v1/memory/{mid}", headers=headers, json={"content": "更新后的记忆内容"}
    )
    assert r.status_code == 200, r.text
    r = client.delete(f"/api/v1/memory/{mid}", headers=headers)
    assert r.status_code == 200, r.text


def test_management_finds_memory_beyond_300_without_loading_all_bodies(client, register_user, auth_headers):
    from datetime import timedelta

    from app.core.database import SessionLocal
    from app.domain.models import MemoryRecord, MemoryRevision, utc_now

    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    now = utc_now()
    with SessionLocal() as db:
        db.add_all([
            MemoryRecord(id=f"page-test-{i}", workspace_id=ws, title=f"学习记忆 {i}",
                         zone="archive" if i == 0 else "recent", record_kind="semantic_memory",
                         content_hash=f"hash-{i}", relative_path="",
                         updated_at=now + timedelta(seconds=i), revision=1, state="active")
            for i in range(301)
        ])
        db.flush()
        db.add_all([
            MemoryRevision(workspace_id=ws, memory_id=f"page-test-{i}", revision=1,
                           operation="ADD", title=f"学习记忆 {i}", content="罕见细节 %_" if i == 0 else "示例",
                           content_hash=f"hash-{i}", actor_id="test", zone="archive" if i == 0 else "recent")
            for i in range(301)
        ])
        db.commit()
    counts = client.get("/api/v1/memory/management/counts", headers=headers)
    assert counts.status_code == 200, counts.text
    assert (counts.json()["total"], counts.json()["current"], counts.json()["archived"]) == (301, 300, 1)
    page = client.get("/api/v1/memory/management/page", headers=headers)
    assert page.status_code == 200, page.text
    assert len(page.json()["items"]) == 20
    last = client.get("/api/v1/memory/management/page", headers=headers, params={"page": 16})
    assert [item["id"] for item in last.json()["items"]] == ["page-test-0"]
    match = client.get("/api/v1/memory/management/page", headers=headers,
                       params={"group": "archive", "search": "罕见细节 %_", "category": "稳定偏好"})
    assert match.status_code == 200, match.text
    assert [item["id"] for item in match.json()["items"]] == ["page-test-0"]
    selection = client.get("/api/v1/memory/management/selection", headers=headers, params={"group": "archive"})
    assert selection.json() == [{"id": "page-test-0", "view_source": "record"}]


def test_memory_drafts_list(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    r = client.get("/api/v1/memory/drafts", headers=auth_headers(token, ws))
    assert r.status_code == 200, r.text


def test_memory_batch_delete_http(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    ids = []
    for title in ('batch first', 'batch second'):
        response = client.post('/api/v1/memory', headers=headers, json={'title': title, 'content': title})
        assert response.status_code in (200, 201), response.text
        ids.append(response.json()['id'])
    # A missing/foreign target must not delete the valid targets in the request.
    response = client.post('/api/v1/memory/batch-delete', headers=headers, json={'memory_ids': ids + ['missing']})
    assert response.status_code == 404, response.text
    assert {item['id'] for item in client.get('/api/v1/memory', headers=headers).json()} >= set(ids)
    response = client.post('/api/v1/memory/batch-delete', headers=headers, json={'memory_ids': ids})
    assert response.status_code == 200, response.text
    assert response.json() == {'deleted_count': 2, 'recoverable_count': 2}
    assert not set(ids) & {item['id'] for item in client.get('/api/v1/memory/views', headers=headers).json()}
    response = client.post('/api/v1/memory/batch-delete', headers=headers, json={'memory_ids': []})
    assert response.status_code == 422


def test_memory_v2_search_validation(client, register_user, auth_headers):
    """V2 检索：无查询词应 4xx；有查询词返回 200（空结果可接受）。"""
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    r = client.post("/api/v1/memory/search", headers=headers, json={})
    assert r.status_code == 422, r.text
    r = client.post(
        "/api/v1/memory/search",
        headers=headers,
        json={"query": "索引", "workspace_id": ws},
    )
    assert r.status_code == 200, r.text


def test_v2_search_and_preview_respect_live_authorization(client, register_user, auth_headers):
    token, ws, *_ = register_user()
    headers = auth_headers(token, ws)
    path = "/api/v1/memory"
    def post(route, data):
        return client.post(path+route, headers=headers, json=data)

    raw = post("/events", {"event_type": "memory.atom_created", "aggregate_type": "memory_atom",
        "aggregate_id": "bypass", "idempotency_key": "test-raw-memory", "payload": {
            "memory_id": "bypass", "title": "主键", "content": "未经准入的主键"}})
    assert raw.status_code == 409
    created = post("", {"title": "主键", "content": "主键是唯一标识。"})
    assert created.status_code in (200, 201)
    key = created.json()["id"]
    for patch, visible in [({}, False), ({"workspace_enabled": True}, True), ({"workspace_recall_enabled": False}, False)]:
        if patch:
            response = client.put(path+"/policy", headers=headers, json=patch)
            assert response.status_code == 200, response.text
        search = post("/search", {"query": "主键"})
        preview = post("/context/build", {"query": "主键"})
        assert search.status_code == preview.status_code == 200
        assert [r["target_id"] for r in search.json()["candidates"]] == ([key] if visible else [])
        assert [r["target_id"] for r in preview.json()["injected_memories"]] == ([key] if visible else [])
        if not visible:
            assert not preview.json()["provider_messages"]
    manifest = post("/export/events", {})
    assert manifest.status_code == 200 and manifest.json()["event_envelopes"]


def test_memory_architecture_status(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    r = client.get(
        "/api/v1/memory/architecture/status", headers=auth_headers(token, ws)
    )
    assert r.status_code == 200, r.text


def test_manual_extraction_only_retries_unknown_outcomes_when_explicit(client, register_user, auth_headers, monkeypatch):
    from app.api.routers import memory as memory_router

    token, ws, _, _ = register_user()
    observed = []

    def extract(*args, **kwargs):
        observed.append(kwargs)
        return {"status": "ok", "drafts_created": 0}

    monkeypatch.setattr(memory_router, "extract_session_memories", extract)
    headers = auth_headers(token, ws)
    created = client.post("/api/v1/sessions", headers=headers, json={"title": "retry extraction"})
    assert created.status_code in (200, 201), created.text
    response = client.post(
        f"/api/v1/memory/enhancement/extract/{created.json()['id']}?retry_unknown=true",
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert len(observed) == 1
    assert observed[0]["force"] is True
    assert observed[0]["retry_unknown"] is True
    assert observed[0]["actor_id"]


def test_memory_context_build(client, register_user, auth_headers):
    """V2 上下文构建：无会话时返回 4xx 或明确空结果，不得 500。"""
    token, ws, _, _ = register_user()
    r = client.post(
        "/api/v1/memory/context/build",
        headers=auth_headers(token, ws),
        json={"query": "学习目标", "workspace_id": ws},
    )
    assert r.status_code in (200, 400, 404, 422), r.text


def test_memory_drafts_batch_decision_http(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    assert client.put("/api/v1/memory/policy", headers=headers, json={"auto_confirm_all": False}).status_code == 200
    draft_ids = []
    for title in ("batch draft 1", "batch draft 2"):
        r = client.post(
            "/api/v1/memory/drafts",
            headers=headers,
            json={
                "operation": "CREATE",
                "memory_type": "learning_preference",
                "title": title,
                "content": f"{title} content",
            },
        )
        assert r.status_code == 201, r.text
        draft_ids.append(r.json()["id"])

    # Missing target rolls back atomically.
    r = client.post(
        "/api/v1/memory/drafts/batch-decision",
        headers=headers,
        json={"draft_ids": draft_ids + ["missing"], "decision": "commit", "reason": "user_confirmed"},
    )
    assert r.status_code == 404, r.text
    pending = client.get("/api/v1/memory/drafts?status=PENDING", headers=headers).json()
    assert {item["id"] for item in pending} >= set(draft_ids)

    # Batch commit all valid drafts.
    r = client.post(
        "/api/v1/memory/drafts/batch-decision",
        headers=headers,
        json={"draft_ids": draft_ids, "decision": "commit", "reason": "user_confirmed"},
    )
    assert r.status_code == 200, r.text
    assert r.json() == {"processed_count": 2, "decision": "commit"}
    remaining_pending = client.get("/api/v1/memory/drafts?status=PENDING", headers=headers).json()
    assert not (set(draft_ids) & {item["id"] for item in remaining_pending})

    # Batch reject another draft.
    r = client.post(
        "/api/v1/memory/drafts",
        headers=headers,
        json={
            "operation": "CREATE",
            "memory_type": "learning_preference",
            "title": "batch draft reject",
            "content": "to reject",
        },
    )
    assert r.status_code == 201, r.text
    reject_id = r.json()["id"]
    r = client.post(
        "/api/v1/memory/drafts/batch-decision",
        headers=headers,
        json={"draft_ids": [reject_id], "decision": "reject", "reason": "outdated"},
    )
    assert r.status_code == 200, r.text
    assert r.json() == {"processed_count": 1, "decision": "reject"}


def test_memory_batch_feedback_and_retract_http(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    assert client.put("/api/v1/memory/policy", headers=headers, json={"auto_confirm_all": False}).status_code == 200
    ids = []
    for title in ("pending mem 1", "pending mem 2"):
        r = client.post(
            "/api/v1/memory",
            headers=headers,
            json={"title": title, "content": title, "source": "ai_inferred"},
        )
        assert r.status_code in (200, 201), r.text
        assert r.json()["assertion_type"] == "inferred"
        ids.append(r.json()["id"])

    r = client.post(
        "/api/v1/memory/batch-feedback",
        headers=headers,
        json={"memory_ids": ids + ["missing"], "feedback_type": "correct"},
    )
    assert r.status_code == 404, r.text

    r = client.post(
        "/api/v1/memory/batch-feedback",
        headers=headers,
        json={"memory_ids": ids, "feedback_type": "correct"},
    )
    assert r.status_code == 200, r.text
    assert r.json() == {"processed_count": 2, "feedback_type": "correct"}
    for mid in ids:
        detail = client.get(f"/api/v1/memory/{mid}", headers=headers)
        assert detail.status_code == 200, detail.text
        assert detail.json()["assertion_type"] == "explicit"
        assert detail.json()["lifecycle_status"] == "active"

    r = client.post(
        "/api/v1/memory/batch-retract",
        headers=headers,
        json={"memory_ids": ids, "reason": "user_says_incorrect"},
    )
    assert r.status_code == 200, r.text
    assert r.json() == {"processed_count": 2}
    for mid in ids:
        detail = client.get(f"/api/v1/memory/{mid}", headers=headers)
        assert detail.status_code == 200, detail.text
        assert detail.json()["lifecycle_status"] == "retracted"


def test_memory_correct_feedback_promotes_inferred_and_clears_disputed_http(
    client, register_user, auth_headers
):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    assert client.put("/api/v1/memory/policy", headers=headers, json={"auto_confirm_all": False}).status_code == 200

    created = client.post(
        "/api/v1/memory",
        headers=headers,
        json={"title": "inferred preference", "content": "Likes morning study", "source": "ai_inferred"},
    )
    assert created.status_code in (200, 201), created.text
    memory_id = created.json()["id"]
    assert created.json()["assertion_type"] == "inferred"

    # Mark wrong -> disputed, then confirm correct -> explicit + active
    wrong = client.post(
        f"/api/v1/memory/{memory_id}/feedback",
        headers=headers,
        json={"feedback_type": "wrong", "payload": {}},
    )
    assert wrong.status_code == 200, wrong.text
    disputed = client.get(f"/api/v1/memory/{memory_id}", headers=headers)
    assert disputed.json()["lifecycle_status"] == "disputed"

    confirm = client.post(
        f"/api/v1/memory/{memory_id}/feedback",
        headers=headers,
        json={"feedback_type": "correct", "payload": {}},
    )
    assert confirm.status_code == 200, confirm.text
    confirmed = client.get(f"/api/v1/memory/{memory_id}", headers=headers)
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["assertion_type"] == "explicit"
    assert confirmed.json()["lifecycle_status"] == "active"

    # Replacing an inferred memory via wrong+replacement also promotes to explicit + active
    inferred_two = client.post(
        "/api/v1/memory",
        headers=headers,
        json={"title": "inferred city", "content": "Lives in Hangzhou", "source": "ai_inferred"},
    )
    assert inferred_two.status_code in (200, 201), inferred_two.text
    second_id = inferred_two.json()["id"]
    replaced = client.post(
        f"/api/v1/memory/{second_id}/feedback",
        headers=headers,
        json={
            "feedback_type": "wrong",
            "payload": {
                "replacement_title": "confirmed city",
                "replacement_content": "Lives in Shanghai",
            },
        },
    )
    assert replaced.status_code == 200, replaced.text
    after_replace = client.get(f"/api/v1/memory/{second_id}", headers=headers)
    assert after_replace.status_code == 200, after_replace.text
    assert after_replace.json()["assertion_type"] == "explicit"
    assert after_replace.json()["lifecycle_status"] == "active"
    from sqlalchemy import select
    from app.core.database import SessionLocal
    from app.domain.memory_event_models import MemoryDecision
    from app.domain.models import MemoryEvidence, MemoryRecord
    with SessionLocal() as db:
        for key, fields in [(memory_id, {"content"}), (second_id, {"content", "title"})]:
            record = db.get(MemoryRecord, key)
            decision = db.scalar(select(MemoryDecision).where(MemoryDecision.record_id == key,
                MemoryDecision.revision == record.revision, MemoryDecision.lifecycle == "active"))
            assert decision.decision_by == "human" and decision.decision == "ACCEPT"
            assert set(decision.attributes["action"]["edited_fields"]) == fields
            assert decision.attributes["action"]["original_version"] == 1
            evidence = db.scalar(select(MemoryEvidence).where(MemoryEvidence.id.in_(record.evidence_ids),
                MemoryEvidence.source_kind == "user_memory_edit"))
            assert evidence.authorship == "user" and evidence.content_hash == record.content_hash


def test_feedback_never_turns_a_project_limit_into_a_workspace_share(client, register_user, auth_headers):
    from sqlalchemy import select
    from app.core.database import SessionLocal
    from app.domain.models import ChatSession, MemoryRecord, Project, Workspace
    from app.domain.memory_event_models import MemoryScopeContext, MemorySearchDocument
    from app.services.memory_governance import Owner, read_fence
    from app.services.memory_retrieval import MemoryHybridRetriever
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    assert client.put("/api/v1/memory/policy", headers=headers, json={"workspace_enabled": True}).status_code == 200
    with SessionLocal() as db:
        workspace = db.get(Workspace, ws)
        actor, tenant = workspace.owner_user_id, workspace.tenant_id
        project = Project(workspace_id=ws, title="restricted")
        db.add(project)
        db.flush()
        session = ChatSession(workspace_id=ws, title="private", project_id=project.id, memory_enabled=True)
        db.add(session)
        db.commit()
        pid, sid = project.id, session.id
    created = client.post("/api/v1/memory", headers=headers, json={"title": "课题", "content": "我的课题名称是日晷。",
                           "namespace": "session", "session_id": sid})
    assert created.status_code in (200, 201), created.text
    key = created.json()["id"]
    owner = Owner(tenant, ws, actor)
    with SessionLocal() as db:
        before = read_fence(db, owner, sid)
    path = f"/api/v1/memory/{key}/feedback"
    invalid = client.post(path, headers=headers, json={"feedback_type": "project_only", "payload": {"project_id": "other"}})
    assert invalid.status_code == 422
    for kind in ["project_only", "deny_child", "durable"]:
        response = client.post(path, headers=headers, json={"feedback_type": kind})
        assert response.status_code == 200, response.text
    with SessionLocal() as db:
        assert before and read_fence(db, owner, sid) != before
        record = db.get(MemoryRecord, key)
        doc = db.scalar(select(MemorySearchDocument).where(MemorySearchDocument.target_id == key))
        assert record.project_id == doc.project_id == pid and record.decay_policy == "NONE"
        assert record.subject_user_id == doc.subject_user_id == actor
        def recall(who=actor, agent="main_agent", project_id=pid):
            scope = MemoryScopeContext(tenant, who, ws, project_id=project_id, conversation_id=sid, agent_id=agent)
            return [c.target_id for c in MemoryHybridRetriever(db).search(scope, "我的课题名称是什么？").candidates]
        assert key in recall()
        assert key not in recall("someone-else") and key not in recall(agent="child")
        assert key not in recall(project_id="unrelated")


def test_memory_policy_auto_confirm_all_http(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)

    initial = client.get("/api/v1/memory/policy", headers=headers)
    assert initial.status_code == 200, initial.text
    assert initial.json()["auto_confirm_all"] is True

    enabled = client.put(
        "/api/v1/memory/policy",
        headers=headers,
        json={"workspace_enabled": True, "auto_confirm_all": True},
    )
    assert enabled.status_code == 200, enabled.text
    assert enabled.json()["auto_confirm_all"] is True

    # A policy decision must not manufacture a human endorsement.
    draft = client.post(
        "/api/v1/memory/drafts",
        headers=headers,
        json={
            "operation": "CREATE",
            "memory_type": "learning_preference",
            "title": "Prefers concise summaries",
            "content": "Prefers concise summaries.",
            "confidence": 0.3,
            "auto_commit": False,
        },
    )
    assert draft.status_code in (200, 201), draft.text
    draft_body = draft.json()
    assert draft_body["status"] == "COMMITTED"
    assert draft_body["result_memory_id"]
    committed_mem = client.get(
        f"/api/v1/memory/{draft_body['result_memory_id']}", headers=headers
    )
    assert committed_mem.status_code == 200, committed_mem.text
    assert committed_mem.json()["assertion_type"] == "inferred"
    assert committed_mem.json()["structured_payload"]["governance"]["decision_by"] == "policy"
    assert committed_mem.json()["lifecycle_status"] == "active"

    # Inference stays separate from explicit statements even in automatic mode.
    inferred = client.post(
        "/api/v1/memory",
        headers=headers,
        json={"title": "Inferred note", "content": "Studies at night", "source": "ai_inferred"},
    )
    assert inferred.status_code in (200, 201), inferred.text
    assert inferred.json()["assertion_type"] == "inferred"
    assert inferred.json()["lifecycle_status"] == "active"

    # Disabling auto_confirm_all restores default pending/inferred behavior
    disabled = client.put(
        "/api/v1/memory/policy",
        headers=headers,
        json={"auto_confirm_all": False},
    )
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["auto_confirm_all"] is False

    pending_draft = client.post(
        "/api/v1/memory/drafts",
        headers=headers,
        json={
            "operation": "CREATE",
            "memory_type": "learning_preference",
            "title": "Needs review",
            "content": "Needs review.",
            "confidence": 0.3,
            "auto_commit": False,
        },
    )
    assert pending_draft.status_code in (200, 201), pending_draft.text
    assert pending_draft.json()["status"] == "PENDING"

    inferred_again = client.post(
        "/api/v1/memory",
        headers=headers,
        json={"title": "Still inferred", "content": "Unconfirmed", "source": "ai_inferred"},
    )
    assert inferred_again.status_code in (200, 201), inferred_again.text
    assert inferred_again.json()["assertion_type"] == "inferred"
