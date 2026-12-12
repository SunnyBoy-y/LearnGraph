"""Acceptance tests for decoupling LearnGraph platform assistant from channel companion identities."""
from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import pytest
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import Session

from app.api.deps import WorkspaceContext
from app.core.config import Settings
from app.core.database import Base, _apply_sqlite_additive_migrations
from app.core.errors import AppError
from app.core.security import Principal
from app.domain.im_models import (
    ChannelConversation,
    ChannelMessage,
    IMBinding,
    IMChannelConfig,
    IMChannelState,
)
from app.domain.living_agent_models import (
    AgentActivityLog,
    AgentAutobiographicalMemory,
    AgentDiaryEntry,
    AgentSelfState,
)
from app.domain.models import Tenant, User, Workspace
from app.domain.schemas.living_agent import (
    AgentIdentityCreateRequest,
    CompanionOnboardingRequest,
    HeartbeatTriggerRequest,
)
from app.services import im_channels as im
from app.services.channel_hub import list_hub_conversations, set_channel_agent_binding
from app.domain.models import WorkspaceSetting
from app.services.experimental_features import LIVING_AGENT_EXPERIMENT_KEY
from app.services.chat import ChatService
from app.services.digital_life import complete_companion_onboarding
from app.services.living_agent_affect import build_living_agent_prompt_block
from app.services.living_agent_runtime import (
    create_agent_identity,
    get_living_agent_diary,
    list_agent_identities,
    run_heartbeat_cycle,
)
from app.services.prompt_context import (
    AgentExecutionContext,
    build_worker_context,
    should_load_companion_persona,
)
from app.services.provider_secrets import encrypt_provider_secret


def _make_env(tmp_path: Path):
    from app.domain import im_models, living_agent_models, models  # noqa: F401

    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    db = Session(engine, expire_on_commit=False)
    settings = Settings(
        database_url="sqlite://",
        storage_root=tmp_path / "storage",
        memory_root=tmp_path / "memory",
        secret_provider="environment",
        master_key="decoupling-test-master-key-32bytes!",
        durable_queue_enabled=True,
        living_agent_scheduler_enabled=False,
    )
    settings.storage_root.mkdir(parents=True, exist_ok=True)
    settings.memory_root.mkdir(parents=True, exist_ok=True)

    tenant = Tenant(id="t1", name="Tenant 1", status="active")
    user = User(
        id="u1",
        tenant_id="t1",
        username="alice",
        username_normalized="alice",
        display_name="Alice",
        password_hash="hash",
        status="active",
    )
    ws = Workspace(
        id="ws1",
        tenant_id="t1",
        name="Personal",
        workspace_kind="personal",
        owner_user_id="u1",
    )
    db.add_all([tenant, user, ws, WorkspaceSetting(workspace_id="ws1", key=LIVING_AGENT_EXPERIMENT_KEY, value=True)])

    wx_enc = encrypt_provider_secret(
        settings,
        im.encode_wechat_secret_payload(
            bot_token="wx-tok",
            base_url="https://ilinkai.weixin.qq.com",
            ilink_user_id="wx_alice",
        ),
    )
    wx_cfg = IMChannelConfig(
        provider="wechat",
        workspace_id="ws1",
        user_id="u1",
        app_id="wx_bot1",
        secret_ciphertext=wx_enc.ciphertext,
        secret_algorithm=wx_enc.algorithm,
        secret_key_provider=wx_enc.key_provider,
        secret_key_version=wx_enc.key_version,
        enabled=True,
    )
    fs_enc = encrypt_provider_secret(settings, "fs-secret-123")
    fs_cfg = IMChannelConfig(
        provider="feishu",
        workspace_id="ws1",
        user_id="u1",
        app_id="cli_fs1",
        secret_ciphertext=fs_enc.ciphertext,
        secret_algorithm=fs_enc.algorithm,
        secret_key_provider=fs_enc.key_provider,
        secret_key_version=fs_enc.key_version,
        enabled=True,
    )
    db.add_all([wx_cfg, fs_cfg])
    db.flush()
    db.add(IMChannelState(config_id=wx_cfg.id, context_token="wx-ctx-1"))

    wx_binding = IMBinding(
        connection="wechat:wx_bot1",
        sender="wx_alice",
        workspace_id="ws1",
        user_id="u1",
    )
    fs_binding = IMBinding(
        connection="feishu:cli_fs1",
        sender="ou_alice",
        workspace_id="ws1",
        user_id="u1",
    )
    db.add_all([wx_binding, fs_binding])
    db.commit()

    ctx = WorkspaceContext(
        Principal("u1", "alice", "t1", "web", "Alice", False),
        ws,
        {"workspace.read", "workspace.write"},
    )
    return engine, db, settings, ctx, wx_binding, fs_binding


@pytest.mark.parametrize("origin,label", [("wechat", "微信"), ("feishu", "飞书")])
def test_im_source_is_explicit_without_companion_and_propagates_to_tools(tmp_path: Path, origin, label) -> None:
    from types import SimpleNamespace

    _engine, db, settings, _ctx, _wx, _fs = _make_env(tmp_path)
    service = ChatService(db, workspace_id="ws1", actor_id="u1", model_provider=None, settings=settings)
    service.agent_tool_runtime = SimpleNamespace()
    context = AgentExecutionContext(user_id="u1", workspace_id="ws1", origin=origin)
    service.set_execution_context(context)
    assert service.agent_tool_runtime._execution_context is context
    base, runtime = service._style_instruction_parts()
    assert "本轮消息通道" not in base
    assert f"当前消息来自{label}（{origin}）" in runtime
    assert f"channel='{origin}'" in runtime
    assert "发我" in runtime
    assert "持续数字生命角色" not in runtime
    with patch("app.services.rsi_policy_resolver.build_prompt_policy_block", side_effect=RuntimeError):
        assert f"当前消息来自{label}" in service._style_instruction_parts()[1]
    service.set_execution_context(AgentExecutionContext(user_id="u1", workspace_id="ws1"))
    assert "本轮消息通道" not in service._style_instructions()


def test_normal_chat_has_zero_cat_persona_contamination(tmp_path: Path) -> None:
    """Scenario 1 & 6: Normal LearnGraph chat and Worker sub-agents never load cat persona."""
    _engine, db, settings, _ctx, wx_binding, _fs_binding = _make_env(tmp_path)
    tuanzi = create_agent_identity(
        db,
        workspace_id="ws1",
        user_id="u1",
        req=AgentIdentityCreateRequest(
            identity_name="团子",
            user_callname="铲屎官",
            persona_archetype="mischievous",
            companion_style="sharp",
        ),
    )
    complete_companion_onboarding(
        db,
        tuanzi,
        CompanionOnboardingRequest(
            identity_name="团子",
            user_callname="铲屎官",
            persona_archetype="mischievous",
            relationship_mode="pet",
        ),
    )
    wx_binding.agent_identity_id = tuanzi.id
    db.commit()

    # Normal LearnGraph web chat: default execution_context -> assistant mode, no cat persona
    chat_service = ChatService(db, workspace_id="ws1", actor_id="u1", model_provider=None, settings=settings)
    normal_prompt = chat_service._style_instructions(channel="chat")
    assert "持续数字生命角色" not in normal_prompt
    assert "团子" not in normal_prompt
    assert "铲屎官" not in normal_prompt

    # Explicit build_living_agent_prompt_block guard for app/chat/worker modes
    assert build_living_agent_prompt_block(
        db, workspace_id="ws1", user_id="u1", channel="chat", agent_identity_id=tuanzi.id, execution_mode="assistant"
    ) == ""
    assert build_living_agent_prompt_block(
        db, workspace_id="ws1", user_id="u1", channel="wechat", agent_identity_id=tuanzi.id, execution_mode="worker"
    ) == ""

    # Sub-agent spawned from companion cat defaults to professional worker mode
    cat_ctx = AgentExecutionContext(
        user_id="u1",
        workspace_id="ws1",
        agent_identity_id=tuanzi.id,
        origin="wechat",
        execution_mode="companion",
        channel_binding_id=wx_binding.id,
    )
    assert should_load_companion_persona(cat_ctx) is True
    worker_ctx = build_worker_context(cat_ctx, parent_run_id="run-1")
    assert worker_ctx.execution_mode == "worker"
    assert worker_ctx.agent_identity_id is None
    assert should_load_companion_persona(worker_ctx) is False

    chat_service.set_execution_context(worker_ctx)
    worker_prompt = chat_service._style_instructions(channel="chat")
    assert "团子" not in worker_prompt
    assert "铲屎官" not in worker_prompt


def test_same_cat_vs_two_cats_channel_binding_and_memory_isolation(tmp_path: Path) -> None:
    """Scenarios 3, 4, 5, 8: Same cat shared across channels (with Feishu privacy) vs two isolated cats."""
    _engine, db, settings, _ctx, wx_binding, fs_binding = _make_env(tmp_path)

    tuanzi = create_agent_identity(
        db,
        workspace_id="ws1",
        user_id="u1",
        req=AgentIdentityCreateRequest(
            identity_name="团子",
            user_callname="小明",
            persona_archetype="mischievous",
            companion_style="sharp",
            avatar_color="amber",
        ),
    )
    momo = create_agent_identity(
        db,
        workspace_id="ws1",
        user_id="u1",
        req=AgentIdentityCreateRequest(
            identity_name="墨墨",
            user_callname="同学",
            persona_archetype="gentle_observer",
            companion_style="gentle",
            avatar_color="violet",
        ),
    )
    db.add_all([
        AgentAutobiographicalMemory(
            workspace_id="ws1",
            user_id="u1",
            agent_identity_id=tuanzi.id,
            memory_scope="shared_experience",
            privacy_level="personal",
            category="shared_moment",
            title="团子的私聊秘密",
            content="团子在微信私聊里聊到喜欢吃鱼干。",
        ),
        AgentAutobiographicalMemory(
            workspace_id="ws1",
            user_id="u1",
            agent_identity_id=tuanzi.id,
            memory_scope="autobiographical",
            privacy_level="work_safe",
            category="exploration",
            title="团子的工作探索",
            content="团子研究了一份分布式架构笔记。",
        ),
        AgentAutobiographicalMemory(
            workspace_id="ws1",
            user_id="u1",
            agent_identity_id=momo.id,
            memory_scope="autobiographical",
            privacy_level="work_safe",
            category="exploration",
            title="墨墨的独立研究",
            content="墨墨整理了一份数据库索引对比报告。",
        ),
    ])
    db.commit()

    # Bind both WeChat and Feishu to 团子 (same cat)
    set_channel_agent_binding(db, workspace_id="ws1", user_id="u1", platform="wechat", agent_identity_id=tuanzi.id)
    set_channel_agent_binding(db, workspace_id="ws1", user_id="u1", platform="feishu", agent_identity_id=tuanzi.id)

    identities = list_agent_identities(db, workspace_id="ws1", user_id="u1")
    tuanzi_summary = next(i for i in identities if i.id == tuanzi.id)
    assert set(tuanzi_summary.bound_channels) == {"wechat", "feishu"}

    wx_prompt = build_living_agent_prompt_block(
        db, workspace_id="ws1", user_id="u1", channel="wechat", agent_identity_id=tuanzi.id, execution_mode="companion"
    )
    fs_prompt = build_living_agent_prompt_block(
        db, workspace_id="ws1", user_id="u1", channel="feishu", agent_identity_id=tuanzi.id, execution_mode="companion"
    )
    assert "团子" in wx_prompt and "团子" in fs_prompt
    assert "团子的私聊秘密" in wx_prompt
    assert "团子的私聊秘密" not in fs_prompt  # Feishu privacy isolation
    assert "团子的工作探索" in fs_prompt
    assert "墨墨的独立研究" not in wx_prompt
    assert "墨墨的独立研究" not in fs_prompt

    # Rebind Feishu to 墨墨 (two independent cats)
    set_channel_agent_binding(db, workspace_id="ws1", user_id="u1", platform="feishu", agent_identity_id=momo.id)
    fs_momo_prompt = build_living_agent_prompt_block(
        db, workspace_id="ws1", user_id="u1", channel="feishu", agent_identity_id=momo.id, execution_mode="companion"
    )
    assert "墨墨" in fs_momo_prompt
    assert "墨墨的独立研究" in fs_momo_prompt
    assert "团子" not in fs_momo_prompt
    assert "团子的工作探索" not in fs_momo_prompt

    # Unbind Feishu -> falls back to default professional assistant (None)
    res_unbind = set_channel_agent_binding(db, workspace_id="ws1", user_id="u1", platform="feishu", agent_identity_id=None)
    assert res_unbind["agent_identity_id"] is None
    hub = list_hub_conversations(db, settings, workspace_id="ws1", user_id="u1")
    by_plat = {c["platform"]: c for c in hub["conversations"]}
    assert by_plat["wechat"]["agent_identity_id"] == tuanzi.id
    assert by_plat["feishu"]["agent_identity_id"] is None


def test_cross_channel_send_provenance_and_delegation_loop_guard(tmp_path: Path) -> None:
    """Scenarios 2 & 9: Normal chat sends to WeChat/Feishu cleanly; delegate blocks loops."""
    _engine, db, settings, ctx, wx_binding, fs_binding = _make_env(tmp_path)
    tuanzi = create_agent_identity(
        db,
        workspace_id="ws1",
        user_id="u1",
        req=AgentIdentityCreateRequest(identity_name="团子"),
    )
    set_channel_agent_binding(db, workspace_id="ws1", user_id="u1", platform="wechat", agent_identity_id=tuanzi.id)
    set_channel_agent_binding(db, workspace_id="ws1", user_id="u1", platform="feishu", agent_identity_id=tuanzi.id)

    with patch("app.services.im_wechat.send_text", return_value="wx-rcpt-1"):
        out = im.proactive_send_im(
            db,
            settings,
            ctx,
            channel="wechat",
            text="技术架构分析报告已生成。",
            source_kind="agent_session",
            source_title="LearnGraph 工作台",
            sender_agent_identity_id=None,
            delivery_mode="notify",
        )
    assert out["ok"] is True
    msg = db.scalar(select(ChannelMessage).order_by(ChannelMessage.created_at.desc()))
    assert msg is not None
    assert msg.sender_agent_identity_id is None
    assert msg.delivery_mode == "notify"
    assert "【来自 LearnGraph 工作台】" in msg.text

    # Guard 1: delegation_depth >= 1 is rejected
    with pytest.raises(AppError) as depth_exc:
        im.proactive_send_im(
            db,
            settings,
            ctx,
            channel="wechat",
            text="loop",
            delivery_mode="delegate",
            delegation_depth=1,
        )
    assert depth_exc.value.code == "channel_delegation_depth_exceeded"

    # Guard 2: self-delegation to the same agent_identity_id is rejected
    with pytest.raises(AppError) as loop_exc:
        im.proactive_send_im(
            db,
            settings,
            ctx,
            channel="feishu",
            text="ping myself",
            sender_agent_identity_id=tuanzi.id,
            delivery_mode="delegate",
            delegation_depth=0,
        )
    assert loop_exc.value.code == "channel_delegation_self_loop"


def test_diary_and_heartbeat_isolation_across_identities(tmp_path: Path) -> None:
    """Scenarios 4 & 7: Independent diaries per cat & single autonomous run per identity even with 2 bound channels."""
    _engine, db, settings, _ctx, _wx_binding, _fs_binding = _make_env(tmp_path)
    tuanzi = create_agent_identity(
        db,
        workspace_id="ws1",
        user_id="u1",
        req=AgentIdentityCreateRequest(identity_name="团子"),
    )
    momo = create_agent_identity(
        db,
        workspace_id="ws1",
        user_id="u1",
        req=AgentIdentityCreateRequest(identity_name="墨墨"),
    )
    set_channel_agent_binding(db, workspace_id="ws1", user_id="u1", platform="wechat", agent_identity_id=tuanzi.id)
    set_channel_agent_binding(db, workspace_id="ws1", user_id="u1", platform="feishu", agent_identity_id=tuanzi.id)

    # Run heartbeat for 团子 only (bound to both WeChat and Feishu -> still runs once for this identity)
    hb = run_heartbeat_cycle(
        db,
        settings,
        workspace_id="ws1",
        user_id="u1",
        agent_identity_id=tuanzi.id,
        req=HeartbeatTriggerRequest(force=True, deliver_proactive=False),
    )
    assert hb.woke is True

    tuanzi_diary = get_living_agent_diary(db, workspace_id="ws1", user_id="u1", agent_identity_id=tuanzi.id)
    momo_diary = get_living_agent_diary(db, workspace_id="ws1", user_id="u1", agent_identity_id=momo.id)
    assert tuanzi_diary.my_day.grounded_event_count > 0
    assert momo_diary.my_day.grounded_event_count == 0

    tuanzi_logs = list(db.scalars(select(AgentActivityLog).where(AgentActivityLog.agent_identity_id == tuanzi.id)))
    momo_logs = list(db.scalars(select(AgentActivityLog).where(AgentActivityLog.agent_identity_id == momo.id)))
    assert len(tuanzi_logs) == 1
    assert len(momo_logs) == 0


def test_legacy_sqlite_migration_preserves_data_and_unlocks_multi_identity(tmp_path: Path) -> None:
    """Scenario 10: Legacy DB with uq_agent_self_state_workspace_user migrates losslessly."""
    db_path = tmp_path / "legacy.db"
    engine = create_engine(f"sqlite:///{db_path}")
    Base.metadata.create_all(engine)

    # Simulate a legacy agent_self_states table with UNIQUE(workspace_id, user_id) and legacy NULL child row
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE agent_self_states"))
        conn.execute(
            text(
                """
                CREATE TABLE agent_self_states (
                    id VARCHAR(64) PRIMARY KEY,
                    workspace_id VARCHAR(64) NOT NULL,
                    user_id VARCHAR(64) NOT NULL,
                    identity_name VARCHAR(80) NOT NULL DEFAULT '咪咪',
                    persona_archetype VARCHAR(48) NOT NULL DEFAULT 'mischievous',
                    companion_style VARCHAR(32) NOT NULL DEFAULT 'humorous',
                    enabled BOOLEAN NOT NULL DEFAULT 1,
                    autonomy_exploration_enabled BOOLEAN NOT NULL DEFAULT 1,
                    autonomy_gifts_enabled BOOLEAN NOT NULL DEFAULT 1,
                    autonomy_reflection_enabled BOOLEAN NOT NULL DEFAULT 1,
                    proactive_frequency VARCHAR(24) NOT NULL DEFAULT 'natural',
                    allowed_channels_json JSON NOT NULL DEFAULT '["wechat","feishu"]',
                    quiet_hours_start VARCHAR(8) NOT NULL DEFAULT '23:00',
                    quiet_hours_end VARCHAR(8) NOT NULL DEFAULT '08:00',
                    timezone_name VARCHAR(80) NOT NULL DEFAULT 'Asia/Shanghai',
                    daily_token_budget INTEGER NOT NULL DEFAULT 40000,
                    daily_run_limit INTEGER NOT NULL DEFAULT 5,
                    daily_proactive_limit INTEGER NOT NULL DEFAULT 2,
                    tokens_used_today INTEGER NOT NULL DEFAULT 0,
                    runs_today INTEGER NOT NULL DEFAULT 0,
                    proactive_sent_today INTEGER NOT NULL DEFAULT 0,
                    budget_date_key VARCHAR(16) NOT NULL DEFAULT '',
                    affect_state_json JSON NOT NULL DEFAULT '{}',
                    current_interests_json JSON NOT NULL DEFAULT '[]',
                    unfinished_tasks_json JSON NOT NULL DEFAULT '[]',
                    special_dates_json JSON NOT NULL DEFAULT '{}',
                    feedback_weights_json JSON NOT NULL DEFAULT '{}',
                    current_status VARCHAR(32) NOT NULL DEFAULT 'resting',
                    status_note VARCHAR(240) NOT NULL DEFAULT '',
                    last_heartbeat_at DATETIME,
                    last_reflection_at DATETIME,
                    last_proactive_at DATETIME,
                    next_wake_at DATETIME,
                    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    CONSTRAINT uq_agent_self_state_workspace_user UNIQUE (workspace_id, user_id)
                )
                """
            )
        )
        conn.execute(
            text(
                "INSERT INTO agent_self_states (id, workspace_id, user_id, identity_name) "
                "VALUES ('legacy-cat-1', 'ws1', 'u1', '老猫')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO agent_diary_entries (id, workspace_id, user_id, day_number, date_key, weather, mood_tags_json, entry_kind, title, content, illustration_kind, grounded_event_ids_json, created_at, updated_at) "
                "VALUES ('diary-legacy-1', 'ws1', 'u1', 1, '2026-11-28', '晴', '[]', 'daily', '旧日记', '旧内容', 'none', '[]', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
            )
        )
        _apply_sqlite_additive_migrations(conn)

    with Session(engine) as db:
        diary = db.get(AgentDiaryEntry, "diary-legacy-1")
        assert diary is not None
        assert diary.agent_identity_id == "legacy-cat-1"

        # Now creating a second cat for the same (workspace_id, user_id) must succeed!
        second = create_agent_identity(
            db,
            workspace_id="ws1",
            user_id="u1",
            req=AgentIdentityCreateRequest(identity_name="新猫"),
        )
        all_cats = list(db.scalars(select(AgentSelfState).where(AgentSelfState.workspace_id == "ws1")))
        assert len(all_cats) == 2
        assert {c.identity_name for c in all_cats} == {"老猫", "新猫"}
        assert second.id != "legacy-cat-1"
