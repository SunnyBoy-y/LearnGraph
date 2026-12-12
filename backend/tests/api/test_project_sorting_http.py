from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import text

from app.core.database import SessionLocal, engine
from app.core.migrations import _project_sorting_and_activity
from app.domain.models import ChatSession, Goal, Graph, GraphNode, Message, Project


def test_project_pages_filter_permissions_before_offset(client, register_user, auth_headers, monkeypatch):
    from app.services.authorization import AuthorizationService

    token, workspace, *_ = register_user("projpages")
    headers = auth_headers(token, workspace)
    with SessionLocal() as db:
        db.add_all([Project(id=f"paged-{index}", workspace_id=workspace, title=f"Page {index:02}") for index in range(13)])
        db.commit()

    original = AuthorizationService.can_access_resource

    def allowed(self, target_workspace, resource_type, resource_id, permission):
        if resource_type == "project" and resource_id in {"paged-1", "paged-3"}:
            return False
        return original(self, target_workspace, resource_type, resource_id, permission)

    monkeypatch.setattr(AuthorizationService, "can_access_resource", allowed)
    pages = []
    for offset in (0, 5, 10, 15):
        response = client.get(f"/api/v1/projects?sort=title_asc&limit=5&offset={offset}", headers=headers)
        assert response.status_code == 200, response.text
        pages.append([item["id"] for item in response.json()])
    assert [len(page) for page in pages] == [5, 5, 1, 0]
    assert [item for page in pages for item in page] == [f"paged-{index}" for index in range(13) if index not in {1, 3}]
    assert client.get("/api/v1/projects/summary", headers=headers).json() == {"active": 11}
    assert client.get("/api/v1/projects/paged-12", headers=headers).json()["id"] == "paged-12"
    assert client.get("/api/v1/projects/paged-1", headers=headers).status_code == 404
    assert client.get("/api/v1/projects/missing", headers=headers).status_code == 404
    for query in ("limit=0", "limit=101", "offset=-1"):
        assert client.get(f"/api/v1/projects?{query}", headers=headers).status_code == 422


def test_project_sorting_modes_pinning_and_reorder(client, register_user, auth_headers):
    token, workspace, *_ = register_user("projsort")
    headers = auth_headers(token, workspace)

    t0 = datetime(2026, 11, 1, 10, 0, tzinfo=timezone.utc)
    with SessionLocal() as db:
        db.add_all([
            Project(
                id="p-old",
                workspace_id=workspace,
                title="Beta Project",
                created_at=t0,
                updated_at=t0,
                last_activity_at=t0 + timedelta(hours=5),
            ),
            Project(
                id="p-mid",
                workspace_id=workspace,
                title="alpha project",
                created_at=t0 + timedelta(hours=1),
                updated_at=t0 + timedelta(hours=1),
                last_activity_at=t0 + timedelta(hours=2),
            ),
            Project(
                id="p-new",
                workspace_id=workspace,
                title="Gamma Project",
                created_at=t0 + timedelta(hours=2),
                updated_at=t0 + timedelta(hours=2),
                last_activity_at=t0 + timedelta(hours=3),
            ),
            Project(
                id="p-archived",
                workspace_id=workspace,
                title="Archived Project",
                status="archived",
                created_at=t0 + timedelta(hours=10),
                updated_at=t0 + timedelta(hours=10),
                last_activity_at=t0 + timedelta(hours=10),
            ),
        ])
        db.commit()

    # Default (recent_activity): excludes archived, orders by last_activity_at DESC
    res = client.get("/api/v1/projects", headers=headers)
    assert res.status_code == 200, res.text
    assert [item["id"] for item in res.json()] == ["p-old", "p-new", "p-mid"]

    # Sort by created_desc
    res_cd = client.get("/api/v1/projects?sort=created_desc", headers=headers)
    assert res_cd.status_code == 200
    assert [item["id"] for item in res_cd.json()] == ["p-new", "p-mid", "p-old"]

    # Sort by created_asc
    res_ca = client.get("/api/v1/projects?sort=created_asc", headers=headers)
    assert res_ca.status_code == 200
    assert [item["id"] for item in res_ca.json()] == ["p-old", "p-mid", "p-new"]

    # Sort by title_asc (case-insensitive)
    res_ta = client.get("/api/v1/projects?sort=title_asc", headers=headers)
    assert res_ta.status_code == 200
    assert [item["id"] for item in res_ta.json()] == ["p-mid", "p-old", "p-new"]

    # Pin p-mid and p-new, then reorder pinned projects
    r1 = client.patch("/api/v1/projects/p-mid", json={"is_pinned": True}, headers=headers)
    assert r1.status_code == 200 and r1.json()["is_pinned"] is True
    r2 = client.patch("/api/v1/projects/p-new", json={"is_pinned": True}, headers=headers)
    assert r2.status_code == 200 and r2.json()["is_pinned"] is True

    res_pinned = client.get("/api/v1/projects", headers=headers)
    assert [item["id"] for item in res_pinned.json()] == ["p-mid", "p-new", "p-old"]

    reordered = client.put(
        "/api/v1/projects/pinned-order",
        json={"project_ids": ["p-new", "p-mid"]},
        headers=headers,
    )
    assert reordered.status_code == 200
    assert [item["id"] for item in reordered.json()] == ["p-new", "p-mid", "p-old"]

    # Unpin p-new resets it to regular list
    unpin = client.patch("/api/v1/projects/p-new", json={"is_pinned": False}, headers=headers)
    assert unpin.status_code == 200 and unpin.json()["is_pinned"] is False
    res_after_unpin = client.get("/api/v1/projects", headers=headers)
    assert [item["id"] for item in res_after_unpin.json()] == ["p-mid", "p-old", "p-new"]

    # Creating a new project puts it at the top of unpinned projects
    created = client.post("/api/v1/projects", json={"title": "Fresh Project"}, headers=headers)
    assert created.status_code == 201
    assert created.json()["last_activity_at"] is not None
    res_after_create = client.get("/api/v1/projects", headers=headers)
    assert [item["id"] for item in res_after_create.json()] == ["p-mid", created.json()["id"], "p-old", "p-new"]

    # include_archived=true returns archived project too
    with_arch = client.get("/api/v1/projects?include_archived=true", headers=headers)
    assert any(item["id"] == "p-archived" for item in with_arch.json())


def test_project_activity_touchpoints_and_non_touchpoints(client, register_user, auth_headers):
    token, workspace, *_ = register_user("projact")
    headers = auth_headers(token, workspace)

    t0 = datetime(2026, 11, 1, 10, 0, tzinfo=timezone.utc)
    with SessionLocal() as db:
        goal = Goal(id="g-1", workspace_id=workspace, title="Goal 1", raw_prompt="Learn X", status="confirmed")
        graph = Graph(id="gr-1", workspace_id=workspace, goal_id="g-1", title="Graph 1", status="draft", revision=1)
        node = GraphNode(id="nd-1", workspace_id=workspace, graph_id="gr-1", label="Node 1", description="Old")
        p1 = Project(id="p-1", workspace_id=workspace, title="Proj 1", created_at=t0, last_activity_at=t0)
        p2 = Project(
            id="p-2",
            workspace_id=workspace,
            title="Proj 2",
            primary_graph_id="gr-1",
            primary_goal_id="g-1",
            created_at=t0,
            last_activity_at=t0 + timedelta(minutes=1),
        )
        db.add_all([goal, graph, node, p1, p2])
        db.commit()

    # 1. Opening an existing learning folder does NOT bump last_activity_at
    open_res = client.post("/api/v1/graphs/gr-1/learning-folder", headers=headers)
    assert open_res.status_code == 200
    assert open_res.json()["id"] == "p-2"
    with SessionLocal() as db:
        assert db.get(Project, "p-2").last_activity_at.replace(tzinfo=timezone.utc) == t0 + timedelta(minutes=1)

    # 2. Creating a session in p-1 bumps p-1 above p-2
    sess_res = client.post("/api/v1/sessions", json={"title": "Chat in p1", "project_id": "p-1"}, headers=headers)
    assert sess_res.status_code == 201
    order_1 = [p["id"] for p in client.get("/api/v1/projects", headers=headers).json()]
    assert order_1 == ["p-1", "p-2"]

    # 3. Editing a graph node in gr-1 bumps p-2 above p-1
    node_res = client.patch(
        "/api/v1/graphs/gr-1/nodes/nd-1",
        json={"description": "Updated description", "expected_revision": 1},
        headers=headers,
    )
    assert node_res.status_code == 200
    order_2 = [p["id"] for p in client.get("/api/v1/projects", headers=headers).json()]
    assert order_2 == ["p-2", "p-1"]

    # 4. Updating goal planning in g-1 keeps/updates p-2 activity
    goal_res = client.patch(
        "/api/v1/goals/g-1/planning",
        json={"target_weight": 80},
        headers=headers,
    )
    assert goal_res.status_code == 200

    # 5. Uploading a file and attaching to p-1 bumps p-1 above p-2
    upload_res = client.post(
        "/api/v1/files",
        files={"file": ("notes.txt", b"hello world", "text/plain")},
        headers=headers,
    )
    assert upload_res.status_code == 201
    file_id = upload_res.json()["id"]
    ref_res = client.post(
        f"/api/v1/files/{file_id}/references",
        json={"target_type": "project", "target_id": "p-1", "relation": "reference"},
        headers=headers,
    )
    assert ref_res.status_code == 201
    order_3 = [p["id"] for p in client.get("/api/v1/projects", headers=headers).json()]
    assert order_3 == ["p-1", "p-2"]


def test_project_last_activity_backfill_migration(register_user):
    _, workspace, *_ = register_user("projbackfill")
    t_created = datetime(2026, 10, 1, 8, 0, tzinfo=timezone.utc)
    t_msg = datetime(2026, 10, 5, 12, 0, tzinfo=timezone.utc)
    with SessionLocal() as db:
        p_msg = Project(id="bf-msg", workspace_id=workspace, title="Has Msg", created_at=t_created, last_activity_at=None)
        p_empty = Project(id="bf-empty", workspace_id=workspace, title="No Msg", created_at=t_created, last_activity_at=None)
        s1 = ChatSession(id="bf-s1", workspace_id=workspace, project_id="bf-msg", title="S1", created_at=t_created)
        m_user = Message(
            id="bf-m1",
            workspace_id=workspace,
            session_id="bf-s1",
            role="user",
            content="hi",
            status="completed",
            created_at=t_msg,
        )
        db.add_all([p_msg, p_empty, s1, m_user])
        db.commit()

    with engine.begin() as conn:
        _project_sorting_and_activity(conn)

    with SessionLocal() as db:
        bf_msg = db.get(Project, "bf-msg")
        bf_empty = db.get(Project, "bf-empty")
        assert bf_msg.last_activity_at.replace(tzinfo=timezone.utc) == t_msg
        assert bf_empty.last_activity_at.replace(tzinfo=timezone.utc) == t_created
