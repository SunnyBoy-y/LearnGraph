from __future__ import annotations

from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.deps import WorkspaceContext, workspace_context
from app.api.routers import chat as chat_router
from app.core.config import Settings, get_settings
from app.core.database import Base, get_db
from app.core.security import Principal
from app.domain import models as m
from app.services.chat import ChatService


def test_translate_selection_endpoint(monkeypatch):
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)

    with Session(engine, expire_on_commit=False) as db:
        workspace = m.Workspace(
            id="ws",
            tenant_id="tenant",
            owner_user_id="alice",
            name="test",
        )
        db.add(workspace)
        db.commit()

        principal = Principal(
            user_id="alice",
            username="alice",
            tenant_id="tenant",
            session_id="auth",
            display_name="Test",
            is_system_admin=False,
            must_change_password=False,
        )
        context = WorkspaceContext(
            principal=principal,
            workspace=workspace,
            permissions=frozenset({"workspace.read", "workspace.write"}),
        )
        settings = Settings(memory_read_mode="legacy")

        provider = SimpleNamespace(
            provider_id="stub-provider",
            model_id="stub-model",
            available=True,
            remote_capability=True,
            max_output_tokens=1024,
            last_usage={"input_tokens": 12, "output_tokens": 4},
            stream_answer=lambda prompt: ["瓶颈"],
        )

        class StubBilling:
            recorded = []

            def record_usage(self, quote, **kwargs):
                self.recorded.append((quote, kwargs))

        stub_service = ChatService(
            db,
            "ws",
            "alice",
            provider,
            tenant_id="tenant",
            settings=settings,
        )
        stub_service.billing = StubBilling()
        monkeypatch.setattr(
            stub_service,
            "_preflight_model_call",
            lambda *a, **kw: SimpleNamespace(feature="chat_selection_translate"),
        )
        monkeypatch.setattr(chat_router, "service", lambda *a, **kw: stub_service)

        app = FastAPI()
        app.include_router(chat_router.router)
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[workspace_context] = lambda: context
        app.dependency_overrides[get_settings] = lambda: settings

        client = TestClient(app)
        resp = client.post(
            "/sessions/translate-selection",
            json={
                "text": "bottleneck",
                "prefix": "vocabulary is the biggest ",
                "suffix": ": if you don't recognize",
            },
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["translated_text"] == "瓶颈"
        assert data["provider_id"] == "stub-provider"
        assert data["model_id"] == "stub-model"
        assert len(stub_service.billing.recorded) == 1
