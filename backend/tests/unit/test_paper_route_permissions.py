"""Paper HTTP permissions exercise the real workspace dependency and RBAC tables."""
from datetime import datetime, timezone
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.deps import current_principal, get_db, get_settings, workspace_context
from app.api.routers import files, papers
from app.core.config import Settings
from app.core.errors import install_error_handlers
from app.core.security import Principal
from app.domain import migration_models  # Register maintenance-lock tables used by the real dependency.
from app.domain.models import Base, FileRecord, Membership, Organization, Permission, ResourceACL, Role, RolePermission, Workspace
from app.domain.schemas.papers import Paper, PaperSaveRequest, PaperSearchResponse
from app.providers.remote.papers import PaperSearchProvider
from app.services.authorization import ensure_permission_catalog
from app.services.document_parsers import ParsedChunk, ParsedDocument
from app.services.external_acquisition import PublicImageDownloadClient
from app.services.papers import PaperService


REFERENCE = {"provider": "arxiv", "paper_id": "2401.12345v1"}
CONSENT = {**REFERENCE, "authorized_domains": ["papers.example"]}
ROUTES = [
    ("POST", "/papers/search", {"query": "attention", "provider": "arxiv"}),
    ("POST", "/papers/read", CONSENT),
    ("POST", "/papers/save", REFERENCE),
    ("POST", "/papers/import", CONSENT),
    ("GET", "/papers/library", None),
    ("GET", "/papers/library/{source_id}/bibtex", None),
    ("GET", "/papers/library/{source_id}/citations", None),
    ("GET", "/papers/library/{source_id}/documents", None),
]


@pytest.fixture
def api(tmp_path, monkeypatch):
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    db = Session(engine)
    ensure_permission_catalog(db)
    organization = Organization(id="paper-org", tenant_id="tenant", owner_user_id="owner", name="Paper tests")
    workspace = Workspace(id="paper-tests", tenant_id="tenant", owner_user_id="owner", organization_id=organization.id,
                          workspace_kind="organization", name="Paper tests")
    db.add_all([organization, workspace])
    db.flush()
    for actor, keys in [("member", ["workspace.read", "workspace.write"]), ("viewer", ["workspace.read"])]:
        role = Role(id=f"role-{actor}", tenant_id="tenant", organization_id=organization.id, name=actor)
        db.add(role)
        db.flush()
        for key in keys:
            permission = db.scalar(select(Permission).where(Permission.key == key))
            db.add(RolePermission(role_id=role.id, permission_id=permission.id))
        db.add(Membership(tenant_id="tenant", organization_id=organization.id, user_id=actor, role_id=role.id))
    db.commit()
    settings = Settings(_env_file=None, storage_root=tmp_path / "storage", memory_root=tmp_path / "memory")
    paper = Paper(**REFERENCE, title="Public paper fixture", abstract="Abstract only", authors=["Example Researcher"],
        url="https://arxiv.org/abs/2401.12345v1", pdf_url="https://papers.example/paper.pdf", open_access=True,
        publication_type="preprint", evidence_kind="abstract", fetched_at=datetime.now(timezone.utc))
    provider = MagicMock()
    provider.resolve.return_value = paper
    source = PaperService(db, workspace.id, "owner", settings, provider=provider).save(PaperSaveRequest(**REFERENCE))
    writer, buffer = PdfWriter(), BytesIO()
    writer.add_blank_page(width=600, height=800)
    writer.write(buffer)
    payload = buffer.getvalue()
    download = MagicMock(return_value=SimpleNamespace(data=payload, final_url=paper.pdf_url))
    monkeypatch.setattr(PublicImageDownloadClient, "_download", download)
    monkeypatch.setattr(PaperSearchProvider, "resolve", lambda _self, _request: paper)
    monkeypatch.setattr(PaperSearchProvider, "search", lambda _self, request: PaperSearchResponse(query=request.query, provider=request.provider, results=[paper]))
    monkeypatch.setattr("app.services.papers._parse_pdf", lambda *_args, **_kwargs: ParsedDocument("fixture", "test", [ParsedChunk("page:1", "Bounded fixture excerpt")]))
    state = SimpleNamespace(principal=Principal("owner", "owner", "tenant", "test-session"), db=db, settings=settings,
                            source_id=source.id, payload=payload, download=download, workspace=workspace)
    app = FastAPI()
    app.include_router(papers.router, prefix="/api/v1")
    app.include_router(files.router, prefix="/api/v1")
    install_error_handlers(app)
    # Authentication identity is injected; workspace_context and its resource
    # and role checks are deliberately NOT replaced by a prebuilt context.
    app.dependency_overrides[current_principal] = lambda: state.principal
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_settings] = lambda: settings
    assert workspace_context not in app.dependency_overrides
    with TestClient(app) as client:
        yield client, state
    db.close()
    engine.dispose()


def test_permission_matrix_enumerates_every_paper_endpoint():
    actual = {(method, route.path) for route in papers.router.routes for method in route.methods if method in {"GET", "POST"}}
    assert actual == {(method, path) for method, path, _payload in ROUTES}


@pytest.mark.parametrize("actor", ["owner", "member", "viewer", "outsider", "foreign-tenant"])
@pytest.mark.parametrize("method,path,payload", ROUTES, ids=[f"{method} {path}" for method, path, _ in ROUTES])
def test_paper_routes_keep_the_real_workspace_permission_boundary(api, actor, method, path, payload):
    client, state = api
    state.principal = Principal(actor, actor, "other-tenant" if actor == "foreign-tenant" else "tenant", "test-session")
    response = client.request(method, "/api/v1" + path.format(source_id=state.source_id),
        headers={"X-Workspace-ID": state.workspace.id}, **({"json": payload} if payload is not None else {}))
    allowed = actor in {"owner", "member"} or (actor == "viewer" and method == "GET")
    assert response.status_code == (200 if allowed else 403), response.text
    if not allowed:
        assert response.json()["error"]["code"] == "workspace_forbidden"
        state.download.assert_not_called()
        assert state.db.scalar(select(func.count()).select_from(FileRecord)) == 0


def test_imported_pdf_is_served_by_the_existing_authenticated_range_endpoint(api):
    client, state = api
    headers = {"X-Workspace-ID": state.workspace.id}
    imported = client.post("/api/v1/papers/import", json=CONSENT, headers=headers)
    assert imported.status_code == 200, imported.text
    result = imported.json()
    assert result["source"]["metadata_json"]["page_read"] is False
    file_id = result["file"]["id"]
    response = client.get(f"/api/v1/files/{file_id}/content", headers={**headers, "Range": "bytes=0-99"})
    assert response.status_code == 206 and response.content == state.payload[:100]
    assert response.headers["content-range"] == f"bytes 0-99/{len(state.payload)}"
    assert response.headers["cache-control"] == "private, no-store"
    documents = client.get(f"/api/v1/papers/library/{state.source_id}/documents", headers=headers)
    assert documents.status_code == 200 and [item["file"]["id"] for item in documents.json()] == [file_id]


@pytest.mark.parametrize("restricted", ["source", "file"])
def test_resource_acl_remains_authoritative_for_document_list_and_reuse(api, restricted):
    client, state = api
    headers = {"X-Workspace-ID": state.workspace.id}
    imported = client.post("/api/v1/papers/import", json=CONSENT, headers=headers).json()
    state.db.add(ResourceACL(workspace_id=state.workspace.id, tenant_id="tenant", resource_type=restricted,
        resource_id=state.source_id if restricted == "source" else imported["file"]["id"], grantee_type="user", grantee_id="owner",
        permissions=["read", "write"], granted_by="owner"))
    state.db.commit()
    state.principal = Principal("member", "member", "tenant", "test-session")
    documents = client.get(f"/api/v1/papers/library/{state.source_id}/documents", headers=headers)
    if restricted == "source":
        assert documents.status_code == 404
    else:
        assert documents.status_code == 200 and documents.json() == []
        assert client.get(f'/api/v1/files/{imported["file"]["id"]}/content', headers=headers).status_code == 404
    assert client.post("/api/v1/papers/import", json=CONSENT, headers=headers).status_code == 404
    assert state.download.call_count == 1


def test_import_rejects_missing_authentication_and_arbitrary_url_input(api):
    client, state = api
    headers = {"X-Workspace-ID": state.workspace.id}
    response = client.post("/api/v1/papers/import", json={**CONSENT, "url": "http://127.0.0.1/private"}, headers=headers)
    assert response.status_code == 422
    client.app.dependency_overrides.pop(current_principal)
    assert client.post("/api/v1/papers/import", json=CONSENT, headers=headers).status_code == 401
    state.download.assert_not_called()
    assert state.db.scalar(select(func.count()).select_from(FileRecord)) == 0
