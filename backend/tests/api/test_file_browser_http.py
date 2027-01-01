from app.core.database import SessionLocal
from app.domain.models import FileRecord


def test_library_page_http_contract_filters_and_counts(client, register_user, auth_headers):
    token, workspace, _, _ = register_user("library_page")
    headers = auth_headers(token, workspace)
    with SessionLocal() as db:
        db.add_all([FileRecord(workspace_id=workspace, original_name=f"notes-{i:03d}.txt", object_key=f"{workspace}/{i}",
            size_bytes=i + 1, sha256=f"{i:064x}", parse_capability="built_in") for i in range(105)])
        db.commit()
    response = client.get("/api/v1/files/library/page", headers=headers, params={"page": 2, "page_size": 20, "sort": "size-asc"})
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["total_count"] == data["counts"]["all"] == 105
    assert len(data["items"]) == 20 and data["items"][0]["size_bytes"] == 21
    assert data["origin_counts"]["learning"] == 105
    response = client.get("/api/v1/files/library/page", headers=headers, params={"q": "notes-104", "category": "document", "page": 99})
    assert response.status_code == 200, response.text
    assert response.json()["total_count"] == 1 and response.json()["page"] == 1
    assert client.get("/api/v1/files/library/page", headers=headers, params={"page_size": 201}).status_code == 422
    light = client.get("/api/v1/files/library/page", headers=headers, params={"page":2,"include_stats":False})
    assert light.status_code == 200, light.text
    assert light.json()["total_count"] == 105
    assert len(light.json()["items"]) == 20
    assert "counts" not in light.json()
    stats = client.get("/api/v1/files/library/stats", headers=headers)
    assert stats.status_code == 200, stats.text
    assert stats.json()["counts"]["all"] == 105
    assert stats.json()["total_bytes"] == sum(range(1,106))
