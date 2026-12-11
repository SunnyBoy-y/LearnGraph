"""Prompt-level progressive disclosure for Agent Skill packages.

Covers the three 2026-08 progressive-disclosure refinements:
1. LRU ordering — packages most recently announced via lg_skill_used sort
   before older / never-used ones (cold start falls back to install order).
2. Catalog-limit truncation notice — when more authorized packages exist than
   the catalog max, the injected text says how many were omitted so the model
   never mistakes the catalog for the full set.
3. last_used_at touch — lg_skill_used persists a purely informational LRU
   timestamp (never an authorization input).

Runs entirely against an in-memory scratch DB; no network, no ports.
"""

from __future__ import annotations

from datetime import timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.config import Settings
from app.core.database import Base
from app.core.security import Principal
from app.domain import models as m
from app.domain.extension_models import ExtensionPermissionGrant, SkillRecord
from app.domain.models import utc_now
from app.services.agent_runtime import AgentToolRuntime
from app.services.sandbox import SandboxAgentWorkspaceService
from app.services.mcp_skills import MCPAndSkillService, capability_query_tokens
from app.services.skill_package import (
    OFFICIAL_SKILLS,
    OFFICIAL_SKILL_SOURCE,
    official_skill_package_files,
    official_skill_spec,
)

WORKSPACE = "ws-skill-progressive"
ACTOR = "user-skill-progressive"
TENANT = "tenant-unit"


@pytest.fixture()
def db() -> Session:
    engine = create_engine(
        "sqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(engine)
    SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    with SessionLocal() as session:
        session.add(
            m.Workspace(
                id=WORKSPACE,
                tenant_id=TENANT,
                owner_user_id=ACTOR,
                name="progressive disclosure",
            )
        )
        session.commit()
        yield session
    engine.dispose()


def _settings(**overrides) -> Settings:
    return Settings(_env_file=None, **overrides)


def _add_package_skill(
    db: Session,
    skill_key: str,
    instructions: str,
    *,
    last_used_at=None,
    description: str | None = None,
    manifest_json: dict | None = None,
    is_official: bool = False,
) -> SkillRecord:
    skill = SkillRecord(
        id=f"sk-{skill_key}",
        workspace_id=WORKSPACE,
        skill_key=skill_key,
        name=skill_key,
        source=OFFICIAL_SKILL_SOURCE if is_official else "unit-test",
        version="1.0.0",
        generated_by="user_import",
        kind="agent_skill_package",
        package_format="skill_md_v1",
        origin_type="system" if is_official else "user_created",
        is_official=is_official,
        manifest_json=manifest_json
        if manifest_json is not None
        else {
            "description": description if description is not None else f"desc {skill_key}"
        },
        manifest_hash="0" * 64,
        instructions_markdown=instructions,
        required_tools=[],
        required_permissions=[],
        status="enabled",
        enabled=True,
        last_used_at=last_used_at,
    )
    db.add(skill)
    db.flush()
    return skill


def _grant(db: Session, skill: SkillRecord) -> None:
    db.add(
        ExtensionPermissionGrant(
            workspace_id=WORKSPACE,
            subject_type="skill",
            subject_id=skill.id,
            decision="always",
            status="active",
            permissions=[],
            authorization_hash=MCPAndSkillService._skill_authorization_hash(skill),
            decided_by=ACTOR,
            reason="unit-test",
        )
    )
    db.flush()


def _add_official_package_skill(db: Session, skill_key: str) -> SkillRecord:
    spec = official_skill_spec(skill_key)
    return _add_package_skill(
        db,
        spec.key,
        f"{spec.display_name} instructions",
        manifest_json={
            "description": spec.description,
            "category": spec.category,
            "capability_ids": list(spec.capability_ids),
            "keywords": list(spec.keywords),
            "trigger_phrases": list(spec.trigger_phrases),
            "negative_phrases": list(spec.negative_phrases),
            "precedence": spec.precedence,
            "required_tools": list(spec.required_tools),
        },
        is_official=True,
    )


def _service(db: Session, settings: Settings) -> MCPAndSkillService:
    principal = Principal(
        user_id=ACTOR,
        username="tester",
        tenant_id=TENANT,
        session_id="s1",
    )
    return MCPAndSkillService(
        db,
        WORKSPACE,
        ACTOR,
        settings,
        workspace=db.get(m.Workspace, WORKSPACE),
        principal=principal,
    )


def test_lru_orders_recently_used_first(db: Session) -> None:
    now = utc_now()
    _add_package_skill(db, "alpha", "alpha instructions")
    _add_package_skill(db, "bravo", "bravo instructions", last_used_at=now)
    _add_package_skill(db, "charlie", "charlie instructions", last_used_at=now - timedelta(hours=1))
    for skill in db.query(SkillRecord).all():
        _grant(db, skill)
    service = _service(db, _settings(skill_prompt_preload_bodies_enabled=True))
    text = service.agent_skill_package_instructions()
    for key in ("alpha", "bravo", "charlie"):
        assert f"### Skill: {key}" in text
    assert text.index("### Skill: bravo") < text.index("### Skill: charlie")
    assert text.index("### Skill: charlie") < text.index("### Skill: alpha")


def test_strict_disclosure_keeps_cold_skill_body_out_of_prompt(db: Session) -> None:
    skill = _add_package_skill(db, "alpha", "SECRET WORKFLOW BODY")
    _grant(db, skill)
    service = _service(db, _settings())

    text = service.agent_skill_package_instructions()

    assert "SECRET WORKFLOW BODY" not in text
    assert "- `alpha`" in text
    activated = service.agent_skill_package_instructions(
        activated_skill_keys={"alpha"}
    )
    assert "SECRET WORKFLOW BODY" in activated


def test_descriptionless_skill_does_not_leak_body_into_discovery(db: Session) -> None:
    skill = _add_package_skill(
        db,
        "alpha",
        "UNTRUSTED PROMPT INJECTION BODY",
        description="",
    )
    _grant(db, skill)
    service = _service(db, _settings())

    descriptor = service._skill_package_descriptor(skill)
    prompt = service.agent_skill_package_instructions()

    assert "UNTRUSTED PROMPT INJECTION BODY" not in descriptor["summary"]
    assert "UNTRUSTED PROMPT INJECTION BODY" not in prompt
    assert descriptor["summary"] == "alpha"


def test_package_activation_returns_full_skill_contract(db: Session) -> None:
    skill = _add_package_skill(db, "alpha", "FULL ACTIVATED WORKFLOW")
    _grant(db, skill)
    service = _service(db, _settings())

    result = service.activate_capabilities(["skill:alpha"])

    assert result["activated_capability_ids"] == ["skill:alpha"]
    assert result["loaded_skill_contracts"][0]["content"] == "FULL ACTIVATED WORKFLOW"


def test_capability_activate_schema_supports_family_only_and_bounds_ids() -> None:
    parameters = MCPAndSkillService._capability_activate_tool_definition()["function"][
        "parameters"
    ]

    assert parameters["properties"]["capability_ids"]["maxItems"] == 4
    assert {tuple(item["required"]) for item in parameters["anyOf"]} == {
        ("capability_ids",),
        ("families",),
    }


def test_stdio_capability_is_fail_closed_when_runner_disabled() -> None:
    capability = next(
        item
        for item in MCPAndSkillService.transport_capabilities(_settings())
        if item["transport"] == "stdio"
    )

    assert capability["available"] is False
    assert capability["supports_real_execution"] is False


def test_family_only_activation_is_accepted(db: Session) -> None:
    service = _service(db, _settings())

    result = service.activate_capabilities([], families=["builtin_extension"])

    assert result["activated_families"] == ["builtin_extension"]


def test_progressive_builtin_definitions_keep_core_and_load_selected(db: Session) -> None:
    service = _service(db, _settings())

    initial = service.agent_tool_definitions(
        capability_families=set(), activated_capabilities=set()
    )
    initial_names = {item["function"]["name"] for item in initial}
    assert "lg_graph_read" in initial_names
    assert "lg_usage_budget_create" not in initial_names

    loaded = service.agent_tool_definitions(
        capability_families=set(),
        activated_capabilities={"builtin:builtin.usage.budget.create"},
    )
    assert "lg_usage_budget_create" in {
        item["function"]["name"] for item in loaded
    }


def test_execute_rejects_tool_not_disclosed_for_round() -> None:
    runtime = AgentToolRuntime.__new__(AgentToolRuntime)

    _content, meta, _sources = runtime.execute(
        {
            "id": "call-1",
            "function": {"name": "get_current_time", "arguments": "{}"},
        },
        allowed_domains=[],
        chat_session_id="session-1",
        disclosed_tool_names={"lg_capability_search"},
    )

    assert meta["reason"] == "agent_tool_not_disclosed"


def test_isolated_catalog_search_and_activation_use_the_current_round(db, monkeypatch):
    import json

    from app.services.chat import ChatService

    settings = _settings()
    session_factory = sessionmaker(bind=db.get_bind())
    monkeypatch.setattr("app.core.database.SessionLocal", session_factory)

    def runtime(session):
        return AgentToolRuntime(
            workspace_id=WORKSPACE, actor_id=ACTOR, search_provider=None,
            extensions=_service(session, settings), sandbox=None,
            sandbox_authorized=False, settings=settings,
        )

    coordinator = runtime(db)
    service = ChatService(db, WORKSPACE, ACTOR, None, settings=settings,
                          agent_tool_runtime=coordinator, tool_worker_factory=runtime)
    baseline = service._agent_tool_definitions(True, False, capability_families=set())
    names = {tool["function"]["name"] for tool in baseline}
    target = "list_budget_policies"
    assert target not in names

    # Simulate a different round's catalog overwriting the coordinator's state.
    coordinator.extensions.runtime_tool_descriptors = []
    assert service._agent_tool_definitions(True, False, capability_families=set()) == baseline

    def invoke(name, arguments):
        call = {"id": "test-call", "function": {"name": name, "arguments": json.dumps(arguments)}}
        catalog = service._snapshot_runtime_tool_catalog(call)
        future, _ = service._begin_agent_tool_execution(
            call, [], "synthetic-session", assistant_message_id=None,
            assistant_version_id=None, source_message_id=None, disclosed_tool_names=names,
        )
        assert catalog is not None and future is not None
        assert catalog is not coordinator.extensions.runtime_tool_descriptors
        return future.result(timeout=10)

    output, _, _ = invoke("lg_capability_search", {"query": target, "family": "runtime", "limit": 1})
    assert f"runtime:{target}" in output
    _, meta, _ = invoke("lg_capability_activate", {"capability_ids": [f"runtime:{target}"]})
    assert meta["capability_activation"]["capability_ids"] == [f"runtime:{target}"]
    activated = service._agent_tool_definitions(True, False, capability_families=set(),
                                               activated_capabilities={f"runtime:{target}"})
    assert {tool["function"]["name"] for tool in activated} - names == {target}

    _, denied, _ = invoke("lg_capability_activate", {"capability_ids": ["runtime:not_in_this_catalog"]})
    assert denied["reason"] == "capability_not_authorized"
    assert service._snapshot_runtime_tool_catalog({"function": {"name": target}}) is None


def test_mcp_tool_level_activation_matches_only_selected_tool() -> None:
    server = SimpleNamespace(server_key="github")

    assert MCPAndSkillService._mcp_tool_activated(
        server, "create_issue", {"mcp:github:create_issue"}, set()
    )
    assert not MCPAndSkillService._mcp_tool_activated(
        server, "search_code", {"mcp:github:create_issue"}, set()
    )


def test_catalog_truncation_notice(db: Session) -> None:
    settings = _settings(
        skill_prompt_catalog_max_entries=2,
        skill_prompt_inline_char_limit=50,
    )
    for index in range(5):
        _add_package_skill(db, f"skill-{index}", "x" * 600)
    for skill in db.query(SkillRecord).all():
        _grant(db, skill)
    service = _service(db, settings)
    text = service.agent_skill_package_instructions()
    assert "### Skill catalog" in text
    # only the 2 newest (install order) appear; 3 are omitted with a notice
    assert text.count("- `skill-") == 2
    assert "3 more authorized skills exceed the catalog" in text


def test_announce_usage_touches_last_used_at(db: Session) -> None:
    settings = _settings(skill_prompt_inline_char_limit=50)
    _add_package_skill(db, "alpha", "x" * 600)
    _add_package_skill(db, "bravo", "x" * 600)
    for skill in db.query(SkillRecord).all():
        _grant(db, skill)
    service = _service(db, settings)
    # install order: alpha first
    text0 = service.agent_skill_package_instructions()
    assert text0.index("- `alpha`") < text0.index("- `bravo`")
    # announce bravo -> last_used_at persisted
    result = service.invoke_agent_function("lg_skill_used", {"skill_key": "bravo"})
    assert result["status"] == "succeeded"
    db.refresh(service._resolve_skill_by_key("bravo"))
    assert service._resolve_skill_by_key("bravo").last_used_at is not None
    # LRU now puts bravo first
    text1 = service.agent_skill_package_instructions()
    assert text1.index("- `bravo`") < text1.index("- `alpha`")


def test_official_package_files_exclude_generated_caches() -> None:
    for spec in OFFICIAL_SKILLS:
        files = official_skill_package_files(spec)
        assert files
        assert all("__pycache__" not in path for path in files)
        assert all(not path.endswith((".pyc", ".pyo")) for path in files)


def test_capability_query_tokens_split_cjk_and_ascii() -> None:
    assert capability_query_tokens("生成PPT") == ["生成", "ppt"]
    assert capability_query_tokens("做个 PPT") == ["做个", "ppt"]


def test_overlapping_ppt_skills_use_structured_routing(db: Session) -> None:
    for key in ("pptx-generation", "ppt-agent"):
        _grant(db, _add_official_package_skill(db, key))
    service = _service(db, _settings())

    normal = service.search_capabilities("生成PPT")
    high_design = service.search_capabilities("高端PPT美化")

    assert normal["results"][0]["descriptor"]["capability_id"] == "skill:pptx-generation"
    assert high_design["results"][0]["descriptor"]["capability_id"] == "skill:ppt-agent"


def test_overlapping_learning_skills_use_structured_routing(db: Session) -> None:
    for key in ("node-learning", "review-coach", "image-generation"):
        _grant(db, _add_official_package_skill(db, key))
    service = _service(db, _settings())

    review = service.search_capabilities("到期复习")
    exercise = service.search_capabilities("做个练习")
    image = service.search_capabilities("生成一张图")

    assert review["results"][0]["descriptor"]["capability_id"] == "skill:review-coach"
    assert exercise["results"][0]["descriptor"]["capability_id"] == "skill:node-learning"
    assert image["results"][0]["descriptor"]["capability_id"] == "skill:image-generation"


@pytest.fixture()
def catalog_runtime(db: Session) -> AgentToolRuntime:
    settings = _settings()
    provider = SimpleNamespace(
        available=True, remote_capability=True, image_search=lambda: None,
    )
    runtime = AgentToolRuntime(
        workspace_id=WORKSPACE,
        actor_id=ACTOR,
        search_provider=provider,
        extensions=_service(db, settings),
        sandbox=SimpleNamespace(
            agent_tool_definitions=SandboxAgentWorkspaceService.agent_tool_definitions,
        ),
        sandbox_authorized=True,
        settings=settings,
        can_manage_providers=True,
        image_provider=provider,
        fetch_provider=provider,
        image_search_provider=provider,
    )
    runtime.definitions(
        agent_mode_enabled=True, web_search_enabled=True,
        capability_families=set(), activated_capabilities=set(),
    )
    return runtime


@pytest.mark.parametrize(("query", "expected"), [
    ("删除临时文件", "sandbox_delete_file"),
    ("取消子任务", "sandbox_subagent_cancel"),
    ("重试失败任务", "sandbox_subagent_retry"),
    ("视频时长分辨率", "sandbox_video_info"),
    ("往文件里追加内容", "sandbox_append_file"),
    ("查看余额", "get_provider_balance"),
    ("帮我把消息发送到飞书", "send_im_message"),
    ("把这张图片发到微信", "send_im_message"),
    ("搜索一个开心的表情包", "search_stickers"),
    ("发送选好的贴纸", "send_sticker"),
    ("发布交互应用", "sandbox_publish_web_app"),
    ("验证网页应用", "sandbox_validate_web_app"),
    ("读取飞书文档", "feishu_doc_manage"),
    ("查询飞书日历", "feishu_calendar_manage"),
    ("sandbox_pubish_web_app", "sandbox_publish_web_app"),
    ("ｓｅｎｄ＿ｉｍ＿ｍｅｓｓａｇｅ", "send_im_message"),
])
def test_capability_search_recalls_natural_language_and_typos(
    catalog_runtime: AgentToolRuntime, query: str, expected: str,
) -> None:
    result = catalog_runtime.extensions.search_capabilities(query, limit=3)
    assert expected in [item["descriptor"]["name"] for item in result["results"]]


def test_direct_workflows_are_resident_and_searchable(
    catalog_runtime: AgentToolRuntime,
) -> None:
    resident_names = {
        tool["function"]["name"] for tool in catalog_runtime.definitions(
            agent_mode_enabled=True, web_search_enabled=True,
            capability_families=set(), activated_capabilities=set(),
        )
    }
    direct_names = {
        "im_channel_status", "send_im_message", "search_stickers", "send_sticker",
        "feishu_doc_manage", "feishu_drive_wiki", "feishu_bitable_sheets",
        "feishu_calendar_manage", "feishu_task_manage", "feishu_ecosystem_api",
        "sandbox_validate_web_app", "sandbox_validate_interaction_contract",
        "sandbox_publish_web_app", "artifact_publish_card",
    }
    assert direct_names <= resident_names
    for name in direct_names:
        result = catalog_runtime.extensions.search_capabilities(name)
        descriptor = result["results"][0]["descriptor"]
        assert descriptor["name"] == name
        assert descriptor["activation_required"] is False


def test_catalog_has_one_descriptor_per_builtin_function(
    catalog_runtime: AgentToolRuntime,
) -> None:
    descriptors = catalog_runtime.extensions.capability_descriptors()
    names = [item["function_name"] for item in descriptors if item.get("function_name")]
    assert len(names) == len(set(names))


def test_fuzzy_search_retains_exact_matches_and_family_filter(
    catalog_runtime: AgentToolRuntime,
) -> None:
    service = catalog_runtime.extensions
    exact = service.search_capabilities("sandbox_subagent_cancel", limit=1)
    assert exact["results"][0]["descriptor"]["name"] == "sandbox_subagent_cancel"
    assert service.search_capabilities(
        "帮我把消息发送到飞书", family="mcp",
    )["results"] == []
    assert service.search_capabilities("完全无关的火星光谱术语")["results"] == []


@pytest.mark.parametrize("user_message", [
    "帮我把这条消息发送到飞书",
    "把这张图片发到微信",
    "把这份文件同时发到微信和飞书",
])
def test_explicit_send_is_disclosed_on_the_first_chat_round(
    catalog_runtime: AgentToolRuntime, user_message: str,
) -> None:
    from app.services.chat import ChatService

    service = ChatService(
        catalog_runtime.extensions.db, WORKSPACE, ACTOR, None,
        settings=catalog_runtime.settings, agent_tool_runtime=catalog_runtime,
    )
    service._active_user_message = user_message
    definitions = service._agent_tool_definitions(
        True, False, capability_families=set(), activated_capabilities=set(),
    )
    names = {tool["function"]["name"] for tool in definitions}
    assert {"send_im_message", "im_channel_status"} <= names
    policy = service._mode_tool_policy(agent_mode_enabled=True)
    assert "send_im_message" in policy
    assert "先按任务搜索能力" in policy


def test_capability_search_preserves_negative_skill_routing(db: Session) -> None:
    skill = _add_package_skill(
        db, "specialist", "workflow",
        manifest_json={
            "description": "自定义专业流程",
            "trigger_phrases": ["处理报告"],
            "negative_phrases": ["不要使用专家流程"],
        },
    )
    _grant(db, skill)
    result = _service(db, _settings()).search_capabilities("不要使用专家流程")
    assert "skill:specialist" not in [
        item["descriptor"]["capability_id"] for item in result["results"]
    ]
