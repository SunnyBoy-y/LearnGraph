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
from dataclasses import replace
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, select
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


def test_turn_checkpoint_only_synchronizes_changed_skills(db, tmp_path, monkeypatch):
    from app.services import skill_package as packages

    first, second = OFFICIAL_SKILLS[:2]
    monkeypatch.setattr(packages, "OFFICIAL_SKILLS", (first, second))
    settings = _settings(storage_root=tmp_path)
    sync = packages.sync_official_skills_if_needed
    assert sync(db, WORKSPACE, settings)
    db.commit()
    skills = {s.skill_key: s for s in db.scalars(select(SkillRecord))}
    untouched = skills[first.key]
    grant = db.scalar(select(ExtensionPermissionGrant).where(ExtensionPermissionGrant.subject_id == untouched.id))
    grant.status = "revoked"
    grant.revoked_at = utc_now()
    db.commit()
    with monkeypatch.context() as scoped:
        scoped.setattr(packages, "_shipped_sources", lambda: pytest.fail("rescan on warm turn"))
        assert not sync(db, WORKSPACE, settings)
    assert not db.dirty and not db.new
    monkeypatch.setattr(packages, "OFFICIAL_SKILLS", (first, replace(second, version="99.1.0")))
    assert sync(db, WORKSPACE, settings)
    assert skills[second.key].version == "99.1.0"
    assert not sync(db, WORKSPACE, settings)
    assert not db.scalar(select(ExtensionPermissionGrant).where(
        ExtensionPermissionGrant.subject_id == untouched.id, ExtensionPermissionGrant.status == "active"))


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
    skill = _add_package_skill(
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
            "auto_activate_on_match": getattr(spec, "auto_activate_on_match", False),
            "auto_activate_min_files": getattr(spec, "auto_activate_min_files", None),
        },
        is_official=True,
    )
    skill.required_tools = list(spec.required_tools)
    return skill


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


def test_custom_package_matches_before_catalog_limit_without_inlining(catalog_runtime, monkeypatch):
    from app.services.chat import ChatService

    manager = catalog_runtime.extensions
    db = manager.db
    monkeypatch.setattr('app.services.skill_package.ensure_official_skill_packages', lambda *a, **k: None)
    monkeypatch.setattr(manager.settings, 'skill_prompt_catalog_max_entries', 1)
    _grant(db, _add_package_skill(db, 'recent', 'unrelated', last_used_at=utc_now()))
    skill = _add_package_skill(db, 'tide-clock', 'private package instructions', manifest_json={
        'description': '根据观测站编号查潮汐预报', 'trigger_phrases': ['查潮汐'], 'negative_phrases': ['跳过查询'],
    })
    skill.name = '潮汐助手'
    _grant(db, skill)
    service = ChatService(db, WORKSPACE, ACTOR, None, settings=manager.settings, agent_tool_runtime=catalog_runtime)
    for query in ('请帮我查潮汐，站点 301', '/tide-clock 301', '我想了解观测站编号对应的潮汐预报'):
        prompt = service._agent_skill_package_instructions(agent_mode_enabled=True, user_message=query)
        policy = service._activated_skill_policy(None, agent_mode_enabled=True)
        assert '`tide-clock`' in prompt and '`recent`' not in prompt
        assert 'tide-clock' in policy and 'lg_skill_read' in policy
        assert 'private package instructions' not in prompt + policy
    assert not manager.suggested_custom_skills('查潮汐，跳过查询')
    assert not manager.suggested_custom_skills('解释一下闭包')
    skill.manifest_hash = 'changed'
    assert not manager.suggested_custom_skills('/tide-clock')


def test_skill_activation_discloses_authorized_deferred_dependencies(catalog_runtime):
    manager = catalog_runtime.extensions
    skill = _add_official_package_skill(manager.db, 'subagent-orchestration')
    _grant(manager.db, skill)
    catalog_runtime.definitions(agent_mode_enabled=True, web_search_enabled=False, capability_families=set())
    response = manager.activate_capabilities(['skill:subagent-orchestration'])
    assert 'runtime:sandbox_subagent' in response['activated_capability_ids']


def test_official_preview_skill_activates_matching_desktop_tools(db):
    manager = _service(db, _settings(deployment_profile='personal_desktop'))
    skill = _add_official_package_skill(db, 'frontend-build-preview')
    skill.has_scripts = True
    _grant(db, skill)
    tools = {'desktop_run_command', 'lg_skill_run_script', 'desktop_publish_file',
             'desktop_validate_web_app', 'desktop_publish_web_app', 'desktop_validate_interaction_contract',
             'subapp_observe', 'subapp_patch_state', 'subapp_analyze_events'}
    manager.runtime_tool_descriptors = [
        {'name': name, 'capability_id': 'runtime:' + name, 'authorized': True} for name in tools
    ]
    activated = manager.activate_capabilities(['skill:frontend-build-preview'])['activated_capability_ids']
    assert 'runtime:desktop_publish_web_app' in activated and 'runtime:lg_skill_run_script' in activated
    manager.runtime_tool_descriptors = [item for item in manager.runtime_tool_descriptors
                                        if item['name'] != 'desktop_publish_file']
    assert manager._package_readiness(skill)['missing_tools'] == ['desktop_publish_file']


def test_local_skill_probe_requires_explicit_container_mount_mode(monkeypatch):
    from app.services import skill_local_probe

    monkeypatch.delenv('LEARNGRAPH_SKILL_LOCAL_PROBE', raising=False)
    monkeypatch.setattr(skill_local_probe, 'running_in_container', lambda: True)
    assert not skill_local_probe.same_host_probe_available(_settings(skill_local_probe_mode=''))[0]
    assert skill_local_probe.same_host_probe_available(_settings(skill_local_probe_mode='local'))[0]
    monkeypatch.setattr(skill_local_probe, 'running_in_container', lambda: False)
    assert skill_local_probe.same_host_probe_available(_settings(deployment_profile='personal_desktop'))[0]


def test_local_skill_scan_import_edit_and_script_removal(db, tmp_path):
    from app.domain.schemas.extensions import SkillFileWriteRequest, SkillLocalImportRequest, SkillLocalProbePolicyUpdate
    from app.services.skill_local_probe import SkillLocalProbeService
    from app.services.skill_package import SkillPackageService

    settings = _settings(storage_root=tmp_path / 'store', skill_local_probe_mode='local')
    root = tmp_path / '库存查询'
    (root / 'scripts').mkdir(parents=True)
    (root / 'assets').mkdir()
    (root / 'Skill.md').write_text('---\nname: stock-lookup\ndescription: 库存\nkeywords: [查货, 库存]\n---\n查询', encoding='utf-8-sig')
    (root / 'assets' / '今日 库存.bin').write_bytes(b'\xff\x00')
    (root / 'scripts' / 'readme.md').write_text('notes')
    probe = SkillLocalProbeService(db, WORKSPACE, ACTOR, settings)
    probe.update_policy(SkillLocalProbePolicyUpdate(enabled=True, allowed_roots=[str(root)]))
    assert not probe.scan().items[0].has_scripts
    (root / 'scripts' / 'query.py').write_text('print(1)')
    item = probe.scan().items[0]
    assert item.relative_dir == '.' and item.has_scripts
    skill = probe.import_local(SkillLocalImportRequest(root_path=item.root_path, relative_dir=item.relative_dir))
    assert skill.skill_key == item.skill_key == 'stock-lookup'
    assert skill.manifest_json['keywords'] == ['查货', '库存']
    assert skill.has_scripts and 'sandbox.execute' in skill.required_permissions
    packages = SkillPackageService(db, WORKSPACE, ACTOR, settings)
    assert 'assets/今日 库存.bin' in [f.relative_path for f in packages.list_files(skill.id).files]
    _grant(db, skill)
    skill.enabled, skill.status = True, 'enabled'
    skill.manifest_json = {key: value for key, value in skill.manifest_json.items()
                           if key not in {'keywords', 'trigger_phrases', 'negative_phrases'}}
    db.commit()
    manager = _service(db, settings)
    assert manager.suggested_custom_skills('帮我查货，编号 826')[0]['skill_key'] == item.skill_key
    result = manager.invoke_agent_function('lg_skill_read', {'skill_key': item.skill_key})
    assert result['skill_trigger']['skill_id'] == skill.id and skill.last_used_at
    changed, _, reauth = packages.write_file(skill.id, 'SKILL.md', SkillFileWriteRequest(content='---\nname: edited\ndescription: 新任务\n---\n更新'))
    assert reauth and not changed.enabled and changed.manifest_json['keywords'] == []
    assert not manager.suggested_custom_skills('stock-lookup')
    changed = packages.delete_file(skill.id, 'scripts/query.py')
    assert not changed.has_scripts and 'sandbox.execute' not in changed.required_permissions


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
        "sandbox_validate_web_app", "sandbox_validate_interaction_contract",
        "sandbox_publish_web_app",
    }
    assert direct_names <= resident_names
    deferred = {'feishu_doc_manage', 'feishu_drive_wiki', 'feishu_bitable_sheets',
                'feishu_calendar_manage', 'feishu_task_manage', 'feishu_ecosystem_api', 'artifact_publish_card'}
    assert deferred.isdisjoint(resident_names)
    for name in deferred:
        descriptor = catalog_runtime.extensions.search_capabilities(name)['results'][0]['descriptor']
        assert descriptor['name'] == name and descriptor['activation_required'] is True
    activated = catalog_runtime.definitions(agent_mode_enabled=True, web_search_enabled=True,
        capability_families=set(), activated_capabilities={'runtime:feishu_doc_manage'})
    assert {tool['function']['name'] for tool in activated} & deferred == {'feishu_doc_manage'}
    card_tools = catalog_runtime.definitions(agent_mode_enabled=True, web_search_enabled=True,
        capability_families=set(), activated_capabilities={'runtime:artifact_publish_card'})
    assert {tool['function']['name'] for tool in card_tools} & deferred == {'artifact_publish_card'}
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


@pytest.mark.parametrize("user_request", [
    "帮我比较多个方案并生成研究报告",
    "请批量处理文件并汇总差异",
    "请分别分析多份资料，核对来源后给出结论",
    "并行调研这几个候选方案",
    "研究这个课题，最后生成一份研究报告",
    "请调研三种数据库，核对各自限制后给出建议",
    "深入研究这几种实现路线并给出比较",
    "请把多个文件分别检查并合并结果",
    "Compare multiple approaches and prepare a research report",
    "Analyze multiple documents and reconcile their findings",
])
def test_research_requests_match_the_authorized_orchestration_skill(db, user_request):
    _grant(db, _add_official_package_skill(db, "subagent-orchestration"))
    service = _service(db, _settings())

    matches = service.matching_agent_skill_packages(user_request)

    assert [item["capability_id"] for item in matches] == ["skill:subagent-orchestration"]
    assert "sandbox_subagent" in matches[0]["required_tools"]
    discovered = service.search_capabilities(user_request, limit=3)
    assert "skill:subagent-orchestration" in [
        item["descriptor"]["capability_id"] for item in discovered["results"]
    ]


@pytest.mark.parametrize("user_request", [
    "解释一下闭包",
    "今天天气如何",
    "读取这份 PDF 的标题",
    "批量处理文件，但不要使用多智能体",
    "比较多个方案，先不要委派",
    "请调研这几种方案，不要使用子代理",
    "Prepare a research report; do not delegate",
])
def test_simple_requests_and_delegation_opt_out_do_not_auto_activate(db, user_request):
    _grant(db, _add_official_package_skill(db, "subagent-orchestration"))

    assert _service(db, _settings()).matching_agent_skill_packages(user_request) == []


def test_automatic_skill_matching_requires_current_authorization_and_opt_in(db):
    skill = _add_official_package_skill(db, "subagent-orchestration")
    service = _service(db, _settings())
    request = "帮我比较多个方案并生成研究报告"
    assert service.matching_agent_skill_packages(request) == []
    _grant(db, skill)
    assert service.matching_agent_skill_packages(request)
    skill.enabled = False
    assert service.matching_agent_skill_packages(request) == []
    skill.enabled = True
    skill.manifest_json = {**skill.manifest_json, "auto_activate_on_match": False}
    _grant(db, skill)
    assert service.matching_agent_skill_packages(request) == []


def test_attachment_count_can_trigger_the_skill_without_orchestration_keywords(db):
    _grant(db, _add_official_package_skill(db, "subagent-orchestration"))
    service = _service(db, _settings())
    assert service.matching_agent_skill_packages("整理附件的重点", file_count=1) == []
    matches = service.matching_agent_skill_packages("整理附件的重点", file_count=2)
    assert [item["capability_id"] for item in matches] == ["skill:subagent-orchestration"]
    assert service.matching_agent_skill_packages("整理附件，但不要并行", file_count=2) == []


def test_triggered_workflow_is_loaded_and_its_tools_are_disclosed_on_first_round(
    catalog_runtime, monkeypatch,
):
    from app.services.chat import ChatService

    db = catalog_runtime.extensions.db
    skill = _add_official_package_skill(db, "subagent-orchestration")
    _grant(db, skill)
    monkeypatch.setattr("app.services.skill_package.ensure_official_skill_packages", lambda *a, **k: None)
    service = ChatService(db, WORKSPACE, ACTOR, None, settings=catalog_runtime.settings,
                          agent_tool_runtime=catalog_runtime)

    baseline = service._agent_tool_definitions(True, False, capability_families=set())
    assert "sandbox_subagent" not in {tool["function"]["name"] for tool in baseline}
    prompt = service._agent_skill_package_instructions(
        agent_mode_enabled=True, user_message="帮我比较多个方案并生成研究报告",
    )
    names = {tool["function"]["name"] for tool in service._agent_tool_definitions(
        True, False, capability_families=set(), activated_capabilities=set(),
    )}

    assert skill.instructions_markdown in service._activated_skill_policy(None, agent_mode_enabled=True)
    assert skill.instructions_markdown not in prompt
    assert service._activated_skill_policy("other-session", agent_mode_enabled=True) == ""
    assert set(official_skill_spec("subagent-orchestration").required_tools) <= names
    assert "list_budget_policies" not in names
    service._agent_skill_package_instructions(agent_mode_enabled=True, user_message="解释一下闭包")
    assert service._activated_skill_policy(None, agent_mode_enabled=True) == ""
    next_names = {tool["function"]["name"] for tool in service._agent_tool_definitions(
        True, False, capability_families=set(), activated_capabilities=set(),
    )}
    assert "sandbox_subagent" not in next_names


def test_unavailable_workflow_is_discoverable_but_not_executable(catalog_runtime):
    service = catalog_runtime.extensions
    skill = _add_official_package_skill(service.db, 'subagent-orchestration')
    _grant(service.db, skill)
    catalog_runtime.sandbox_authorized = False
    catalog_runtime.definitions(agent_mode_enabled=True, web_search_enabled=False)
    descriptor = next(d for d in service.capability_descriptors() if d['capability_id'] == 'skill:subagent-orchestration')
    assert descriptor['authorized'] and not descriptor['executable']
    assert 'sandbox_subagent' in descriptor['missing_tools']
    assert not service.matching_agent_skill_packages('帮我比较多个方案并生成研究报告')
    from app.core.errors import AppError
    with pytest.raises(AppError) as exc:
        service.activate_capabilities([descriptor['capability_id']])
    assert exc.value.code == 'capability_not_authorized'


def test_triggered_workflow_cannot_bypass_runtime_permissions(catalog_runtime, monkeypatch):
    from app.services.chat import ChatService

    db = catalog_runtime.extensions.db
    _grant(db, _add_official_package_skill(db, "subagent-orchestration"))
    monkeypatch.setattr("app.services.skill_package.ensure_official_skill_packages", lambda *a, **k: None)
    catalog_runtime.sandbox_authorized = False
    service = ChatService(db, WORKSPACE, ACTOR, None, settings=catalog_runtime.settings,
                          agent_tool_runtime=catalog_runtime)
    service._agent_skill_package_instructions(
        agent_mode_enabled=True, user_message="帮我比较多个方案并生成研究报告",
    )
    definitions = service._agent_tool_definitions(True, False, capability_families=set())
    assert "sandbox_subagent" not in {tool["function"]["name"] for tool in definitions}


def test_managed_child_does_not_auto_activate_orchestration(catalog_runtime, monkeypatch):
    from app.services.chat import ChatService

    db = catalog_runtime.extensions.db
    _grant(db, _add_official_package_skill(db, "subagent-orchestration"))
    db.add(m.ChatSession(id="managed-child", workspace_id=WORKSPACE,
                         title="Child", session_kind="agent"))
    db.commit()
    monkeypatch.setattr("app.services.skill_package.ensure_official_skill_packages", lambda *a, **k: None)
    service = ChatService(db, WORKSPACE, ACTOR, None, settings=catalog_runtime.settings,
                          agent_tool_runtime=catalog_runtime)
    prompt = service._agent_skill_package_instructions(
        agent_mode_enabled=True, user_message="帮我比较多个方案并生成研究报告",
        session_id="managed-child",
    )
    assert "子代理编排 instructions" not in prompt
    definitions = service._agent_tool_definitions(True, False, "managed-child", capability_families=set())
    assert "sandbox_subagent" not in {tool["function"]["name"] for tool in definitions}


def test_official_refresh_preserves_scripts_and_repairs_previous_partial_refresh(db, tmp_path):
    from app.services.skill_package import SkillPackageService, ensure_official_skill_package
    from app.services.skill_sandbox_run import SkillSandboxRunService

    settings = _settings(storage_root=tmp_path)
    package = SkillPackageService(db, WORKSPACE, ACTOR, settings)
    runs = SkillSandboxRunService(db, WORKSPACE, ACTOR, settings)
    spec = official_skill_spec('pdf-processing')
    files = official_skill_package_files(spec)
    skill = ensure_official_skill_package(db, WORKSPACE, spec, settings=settings)
    skill.origin_hash = 'previous-release'
    skill.version = '0.1.0'
    package._write_file_bytes(skill, 'scripts/obsolete.py', b'pass', invalidate=False)
    db.commit()

    updated = ensure_official_skill_package(db, WORKSPACE, spec, settings=settings)
    assert dict(runs.package_files(updated)) == files
    assert updated.version == spec.version
    # Older releases recorded the correct origin hash even after removing scripts.
    for row in package._files_for_skill(skill.id):
        if row.relative_path.startswith('scripts/'):
            db.delete(row)
    db.flush()
    package._recompute_package_state(skill)
    db.commit()
    assert not skill.has_scripts

    repaired = ensure_official_skill_package(db, WORKSPACE, spec, settings=settings)
    assert repaired.has_scripts and repaired.enabled
    assert dict(runs.package_files(repaired)) == files
    service = _service(db, settings)
    assert service._usable_grant('skill', repaired.id, service._skill_authorization_hash(repaired))


def test_package_editor_rejects_file_directory_conflicts(db, tmp_path):
    from app.core.errors import AppError
    from app.domain.schemas.extensions import SkillPackageCreateRequest, SkillFileWriteRequest, SkillMkdirRequest
    from app.services.skill_package import SkillPackageService

    package = SkillPackageService(db, WORKSPACE, ACTOR, _settings(storage_root=tmp_path))
    skill = package.create_package(SkillPackageCreateRequest(skill_key='paths', name='Paths', source='test'))
    package.mkdir(skill.id, SkillMkdirRequest(relative_path='scripts/helpers'))
    with pytest.raises(AppError) as directory:
        package.write_file(skill.id, 'scripts', SkillFileWriteRequest(content='text'))
    assert directory.value.code == 'skill_path_exists'
    with pytest.raises(AppError) as file:
        package.mkdir(skill.id, SkillMkdirRequest(relative_path='SKILL.md/nested'))
    assert file.value.code == 'skill_path_exists'


def test_official_skill_refresh_updates_trigger_metadata_and_body(db, tmp_path):
    from app.services.skill_package import ensure_official_skill_package

    settings = _settings(storage_root=tmp_path)
    skill = ensure_official_skill_package(db, WORKSPACE, "subagent-orchestration", settings=settings)
    skill_id = skill.id
    skill.origin_hash = "old-package"
    skill.instructions_markdown = "Old instructions"
    skill.manifest_json = {**skill.manifest_json, "auto_activate_on_match": False}
    db.commit()

    updated = ensure_official_skill_package(db, WORKSPACE, "subagent-orchestration", settings=settings)
    db.commit()

    assert updated.id == skill_id
    assert updated.instructions_markdown != "Old instructions"
    assert updated.manifest_json["auto_activate_on_match"] is True
    service = _service(db, settings)
    assert service.matching_agent_skill_packages("请调研这几个候选方案")


def test_imported_skill_cannot_promote_itself_to_automatic_workflow_policy(db):
    skill = _add_package_skill(db, "imported-workflow", "untrusted workflow", manifest_json={
        "description": "Imported workflow", "auto_activate_on_match": True,
        "trigger_phrases": ["调研"],
    })
    _grant(db, skill)
    assert _service(db, _settings()).matching_agent_skill_packages("请调研几个方案") == []


def test_automatic_skill_policy_and_tools_are_session_scoped(catalog_runtime, monkeypatch):
    from app.services.chat import ChatService

    db = catalog_runtime.extensions.db
    _grant(db, _add_official_package_skill(db, "subagent-orchestration"))
    for session_id in ("current-session", "other-session"):
        db.add(m.ChatSession(id=session_id, workspace_id=WORKSPACE, title=session_id))
    db.commit()
    monkeypatch.setattr("app.services.skill_package.ensure_official_skill_packages", lambda *a, **k: None)
    service = ChatService(db, WORKSPACE, ACTOR, None, settings=catalog_runtime.settings,
                          agent_tool_runtime=catalog_runtime)
    service._agent_skill_package_instructions(
        agent_mode_enabled=True, user_message="请调研这些方案", session_id="current-session",
    )
    assert service._activated_skill_policy("current-session", agent_mode_enabled=True)
    assert service._activated_skill_policy("other-session", agent_mode_enabled=True) == ""
    definitions = service._agent_tool_definitions(True, False, "other-session", capability_families=set())
    assert "sandbox_subagent" not in {tool["function"]["name"] for tool in definitions}
    service._agent_skill_package_instructions(
        agent_mode_enabled=False, user_message="请调研这些方案", session_id="current-session",
    )
    assert service._activated_skill_policy("current-session", agent_mode_enabled=True) == ""
