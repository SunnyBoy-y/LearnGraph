from types import SimpleNamespace as NS
from unittest.mock import MagicMock

import pytest

from app.services import chat_service_factory as factory


@pytest.fixture(autouse=True)
def writer_scope_boundary(monkeypatch):
    # This suite owns runtime selection; ORM ordering has independent real-DB
    # coverage and is a collaborator at this factory boundary.
    monkeypatch.setattr(factory, 'bind_workspace_writer_scope', MagicMock())


@pytest.mark.parametrize(('profile','native'), [('personal_desktop',True),('personal_desktop',False),('self_hosted_team',False)])
def test_native_factory_never_constructs_a_container(monkeypatch, profile, native):
    monkeypatch.setattr('app.services.desktop_shell.is_native_host',lambda _:native)
    authorization = MagicMock()
    authorization.workspace_permissions.return_value = {"workspace.manage"}
    monkeypatch.setattr(factory, "AuthorizationService", MagicMock(return_value=authorization))
    for name in ("MemoryService", "MCPAndSkillService", "SessionRetrievalService"):
        monkeypatch.setattr(factory, name, MagicMock())
    for name in ("image_search_provider_for_workspace", "memory_provider_for_workspace",
                 "image_provider_for_workspace", "fetch_provider_for_workspace", "search_provider_for_workspace"):
        monkeypatch.setattr(factory, name, MagicMock(return_value=None))
    container = MagicMock()
    monkeypatch.setattr(factory, "SandboxAgentWorkspaceService", container)
    monkeypatch.setattr(factory, "AgentToolRuntime", lambda **kw: NS(**kw))
    context = NS(workspace_id="admin-workspace", workspace=object(), permissions={"workspace.manage"},
                 principal=NS(user_id="bootstrap-admin"))
    settings = NS(deployment_profile=profile, memory_root="unused", sandbox_agent_enabled=True)
    runtime = factory.build_agent_tool_runtime(NS(info={}), context, settings)
    if native:
        container.assert_not_called()
        assert runtime.sandbox is None
    else:
        container.assert_called_once()
        assert runtime.sandbox is container.return_value


@pytest.mark.parametrize("session_id", ["native-login", "agent-tool-worker"])
def test_tool_worker_preserves_its_callers_identity(monkeypatch, session_id):
    workspace = NS(id="admin-workspace", tenant_id="local-tenant")
    user = NS(id="bootstrap-admin", tenant_id="local-tenant", status="active", username="desktop-owner",
              display_name="LearnGraph", is_system_admin=True, must_change_password=False)
    db = MagicMock()
    db.scalar.side_effect = [workspace, user]
    monkeypatch.setattr(factory, "build_agent_tool_runtime", lambda db, context, settings, **kw: context)
    kwargs = {} if session_id == "agent-tool-worker" else {"session_id": session_id}
    context = factory.build_agent_tool_worker_runtime(
        db, workspace_id=workspace.id, actor_id=user.id, tenant_id=user.tenant_id,
        permissions=frozenset({"workspace.manage"}), settings=NS(), **kwargs,
    )
    assert context.principal.session_id == session_id
