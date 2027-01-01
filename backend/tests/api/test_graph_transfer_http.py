from copy import deepcopy

import pytest
from sqlalchemy import func, select


def archive():
    return {
        "format": "learngraph", "version": 1,
        "graphs": [{
            "title": "操作系统学习", "workspace_id": "untrusted-workspace",
            "status": "published", "goal_id": "untrusted-goal",
            "nodes": [
                {"id": "root", "label": "操作系统", "node_type": "root", "mastery_stars": 5},
                {"id": "process", "label": "进程", "description": "进程与线程",
                 "target_weight": 70, "teaching_strategy": "通过调度实验学习\n"},
            ],
            "edges": [{"source_node_id": "root", "target_node_id": "process", "relation": "contains"}],
        }],
    }


def test_import_roundtrip_remaps_ids_resets_evidence_and_can_publish(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    response = client.post("/api/v1/graphs/import", headers=headers, json=archive())
    assert response.status_code == 201, response.text
    summary = response.json()[0]
    graph = client.get(f"/api/v1/graphs/{summary['id']}", headers=headers).json()
    assert graph["status"] == "candidate"
    assert graph["workspace_id"] == ws
    assert graph["goal_id"] != "untrusted-goal"
    assert {n["id"] for n in graph["nodes"]}.isdisjoint({"root", "process"})
    nodes = {n["label"]: n for n in graph["nodes"]}
    assert nodes["进程"]["teaching_strategy"] == "通过调度实验学习\n"
    assert nodes["进程"]["target_weight"] == 70
    assert all(n["mastery_stars"] == 0 and n["evidence_state"] == "none" for n in graph["nodes"])
    assert graph["edges"][0]["source_node_id"] == nodes["操作系统"]["id"]
    assert graph["edges"][0]["target_node_id"] == nodes["进程"]["id"]
    # Exported GraphView data from old versions is also safe when normalized by the client.
    again = client.post("/api/v1/graphs/import", headers=headers, json={"graphs": [graph]}).json()[0]
    assert again["id"] != graph["id"]
    assert again["goal_id"] != graph["goal_id"]
    publish = client.post(f"/api/v1/goals/{graph['goal_id']}/publish", headers=headers, json={
        "graph_id": graph["id"], "expected_revision": 1,
    })
    assert publish.status_code == 200, publish.text
    assert publish.json()["status"] == "published"
    revisions = client.get(f"/api/v1/graphs/{graph['id']}/revisions", headers=headers).json()
    assert revisions[0]["change_type"] == "graph_import"


@pytest.mark.parametrize("invalid", ["duplicate", "dangling", "self", "empty", "weight", "version"])
def test_invalid_batch_writes_nothing(client, register_user, auth_headers, invalid):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    payload = archive()
    payload["graphs"].append(deepcopy(payload["graphs"][0]))
    bad = payload["graphs"][1]
    if invalid == "duplicate": bad["nodes"][1]["id"] = "root"
    if invalid == "dangling": bad["edges"][0]["target_node_id"] = "missing"
    if invalid == "self": bad["edges"][0]["target_node_id"] = "root"
    if invalid == "empty": bad["nodes"] = []
    if invalid == "weight": bad["nodes"][0]["target_weight"] = True
    if invalid == "version": payload["version"] = 2
    result = client.post("/api/v1/graphs/import", headers=headers, json=payload)
    assert result.status_code == 422, result.text
    assert client.get("/api/v1/graphs", headers=headers).json() == []
    assert client.get("/api/v1/goals", headers=headers).json() == []


def test_import_is_workspace_scoped_and_requires_auth(client, register_user, auth_headers):
    assert client.post("/api/v1/graphs/import", json=archive()).status_code == 401
    token, ws, _, _ = register_user()
    other_token, other_ws, _, _ = register_user()
    assert client.post("/api/v1/graphs/import", headers=auth_headers(token, other_ws), json=archive()).status_code == 403
    graph = client.post("/api/v1/graphs/import", headers=auth_headers(token, ws), json=archive()).json()[0]
    assert client.get(f"/api/v1/graphs/{graph['id']}", headers=auth_headers(other_token, other_ws)).status_code == 404


def test_batch_reusing_source_ids_keeps_graphs_independent(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    payload = archive()
    payload["graphs"] *= 2
    result = client.post("/api/v1/graphs/import", headers=headers, json=payload)
    assert result.status_code == 201, result.text
    first, second = [client.get(f"/api/v1/graphs/{item['id']}", headers=headers).json() for item in result.json()]
    assert first["goal_id"] != second["goal_id"]
    first_ids = {node["id"] for node in first["nodes"]}
    second_ids = {node["id"] for node in second["nodes"]}
    assert first_ids.isdisjoint(second_ids)
    for graph in (first, second):
        assert all(node["graph_id"] == graph["id"] for node in graph["nodes"])
        assert all(edge["graph_id"] == graph["id"] for edge in graph["edges"])


def test_batch_rolls_back_on_storage_failure(client, register_user, monkeypatch):
    from app.core.database import SessionLocal
    from app.domain.models import Goal, Graph, GraphNode, GraphEdge, GraphRevision
    from app.domain.schemas.graph_transfer import GraphArchive
    from app.repositories.audit import AuditRepository
    from app.services.graph_transfer import import_graphs

    _, ws, _, _ = register_user()
    payload = archive()
    payload["graphs"] *= 2
    original = AuditRepository.record
    calls = 0

    def fail_second(self, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise RuntimeError("simulated storage failure")
        return original(self, **kwargs)

    monkeypatch.setattr(AuditRepository, "record", fail_second)
    with SessionLocal() as db:
        with pytest.raises(RuntimeError, match="storage failure"):
            import_graphs(db, ws, "test-actor", GraphArchive.model_validate(payload))
        for model in (Goal, Graph, GraphNode, GraphEdge, GraphRevision):
            assert db.scalar(select(func.count()).select_from(model).where(model.workspace_id == ws)) == 0
