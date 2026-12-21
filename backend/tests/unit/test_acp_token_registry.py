from app.services.acp.internal_mcp import ACPInternalMCPTokenRegistry


def test_agent_and_session_revocation_keep_other_scopes_alive():
    registry = ACPInternalMCPTokenRegistry()

    def issue(workspace, agent, session):
        return registry.issue(
            workspace_id=workspace, chat_session_id=session, agent_id=agent,
            actor_id="actor", tenant_id="tenant", permissions=frozenset({"workspace.read"}),
        )

    target = issue("workspace", "agent", "chat")
    same_agent_other_session = issue("workspace", "agent", "other-chat")
    other_agent = issue("workspace", "other-agent", "third-chat")
    other_workspace = issue("other-workspace", "agent", "chat")
    assert registry.resolve(target) is not None
    registry.revoke_session("chat", workspace_id="workspace")
    assert registry.resolve(target) is None
    assert registry.resolve(same_agent_other_session) is not None
    assert registry.resolve(other_workspace) is not None
    registry.revoke_agent("workspace", "agent")
    assert registry.resolve(same_agent_other_session) is None
    assert registry.resolve(other_agent) is not None
    assert registry.resolve(other_workspace) is not None
    registry.revoke(other_agent)
    assert registry.resolve(other_agent) is None
    registry.revoke_all()
    assert registry.resolve(other_workspace) is None
