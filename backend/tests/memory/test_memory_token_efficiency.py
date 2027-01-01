"""Regression tests for memory token-efficiency and wasted-work fixes."""

from __future__ import annotations

import hashlib
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from sqlalchemy import create_engine, event, insert, select
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.config import get_settings
from app.core.database import Base
from app.core.errors import AppError
from app.core.scheduler import _stale_profile_owner_ids, _sweep_workspace_ids
from app.domain import im_models  # noqa: F401 - register channel tables for isolated management counts
from app.domain import models as m
from app.domain.memory_event_models import (
    MemoryProjectionOutbox,
    MemoryScopeContext,
    MemorySearchDocument,
)
from app.domain.schemas.context_builds import ContextBuildRequest
from app.domain.schemas.management import MemoryCreateRequest, MemoryDraftCreateRequest, MemoryDraftDecisionRequest
from app.providers.local.memory import LocalWorkspaceMemoryProvider
from app.providers.remote.openai import ProviderHTTPError
from app.services import memory_enhancement as enhancement
from app.services.context_builder import ContextBuilder
from app.services.memory import MemoryService
from app.services.memory_event_ingestor import MemoryEventIngestor
from app.services.memory_profile import (
    MemoryProfileService,
    _parse_refresh_failure_meta,
    _profile_failure_cooldown,
)
from app.services.memory_retrieval import MemoryHybridRetriever
from app.services.memory_router import MemoryRouter

TENANT = "t-eff"
WORKSPACE = "ws-eff"
ACTOR = "u-eff"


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
                name="efficiency",
            )
        )
        session.add(
            m.WorkspaceSetting(
                workspace_id=WORKSPACE,
                key=enhancement.MEMORY_POLICY_KEY,
                value={"workspace_enabled": True},
            )
        )
        session.add(
            m.ChatSession(
                id="s1",
                workspace_id=WORKSPACE,
                title="session 1",
                memory_enabled=True,
                memory_learning_enabled=True,
                updated_at=m.utc_now() - timedelta(minutes=30),
            )
        )
        session.add(
            m.ChatSession(
                id="s2",
                workspace_id=WORKSPACE,
                title="session 2",
                memory_enabled=True,
                memory_learning_enabled=True,
                updated_at=m.utc_now() - timedelta(minutes=30),
            )
        )
        session.commit()
        yield session
    engine.dispose()


def test_retention_probe_is_scoped_fresh_and_does_not_open_the_vault(db, tmp_path):
    workspace = db.get(m.Workspace, WORKSPACE)
    now = m.utc_now()
    db.add(m.Workspace(id="other", tenant_id=TENANT, owner_user_id=ACTOR, name="second"))
    db.add_all([
        m.MemoryDraft(id="due", workspace_id=WORKSPACE, created_by="memory_extraction", created_at=now-timedelta(days=30)),
        m.MemoryDraft(id="manual", workspace_id=WORKSPACE, created_by="user", created_at=now-timedelta(days=32)),
        m.MemoryDraft(id="elsewhere", workspace_id="other", created_by="memory_extraction", created_at=now-timedelta(days=33)),
    ])
    db.commit()
    service = MemoryService(db, workspace, ACTOR, LocalWorkspaceMemoryProvider(tmp_path, WORKSPACE), tmp_path)
    queries = []
    def observe(conn, cursor, statement, *args):
        queries.append(statement)
    event.listen(db.get_bind(), "before_cursor_execute", observe)
    try:
        assert service.purge_expired(now=now-timedelta(microseconds=1))["expired_drafts_closed"] == 0
        assert len(queries) == 1
        assert service.purge_expired(now=now)["expired_drafts_closed"] == 1
        assert not (tmp_path / WORKSPACE / ".recovery-keys").exists()
        assert db.get(m.MemoryDraft, "manual").status == db.get(m.MemoryDraft, "elsewhere").status == "PENDING"
        assert db.get(m.MemoryDraft, "due").status == "REJECTED"
    finally:
        event.remove(db.get_bind(), "before_cursor_execute", observe)


def test_recovery_and_audit_deadlines_wake_independently(db, tmp_path):
    service = MemoryService(db, db.get(m.Workspace, WORKSPACE), ACTOR,
                            LocalWorkspaceMemoryProvider(tmp_path, WORKSPACE), tmp_path)
    now = m.utc_now()
    payload, key = service.vault.encrypt("retired", {"item": "synthetic"})
    db.add(m.MemoryDeletionRecovery(id="recovery", workspace_id=WORKSPACE, memory_id="retired",
        encrypted_payload=payload, key_relative_path=key, recoverable_until=now,
        audit_retention_until=now+timedelta(days=2)))
    db.add(m.MemoryJournalEntry(id="entry", workspace_id=WORKSPACE, memory_id="retired", revision=1,
        operation="DELETE", provider_id="local", content_hash="test", payload={"item": "synthetic"},
        audit_retention_until=now+timedelta(days=1)))
    db.commit()
    assert service.purge_expired(now=now-timedelta(microseconds=1))["content_keys_destroyed"] == 0
    assert service.vault.key_exists("retired")
    assert service.purge_expired(now=now)["content_keys_destroyed"] == 1
    assert not service.vault.key_exists("retired")
    db.expire_all()
    assert db.get(m.MemoryJournalEntry, "entry").payload == {}
    assert db.get(m.MemoryDeletionRecovery, "recovery").encrypted_payload is None
    assert service.purge_expired(now=now+timedelta(days=1))["journal_entries_removed"] == 1
    assert db.get(m.MemoryDeletionRecovery, "recovery") is not None
    service.purge_expired(now=now+timedelta(days=2))
    assert db.get(m.MemoryDeletionRecovery, "recovery") is None


def _add_user_message(db: Session, session_id: str, message_id: str, content: str, *, minutes_ago: int = 30) -> m.Message:
    msg = m.Message(
        id=message_id,
        workspace_id=WORKSPACE,
        session_id=session_id,
        role="user",
        status="completed",
        content=content,
        created_at=m.utc_now() - timedelta(minutes=minutes_ago),
    )
    db.add(msg)
    db.commit()
    return msg


def test_empty_context_builder_returns_zero_tokens_and_empty_prompt(db: Session) -> None:
    scope = MemoryScopeContext(
        tenant_id=TENANT,
        principal_user_id=ACTOR,
        workspace_id=WORKSPACE,
        conversation_id="s1",
    )
    built = ContextBuilder(
        db, MemoryRouter(MemoryHybridRetriever(db), db=db)
    ).build(scope, ContextBuildRequest(query="你好", token_budget=2000))
    assert built.prompt_block == ""
    assert built.view.total_tokens == 0
    assert built.view.provider_messages == []
    assert built.view.manifest_status == "excluded"


@pytest.mark.parametrize(
    "utterance",
    [
        "你好",
        "你是谁",
        "用svg画出来",
        "请阅读并结合附件内容回答。",
    ],
)
def test_low_signal_extraction_skips_llm_and_advances_cursor(
    db: Session, monkeypatch: pytest.MonkeyPatch, utterance: str
) -> None:
    workspace = db.get(m.Workspace, WORKSPACE)
    msg = _add_user_message(db, "s1", f"m-{hashlib.md5(utterance.encode()).hexdigest()[:8]}", utterance)

    def forbidden(*_args, **_kwargs):
        pytest.fail("Low-signal message must not contact extraction LLM")

    monkeypatch.setattr(enhancement, "model_provider_for_workspace", forbidden)
    result = enhancement.extract_session_memories(
        db, workspace, "s1", get_settings(), actor_id=ACTOR, force=False
    )
    assert result["status"] == "ok"
    assert result["completion_reason"] == "skipped_low_signal"
    assert result["drafts_created"] == 0
    state = db.scalar(
        select(m.MemoryExtractionState).where(
            m.MemoryExtractionState.workspace_id == WORKSPACE,
            m.MemoryExtractionState.session_id == "s1",
        )
    )
    assert state is not None
    assert state.last_message_id == msg.id
    assert state.last_status == "skipped_low_signal"


@pytest.mark.parametrize("force", [False, True])
def test_filtered_batch_never_dispatches_or_skips_next_assertion(db, monkeypatch, force):
    workspace = db.get(m.Workspace, WORKSPACE)
    blocked = _add_user_message(db, "s1", "blocked", "请勿记住我的笔记名称是临时样本。")
    monkeypatch.setattr(enhancement, "_background_json_model", lambda *a, **kw: pytest.fail("Empty extraction"))
    result = enhancement.extract_session_memories(db, workspace, "s1", get_settings(), actor_id=ACTOR, force=force)
    assert result["completion_reason"] == "no_eligible_evidence"
    db.expire_all()
    assert db.scalar(select(m.MemoryExtractionState.last_message_id)) == blocked.id
    assert db.scalar(select(m.MemoryEvidence.id)) is None
    assert db.scalar(select(m.UsageEvent.id)) is None
    new = _add_user_message(db, "s1", "new", "我更喜欢图解。", minutes_ago=1)
    state = db.scalar(select(m.MemoryExtractionState))
    assert enhancement._new_messages_since(db, WORKSPACE, "s1", state) == [new]
    assert not enhancement._is_low_signal_extraction_batch([new], {})
    assert set(enhancement._user_evidence_for_messages(db, WORKSPACE, [blocked, new])) == {new.id}


def test_extraction_prompt_prefix_is_cache_stable_and_caps_existing_records(db: Session) -> None:
    session = db.get(m.ChatSession, "s1")
    for idx in range(25):
        db.add(
            m.MemoryRecord(
                id=f"mem-{idx:02d}",
                workspace_id=WORKSPACE,
                namespace="workspace",
                record_kind="semantic_memory",
                title=f"数据库索引知识 {idx}" if idx == 20 else f"普通记录 {idx}",
                content_hash=f"hash-{idx}",
                relative_path=f"topics/mem-{idx:02d}.md",
                state="active",
                updated_at=m.utc_now() - timedelta(minutes=idx),
            )
        )
        db.add(m.MemoryRevision(memory_id=f"mem-{idx:02d}", workspace_id=WORKSPACE, revision=1,
            title=f"记录 {idx}", content=f"记录内容 {idx}", content_hash=f"hash-{idx}", actor_id="owner", is_active=True))
    db.commit()

    records, lines = enhancement._existing_memory_context(
        db, WORKSPACE, "s1", query_text="我最近在复习数据库索引"
    )
    assert len(records) == 25
    prompt_lines = [line for line in lines.splitlines() if line.strip()]
    assert len(prompt_lines) == enhancement._EXISTING_MEMORY_PROMPT_CAP
    # Relevant record (#20) is ranked into the prompt window despite older timestamp.
    assert any("mem-20" in line for line in prompt_lines)

    p1 = enhancement._extraction_prompt(
        "<evidence id='e1'>内容一</evidence>",
        lines,
        session,
        observed_date="2026-11-26",
    )
    p2 = enhancement._extraction_prompt(
        "<evidence id='e2'>内容二</evidence>",
        lines,
        session,
        observed_date="2026-11-27",
    )
    # Static rules prefix before "会话上下文：" must be byte-identical for prefix caching.
    marker = "会话上下文："
    assert p1.index(marker) == p2.index(marker)
    assert p1[: p1.index(marker)] == p2[: p2.index(marker)]


def test_cross_session_pending_dedup_and_retention_expiry(
    db: Session, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = db.get(m.Workspace, WORKSPACE)
    # Existing PENDING draft in session s1.
    db.add(
        m.MemoryDraft(
            id="draft-s1",
            workspace_id=WORKSPACE,
            session_id="s1",
            operation="CREATE",
            memory_type="learning_preference",
            title="偏好以流式 SVG 方式即时绘制图表",
            content="用户偏好以流式 SVG 方式即时绘制图表",
            status="PENDING",
            confidence=0.6,
            created_by="memory_extraction",
            created_at=m.utc_now() - timedelta(days=2),
        )
    )
    # Expired PENDING draft (>30 days old).
    db.add(
        m.MemoryDraft(
            id="draft-old",
            workspace_id=WORKSPACE,
            session_id="s1",
            operation="CREATE",
            memory_type="event_summary",
            title="三十天前的未确认草稿",
            content="用户三十天前看过一次视频",
            status="PENDING",
            confidence=0.5,
            created_by="memory_extraction",
            created_at=m.utc_now() - timedelta(days=35),
        )
    )
    db.commit()

    # Session s2 proposes a near-duplicate of draft-s1: must be skipped.
    content_s2 = "我更偏好以流式 SVG 方式绘制图表来学习"
    _add_user_message(db, "s2", "m-s2", content_s2)
    ev = enhancement._user_evidence_for_messages(
        db, WORKSPACE, [db.get(m.Message, "m-s2")]
    )["m-s2"]
    model = SimpleNamespace(
        available=True,
        provider_id="fake",
        model_id="fake",
        remote_capability=False,
        last_usage={"input_tokens": 100, "output_tokens": 50},
        max_output_tokens=2048,
        generate_json=lambda *_: {
            "has_more": False,
            "memories": [
                {
                    "operation": "CREATE",
                    "memory_type": "learning_preference",
                    "title": "偏好流式 SVG 方式绘制图表",
                    "content": "用户偏好以流式 SVG 方式绘制图表",
                    "confidence": 0.6,
                    "evidence_ids": [ev.id],
                    "source_quote": content_s2,
                }
            ],
        },
    )
    monkeypatch.setattr(enhancement, "model_provider_for_workspace", lambda *a, **kw: model)
    monkeypatch.setattr(
        enhancement,
        "memory_provider_for_workspace",
        lambda *a, **kw: LocalWorkspaceMemoryProvider(tmp_path, WORKSPACE),
    )
    monkeypatch.setattr(enhancement, "BillingService", MagicMock())

    model.generate_json = MagicMock(side_effect=model.generate_json)
    result = enhancement.extract_session_memories(
        db, workspace, "s2", get_settings(), actor_id=ACTOR, force=True
    )
    assert result["status"] == "ok"
    assert result["drafts_created"] == 0
    assert result["skipped"] == 1
    prompt = model.generate_json.call_args.args[0]
    assert "偏好以流式 SVG 方式即时绘制图表" not in prompt
    assert "三十天前的未确认草稿" not in prompt

    # Retention closes the >30d draft while leaving the 2d draft PENDING.
    service = MemoryService(
        db, workspace, ACTOR, LocalWorkspaceMemoryProvider(tmp_path, WORKSPACE), tmp_path
    )
    purged = service.purge_expired()
    assert purged["expired_drafts_closed"] == 1
    assert db.get(m.MemoryDraft, "draft-old").status == "REJECTED"
    assert db.get(m.MemoryDraft, "draft-old").rejection_reason == "expired_unreviewed"
    assert db.get(m.MemoryDraft, "draft-s1").status == "PENDING"


def test_draft_owner_limits_list_count_and_atomic_decisions(db, tmp_path):
    workspace = db.get(m.Workspace, WORKSPACE)
    workspace.workspace_kind = "shared"
    db.commit()
    def service(actor):
        return MemoryService(db, workspace, actor, LocalWorkspaceMemoryProvider(tmp_path, WORKSPACE), tmp_path)
    a, b = service(ACTOR), service("second")
    def draft(owner, title):
        return owner.create_draft(MemoryDraftCreateRequest(session_id="s1", branch_session_id="s2",
            created_by="second", structured_payload={"subject_user_id": "second"}, title=title, content=title))
    first, second = draft(a, "第一份分支笔记"), draft(b, "第二份分支笔记")
    assert db.get(m.MemoryDraft, first.id).subject_user_id == ACTOR
    assert [d.id for d in a.list_drafts()] == [first.id]
    assert [d.id for d in b.list_drafts()] == [second.id]
    assert a.management_counts()["pending"]["drafts"] == b.management_counts()["pending"]["drafts"] == 1
    reject = MemoryDraftDecisionRequest(decision="reject")
    for operation in (lambda: b.get_draft(first.id), lambda: b.decide_draft(first.id, reject),
                      lambda: b.decide_drafts_batch([second.id, first.id], reject)):
        with pytest.raises(AppError) as error:
            operation()
        assert error.value.code == "not_found"
    db.expire_all()
    assert a.get_draft(first.id).status == b.get_draft(second.id).status == "PENDING"
    assert a.decide_draft(first.id, reject).status == "REJECTED"


def test_legacy_draft_requires_unambiguous_successful_actor_in_shared_workspaces(db, tmp_path):
    workspace = db.get(m.Workspace, WORKSPACE)
    for key in ("unknown", "only-other", "ambiguous", "ours"):
        db.add(m.MemoryDraft(id=key, workspace_id=WORKSPACE, created_by=ACTOR))
    for key, actor, result in [("ambiguous", ACTOR, "success"), ("ambiguous", "other", "success"),
                               ("only-other", "other", "success"), ("ours", ACTOR, "success"), ("ours", "other", "failed")]:
        db.add(m.AuditEvent(workspace_id=WORKSPACE, actor_id=actor, action="memory.draft.create",
                            resource_type="memory_draft", resource_id=key, outcome=result))
    db.commit()
    def visible(actor):
        svc = MemoryService(db, workspace, actor, LocalWorkspaceMemoryProvider(tmp_path, WORKSPACE), tmp_path)
        return {d.id for d in svc.list_drafts()}
    assert visible(ACTOR) == {"unknown", "ours"}
    workspace.workspace_kind = "shared"
    db.commit()
    assert visible(ACTOR) == {"ours"}
    assert visible("other") == {"only-other"}


def test_pending_local_dedup_is_limited_to_live_same_subject_scope(db):
    workspace, origin, destination = db.get(m.Workspace, WORKSPACE), db.get(m.ChatSession, "s1"), db.get(m.ChatSession, "s2")
    db.add(m.MemoryDraft(id="private", workspace_id=WORKSPACE, session_id="s1", subject_user_id=ACTOR,
                         title="private", content="private", created_by="memory_extraction"))
    db.commit()
    def eligible(actor=ACTOR):
        return enhancement._local_pending_entries(db, workspace, actor, destination)
    assert len(eligible()) == 1 and not eligible("other")
    for row, field, value in ((origin, "memory_enabled", False), (origin, "memory_recall_enabled", False),
                              (origin, "memory_learning_enabled", False), (origin, "writeback_policy", "manual_only"),
                              (origin, "parent_session_id", "s2"), (origin, "project_id", "project"),
                              (origin, "context_capsule", {"im_channel": "room"}), (destination, "memory_recall_enabled", False)):
        old = getattr(row, field)
        setattr(row, field, value)
        db.commit()
        assert not eligible(), field
        setattr(row, field, old)
        db.commit()
    assert len(eligible()) == 1


def test_extraction_hash_and_prompt_share_project_subject_and_recall_boundaries(db, tmp_path):
    workspace, origin, destination = db.get(m.Workspace, WORKSPACE), db.get(m.ChatSession, "s1"), db.get(m.ChatSession, "s2")
    origin.project_id = "course"
    db.commit()
    service = MemoryService(db, workspace, ACTOR, LocalWorkspaceMemoryProvider(tmp_path, WORKSPACE), tmp_path)
    created = service.create(MemoryCreateRequest(title="笔记本编号", content="我的笔记本编号是蓝册十九号。"), source_session_id="s1")
    record = db.get(m.MemoryRecord, created.id)
    assert record.project_id == "course"
    def check(expected, actor=ACTOR):
        records, lines = enhancement._existing_memory_context(db, WORKSPACE, "s2", subject=actor)
        hashes = enhancement._eligible_extraction_records(db, WORKSPACE, "s2", actor, hashes={record.content_hash})
        assert bool(records) == bool(lines) == bool(hashes) == expected
    check(False)
    destination.project_id = "course"
    db.commit()
    check(True)
    check(False, "other")
    destination.memory_recall_enabled = False
    db.commit()
    check(False)


def test_sqlite_draft_owner_migration_keeps_old_rows_unattributed(db):
    from app.core.migrations import _memory_draft_owner
    db.add(m.MemoryDraft(id="historical", workspace_id=WORKSPACE, title="before"))
    db.commit()
    conn = db.connection()
    conn.exec_driver_sql("ALTER TABLE memory_drafts DROP COLUMN subject_user_id")
    _memory_draft_owner(conn)
    _memory_draft_owner(conn)
    assert conn.exec_driver_sql("SELECT title,subject_user_id FROM memory_drafts").one() == ("before", None)


@pytest.mark.parametrize("prefix", ["请记住，", "帮我记住, ", "记住：", "请你帮我记住: "])
def test_explicit_save_prefix_does_not_change_fact_or_polarity(db, tmp_path, prefix):
    from app.services.memory_safety import extraction_source_reason
    body = "我的课题方向是信息检索。"
    negative = "我不喜欢复杂图表。"
    first = _add_user_message(db, "s1", "first", prefix+body)
    second = _add_user_message(db, "s1", "second", prefix+negative)
    ev = enhancement._user_evidence_for_messages(db, WORKSPACE, [first, second])
    assert ev["first"].profile_eligible and ev["second"].profile_eligible
    service = MemoryService(db, db.get(m.Workspace, WORKSPACE), ACTOR, LocalWorkspaceMemoryProvider(tmp_path, WORKSPACE), tmp_path)
    draft = service.create_draft(MemoryDraftCreateRequest(content=body, created_by="memory_extraction",
        auto_commit=True, confidence=.98, session_id="s1", structured_payload={"source_quote":prefix+body,
        "evidence_ids":[ev["first"].id], "atom_schema_version":1}))
    assert draft.status == "COMMITTED" and draft.title == body
    assert extraction_source_reason(db,WORKSPACE,[ev["first"].id],content="我的课题方向是信息检索2。",
        source_quote=prefix+body,session_id="s1")
    assert extraction_source_reason(db,WORKSPACE,[ev["second"].id],content="我喜欢复杂图表。",
        source_quote=prefix+negative,session_id="s1") == "NEGATION_MISMATCH"


@pytest.mark.parametrize("scope", ["session", "workspace", "legacy"])
def test_reenable_never_replays_paused_sources_or_discards_prior_authorized_ones(db,tmp_path,scope):
    from app.domain.schemas.management import MemoryPolicyUpdateRequest, SettingUpdateRequest
    from app.services.workspace_settings import SettingsService
    from app.services.memory_safety import extraction_source_reason
    service = MemoryService(db, db.get(m.Workspace, WORKSPACE), ACTOR, LocalWorkspaceMemoryProvider(tmp_path, WORKSPACE), tmp_path)
    legacy = SettingsService(db, WORKSPACE, ACTOR)
    def switch(enabled):
        if scope == "session":
            service.update_policy(MemoryPolicyUpdateRequest(session_id="s1", session_learning_enabled=enabled))
        elif scope == "workspace":
            service.update_policy(MemoryPolicyUpdateRequest(workspace_learning_enabled=enabled))
        else:
            legacy.update("memory.shared_policy", SettingUpdateRequest(value={"workspace_enabled":enabled}))
    service.update_policy(MemoryPolicyUpdateRequest(auto_confirm_all=False, dream_enabled=False))
    _add_user_message(db, "s1", "old", "我的课题方向是信息检索。")
    switch(False)
    paused = _add_user_message(db, "s1", "paused", "我的项目代号是晨曦计划。",minutes_ago=0)
    _add_user_message(db, "s2", "peer", "我的课程名称是数理逻辑。", minutes_ago=0)
    switch(True)
    until = db.scalar(select(m.MemoryLearningPause.until).where(m.MemoryLearningPause.until.is_not(None)))
    db.add(m.Message(id="boundary",workspace_id=WORKSPACE,session_id="s1",role="user",status="completed",
                     created_at=until,content="我的练习册名称是停用样本。"))
    _add_user_message(db, "s1", "after", "我的课题方向是测试技术。",minutes_ago=-1)
    policy = service.policy("s1")
    assert policy.policy_version == 3 and not policy.auto_confirm_all and not policy.dream_enabled
    assert policy.effective_learning_enabled
    assert [r.id for r in enhancement._new_messages_since(db,WORKSPACE,"s1",None)] == ["old","after"]
    assert bool(enhancement._new_messages_since(db,WORKSPACE,"s2",None)) == (scope=="session")
    assert not enhancement._user_evidence_for_messages(db, WORKSPACE, [paused])
    evidence = m.MemoryEvidence(workspace_id=WORKSPACE, source_kind="user_statement",source_id=paused.id,
        message_id=paused.id,authorship="user",profile_eligible=True,excerpt=paused.content,
        content_hash=hashlib.sha256(paused.content.encode()).hexdigest())
    db.add(evidence)
    db.flush()
    assert extraction_source_reason(db,WORKSPACE,[evidence.id],content=paused.content,
        source_quote=paused.content,session_id="s1") == "invalid_source_message"
    with pytest.raises(AppError):
        legacy.require_agent_writable("memory.shared_policy")


def test_deleted_cursor_does_not_skip_same_timestamp_successors(db):
    now = m.utc_now()
    for key in ("before", "next"):
        db.add(m.Message(id=key, workspace_id=WORKSPACE, session_id="s1", role="user",
                         status="completed", created_at=now, content="message"))
    db.commit()
    state = SimpleNamespace(last_message_id="deleted", last_message_at=now)
    assert [r.id for r in enhancement._new_messages_since(db, WORKSPACE, "s1", state)] == ["next"]


@pytest.mark.parametrize("change", ["none", "revoke", "edit"])
def test_background_summary_obeys_source_fence_before_and_after_generation(db, monkeypatch, change):
    workspace = db.get(m.Workspace, WORKSPACE)
    session = db.get(m.ChatSession, "s1")
    db.add(m.WorkspaceSetting(workspace_id=WORKSPACE, key=enhancement.MEMORY_ENHANCEMENT_KEY,
        value={"summarization": {"enabled": True, "provider_id": "local", "model_id": "digest"}}))
    now = m.utc_now()
    db.add(m.MemoryLearningPause(workspace_id=WORKSPACE, session_id="s1", since=now-timedelta(minutes=5), until=now))
    _add_user_message(db, "s1", "paused", "PAUSED_SAMPLE", minutes_ago=2)
    allowed = _add_user_message(db, "s1", "allowed", "APPROVED_SAMPLE" + '完整上下文。'*350 + 'TAIL_AFTER_LIMIT', minutes_ago=10)
    db.add(m.Message(id="reply", workspace_id=WORKSPACE, session_id="s1", role="assistant", status="completed",
                     content="EXCLUDED_REPLY", parent_message_id="paused", created_at=now+timedelta(seconds=5)))
    db.commit()
    prompts, billed = [], []

    def generate(prompt, *_):
        assert 'TAIL_AFTER_LIMIT' in prompt
        prompts.append(prompt)
        if change == "revoke":
            session.memory_learning_enabled = False
        elif change == "edit":
            allowed.content = "changed"
        db.commit()
        return {"summary": "review"}

    provider = SimpleNamespace(available=True, provider_id="local", model_id="digest", generate_json=generate,
                               last_usage={"input_tokens": 123})
    monkeypatch.setattr(enhancement, "_background_json_model", lambda *a, **kw: (provider, False))
    monkeypatch.setattr(enhancement.BillingService, "preflight_model_call", lambda *a, **kw: object())
    monkeypatch.setattr(enhancement.BillingService, "record_usage", lambda *a, **kw: billed.append(kw["input_tokens"]))
    session.memory_recall_enabled = False
    db.commit()
    result = enhancement.summarize_session_context(db, workspace, "s1", get_settings(), force=True)
    assert len(prompts) == 1 and billed == [123]
    assert "APPROVED_SAMPLE" in prompts[0] and "PAUSED_SAMPLE" not in prompts[0] and "EXCLUDED_REPLY" not in prompts[0]
    assert enhancement.current_memory_summary(db, workspace, "s1", ACTOR) is None
    if change != "none":
        assert result["status"] == "policy_disabled" and db.scalar(select(m.ContextSummary)) is None
        return
    assert result["status"] == "ok" and result["summary"]["source_message_ids"] == ["allowed"]
    session.memory_recall_enabled = True
    db.commit()
    assert enhancement.current_memory_summary(db, workspace, "s1", ACTOR).summary == "review"
    assert enhancement.current_memory_summary(db, workspace, "s1", "another") is None
    allowed.content = "revised"
    db.commit()
    assert enhancement.current_memory_summary(db, workspace, "s1", ACTOR) is None
    session.memory_learning_enabled = False
    db.commit()
    assert enhancement.summarize_session_context(db, workspace, "s1", get_settings(), force=True)["status"] == "policy_disabled"
    assert len(prompts) == 1


def test_bulk_share_does_not_grant_channel_or_private_branch(db,tmp_path):
    from app.domain.schemas.management import MemoryPolicyUpdateRequest
    service = MemoryService(db, db.get(m.Workspace, WORKSPACE), ACTOR, LocalWorkspaceMemoryProvider(tmp_path, WORKSPACE), tmp_path)
    db.get(m.ChatSession,"s1").context_capsule = {"im_channel":"room"}
    db.add(m.ChatSession(id="branch",workspace_id=WORKSPACE,title="private",parent_session_id="s2",writeback_policy="manual_only"))
    db.commit()
    for enabled in (False,True):
        service.update_policy(MemoryPolicyUpdateRequest(all_sessions_shared=enabled))
    assert service.policy("s2").effective_learning_enabled
    for key in ("s1", "branch"):
        assert not service.policy(key).session_enabled


@pytest.fixture()
def embedding_db(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'vectors.sqlite'}")
    with engine.connect() as connection:
        connection.exec_driver_sql("PRAGMA journal_mode=WAL")
    Base.metadata.create_all(engine)
    try:
        with Session(engine, expire_on_commit=False) as session:
            session.add(m.Workspace(id=WORKSPACE, tenant_id=TENANT, owner_user_id=ACTOR, name="vectors"))
            session.commit()
            yield session
    finally:
        engine.dispose()


def _search(db, query):
    scope = MemoryScopeContext(tenant_id=TENANT, workspace_id=WORKSPACE, principal_user_id=ACTOR)
    return MemoryHybridRetriever(db).search(scope, query)


@pytest.mark.parametrize(('query', 'answer', 'noise'), [
    ('索引', '索引 蓝鲸', '索引 示例 格式 来源 地址 数据库 设计 原理 排序'),
    ('astro42', 'ＡＳＴＲＯ４２ 蓝鲸', '星际旅行'),
    ('二叉树', '以后请用中文回答', '星际旅行'),
])
def test_large_library_keeps_relevant_user_evidence_in_the_model_prompt(db, query, answer, noise):
    # Older projections may have neither FTS rows nor a projected usage_role.
    db.execute(insert(MemorySearchDocument), [dict(
        id=f'd{i:03}', tenant_id=TENANT, workspace_id=WORKSPACE, target_type='memory',
        target_id=f'noise-{i}', content_hash=f'h{i}', source_event_id=f'e{i}',
        content=f'{noise} {i}', importance=0.95,
    ) for i in range(150)])
    for key, text, revoked in [('verified', answer, False), ('revoked', query, True)]:
        digest = hashlib.sha256(text.encode()).hexdigest()
        db.add_all([
            m.MemoryRecord(id=key, workspace_id=WORKSPACE, tenant_id=TENANT, subject_user_id=ACTOR,
                           title='', content_hash=digest, relative_path=key, source='user',
                           evidence_ids=[f'proof-{key}'], auto_recall_suppressed=revoked),
            m.MemoryEvidence(id=f'proof-{key}', workspace_id=WORKSPACE, source_kind='user_memory_edit',
                             source_id=key, authorship='user', content_hash=digest, profile_eligible=True),
            m.MemoryRevision(workspace_id=WORKSPACE, memory_id=key, revision=1, title='',
                             content=text, content_hash=digest, actor_id=ACTOR),
            MemorySearchDocument(id=f'z-{key}', tenant_id=TENANT, workspace_id=WORKSPACE,
                                 subject_user_id=ACTOR, target_type='memory', target_id=key,
                                 content=text, content_hash=digest, source_event_id=f'event-{key}'),
        ])
    db.commit()
    scope = MemoryScopeContext(tenant_id=TENANT, workspace_id=WORKSPACE, principal_user_id=ACTOR)
    built = ContextBuilder(db, MemoryRouter(MemoryHybridRetriever(db))).build(
        scope, ContextBuildRequest(conversation_id='s1', query=query, token_budget=3000))
    assert [item.target_id for item in built.view.injected_memories][:1] == ['verified']
    assert answer in built.prompt_block and 'event-revoked' not in built.prompt_block


@pytest.mark.parametrize("prefix", ["", " ".join(f"term{i}" for i in range(35)) + " "])
def test_late_chinese_memory_survives_candidate_filtering_and_refill(db, prefix, seed_index_sources):
    def document(i, content, **kw):
        return dict(id=f"d{i:04}", tenant_id=TENANT, workspace_id=WORKSPACE,
                    target_type="memory", target_id=f"m{i}", content_hash=f"h{i}",
                    content=content, source_event_id=f"e{i}", **kw)

    db.execute(insert(MemorySearchDocument), [document(i, f"无关内容 {i}") for i in range(500)] + [
        document(i, "索引", metadata_json={"summary_eligibility": "excluded"}, importance=1)
        for i in range(500, 600)
    ] + [document(601, "索引", subject_user_id="someone-else"),
         document(602, "索引", status="deleted"), document(603, "索引")])
    seed_index_sources(db)
    db.commit()
    loaded = []

    @event.listens_for(db, "loaded_as_persistent")
    def track(session, obj):
        if isinstance(obj, MemorySearchDocument):
            loaded.append(obj.id)

    result = _search(db, prefix + "索引")
    assert [item.target_id for item in result.candidates] == ["m603"]
    assert len(loaded) == 101
    assert "d0601" not in loaded and "d0602" not in loaded


def test_optional_query_deadline_keeps_lexical_result_and_settles_late_call(embedding_db, monkeypatch, seed_index_sources):
    import threading

    db = embedding_db
    started, release, settled = threading.Event(), threading.Event(), threading.Event()

    class Slow:
        provider_id = "timeout-test"
        model_id = "vector"
        last_usage = {"input_tokens": 2}

        def embed(self, texts, *, role):
            assert role == "query" and texts == ["Rust ownership"]
            started.set()
            assert release.wait(5)
            return [[1.0, 0.0]]

    db.add_all([
        m.WorkspaceSetting(workspace_id=WORKSPACE, key=enhancement.MEMORY_ENHANCEMENT_KEY,
            value={"embedding": {"enabled": True, "provider_id": "timeout-test", "model_id": "vector"}}),
        MemorySearchDocument(tenant_id=TENANT, workspace_id=WORKSPACE, target_type="memory", target_id="slow",
            content_hash="h", source_event_id="ev", content="Rust ownership"),
        m.MemoryEmbedding(workspace_id=WORKSPACE, memory_id="slow", model_key="timeout-test:vector",
                          content_hash="h", dim=2, vector=[1.0, 0.0]),
    ])
    seed_index_sources(db)
    db.commit()
    monkeypatch.setattr(enhancement, "embedding_provider_for_workspace", lambda *a, **kw: Slow())
    monkeypatch.setattr(enhancement.BillingService, "preflight_model_call", lambda *a, **kw: object())
    monkeypatch.setattr(enhancement.BillingService, "record_usage", lambda *a, **kw: settled.set())
    try:
        result = _search(db, "Rust ownership")
        assert started.is_set() and not settled.is_set()
        assert result.degraded_modes == ("embedding_timeout",)
        assert result.candidates[0].target_id == "slow"
    finally:
        release.set()
    assert settled.wait(5)


def test_embedding_failure_releases_reservation_and_opens_circuit_breaker(
    embedding_db: Session, monkeypatch: pytest.MonkeyPatch, seed_index_sources
) -> None:
    db = embedding_db
    enhancement.reset_embedding_circuit_breaker()
    db.add(
        m.ProviderConfig(
            id="prov-embed",
            workspace_id=WORKSPACE,
            provider_type="ollama_embedding",
            display_name="Ollama-embedding",
            base_url="http://127.0.0.1:11434/v1",
            enabled=True,
            remote_capability=True,
        )
    )
    db.add(
        m.WorkspaceSetting(
            workspace_id=WORKSPACE,
            key=enhancement.MEMORY_ENHANCEMENT_KEY,
            value={
                "extraction": {"enabled": True, "provider_id": "", "model_id": "", "follow_conversation": False, "auto_commit": True},
                "embedding": {"enabled": True, "provider_id": "prov-embed", "model_id": "qwen3-embedding:0.6b", "semantic_weight": 0.8},
                "summarization": {"enabled": False, "provider_id": "", "model_id": "", "follow_conversation": False},
            },
        )
    )
    doc = MemorySearchDocument(
        id="doc-1",
        target_type="memory",
        target_id="mem-1",
        target_version=1,
        memory_layer="L3",
        memory_type="semantic_memory",
        subject="Rust",
        content="Rust ownership",
        tenant_id=TENANT,
        subject_user_id=ACTOR,
        workspace_id=WORKSPACE,
        status="active",
        sensitivity="normal",
        importance=0.8,
        confidence=0.9,
        source_event_id="evt-1",
        content_hash="h-1",
    )
    db.add(m.MemoryEmbedding(workspace_id=WORKSPACE, memory_id="mem-1", model_key="prov-embed:qwen3-embedding:0.6b",
                             content_hash="h-1", dim=2, vector=[1.0, 0.0]))
    db.add(doc)
    seed_index_sources(db)
    db.commit()

    embed_calls = {"count": 0}

    class FailingEmbedProvider:
        provider_id = "prov-embed"
        model_id = "qwen3-embedding:0.6b"
        last_usage: dict = {}

        def embed(self, _texts):
            embed_calls["count"] += 1
            raise ProviderHTTPError("Embedding request failed: [Errno 111] Connection refused")

    monkeypatch.setattr(
        enhancement,
        "embedding_provider_for_workspace",
        lambda *a, **kw: FailingEmbedProvider(),
    )

    with db.begin_nested():
        first = _search(db, "Rust ownership")
        assert db.in_nested_transaction()
    assert first.degraded_modes == ("embedding_unavailable",)
    assert first.candidates[0].target_id == "mem-1"
    assert embed_calls["count"] == 1
    usage_rows = list(
        db.scalars(
            select(m.UsageEvent).where(m.UsageEvent.feature == "memory_embedding")
        ).all()
    )
    assert len(usage_rows) == 1
    assert usage_rows[0].record_stage == "released"
    assert usage_rows[0].cost_status == "embedding_failed"

    # Second immediate call must short-circuit without calling provider or creating another reservation.
    second = _search(db, "Rust ownership")
    assert second.degraded_modes == ("embedding_circuit_open",)
    assert second.candidates == first.candidates
    assert embed_calls["count"] == 1
    assert (
        len(
            list(
                db.scalars(
                    select(m.UsageEvent).where(m.UsageEvent.feature == "memory_embedding")
                ).all()
            )
        )
        == 1
    )
    enhancement.reset_embedding_circuit_breaker()


def test_recall_backfill_checks_live_sources_and_reuses_canonical_hash(embedding_db, monkeypatch):
    db = embedding_db
    calls = []

    class Provider:
        provider_id, model_id = "backfill", "test-vector"
        remote_capability = False
        last_usage = {"input_tokens": 2}

        def embed(self, texts, *, role):
            calls.append((role, texts))
            return [[1.0, 0.0] for _ in texts]

    monkeypatch.setattr(enhancement, "embedding_provider_for_workspace", lambda *a, **kw: Provider())
    monkeypatch.setattr(enhancement.BillingService, "preflight_model_call", lambda *a, **kw: object())
    monkeypatch.setattr(enhancement.BillingService, "record_usage", lambda *a, **kw: None)
    db.add(m.WorkspaceSetting(workspace_id=WORKSPACE, key=enhancement.MEMORY_POLICY_KEY,
                              value={"workspace_enabled": True}))
    db.add(m.WorkspaceSetting(workspace_id=WORKSPACE, key=enhancement.MEMORY_ENHANCEMENT_KEY,
                              value={"embedding": {"enabled": True, "provider_id": Provider.provider_id,
                                                   "model_id": Provider.model_id}}))
    records = {}
    for key in ("ok", "revoked", "deleted", "private", "stale", "untrusted", "unrelated"):
        content = "索引" if key == "ok" else key
        record = m.MemoryRecord(id=key, workspace_id=WORKSPACE, tenant_id=TENANT, title="数据库",
                                content_hash="canonical-" + key, relative_path=key, revision=2)
        records[key] = record
        db.add_all([record, m.MemoryRevision(workspace_id=WORKSPACE, memory_id=key, title=record.title,
                                           revision=2, content=content, content_hash=record.content_hash, actor_id=ACTOR)])
    db.add(MemorySearchDocument(target_id="ok", content_hash="projection", subject="数据库", content="索引",
                                target_type="memory", workspace_id=WORKSPACE, tenant_id=TENANT, source_event_id="evt"))
    db.commit()
    targets = {key: row.content_hash for key, row in records.items() if key != "unrelated"}
    enhancement._enqueue_background_backfill_if_needed(db, WORKSPACE, targets, "backfill:test-vector")
    job = db.scalar(select(m.DurableJob).where(m.DurableJob.kind == enhancement.MEMORY_REINDEX_JOB_KIND))
    assert job.payload["recall_targets"] == targets
    records["revoked"].auto_recall_suppressed = True
    records["deleted"].deleted_at = m.utc_now()
    records["private"].sensitivity = "private"
    records["stale"].content_hash = "edited"
    records["untrusted"].structured_payload = {"provenance": {"authorship": "tool"}}
    db.commit()
    assert enhancement.run_memory_embedding_reindex_batch(db, job, get_settings())
    assert calls == [("document", ["数据库\n索引"])]
    result = _search(db, "加速查找")
    assert [item.target_id for item in result.candidates] == ["ok"]
    assert result.candidates[0].component_scores["semantic"] == 1.0
    assert calls[1:] == [("query", ["加速查找"])]


def test_semantic_only_evidence_survives_ineligible_high_similarity_documents(embedding_db, monkeypatch, seed_index_sources):
    db = embedding_db
    provider = SimpleNamespace(provider_id='quality', model_id='recall', dimensions=2)
    model_key = enhancement._resolved_model_key(db, WORKSPACE, provider.provider_id, provider.model_id, provider=provider)
    monkeypatch.setattr(enhancement, 'embedding_provider_for_workspace', lambda *a, **kw: provider)
    monkeypatch.setattr(enhancement, 'bounded_query_vector', lambda *a: ([1.0, 0.0], 'ok'))
    db.add(m.WorkspaceSetting(workspace_id=WORKSPACE, key=enhancement.MEMORY_ENHANCEMENT_KEY,
                              value={'embedding': {'enabled': True, 'provider_id': 'quality', 'model_id': 'recall'}}))
    for i in range(130):
        target = f'vector-{i}'
        good = i == 129
        db.add_all([
            MemorySearchDocument(tenant_id=TENANT, workspace_id=WORKSPACE, target_type='memory',
                                 target_id=target, content_hash=target, source_event_id='event-' + target,
                                 content='数据库索引' if good else f'旧资料 {i}',
                                 metadata_json={} if good else {'summary_eligibility': 'excluded'}),
            m.MemoryEmbedding(workspace_id=WORKSPACE, memory_id=target, dim=2, model_key=model_key,
                              content_hash=target, vector=[0.9, 0.3] if good else [1.0, 0.0]),
        ])
    seed_index_sources(db)
    db.commit()
    result = _search(db, '怎样加速查找')
    assert not result.degraded_modes
    assert [item.content for item in result.candidates] == ['数据库索引']
    assert result.candidates[0].component_scores['lexical'] == 0.0


def test_repeated_query_uses_the_same_vector_without_a_provider_call(embedding_db, monkeypatch, seed_index_sources):
    db = embedding_db
    calls = []

    class EmbedProvider:
        provider_id = "test-cache-provider"
        model_id = "test-cache-model"
        remote_capability = False
        last_usage = {"input_tokens": 4}

        def embed(self, texts):
            calls.append(texts)
            return [[1.0, 0.0] for _ in texts]

    monkeypatch.setattr(enhancement, "embedding_provider_for_workspace", lambda *a, **kw: EmbedProvider())
    monkeypatch.setattr(enhancement.BillingService, "preflight_model_call", lambda *a, **kw: object())
    monkeypatch.setattr(enhancement.BillingService, "record_usage", lambda *a, **kw: None)
    db.add(m.WorkspaceSetting(workspace_id=WORKSPACE, key=enhancement.MEMORY_ENHANCEMENT_KEY, value={
        "embedding": {"enabled": True, "provider_id": "test-cache-provider", "model_id": "test-cache-model", "semantic_weight": 0.8},
    }))
    doc = MemorySearchDocument(target_id="cache-test-doc", content_hash="v1", subject="数据库", content="索引",
                               target_type="memory", workspace_id=WORKSPACE, tenant_id=TENANT, source_event_id="evt")
    db.add_all([doc, m.MemoryEmbedding(workspace_id=WORKSPACE, memory_id=doc.target_id, dim=2,
               model_key="test-cache-provider:test-cache-model", content_hash="v1", vector=[1.0, 0.0])])
    seed_index_sources(db)
    db.commit()
    first = _search(db, "缓存测试")
    second = _search(db, "缓存测试")
    assert first.candidates == second.candidates
    assert first.candidates[0].component_scores["semantic"] == 1.0
    assert calls == [["缓存测试"]]
    doc.content_hash = "v2"
    doc.content = "索引和事务"
    record = db.get(m.MemoryRecord, doc.target_id)
    record.content_hash, record.revision = doc.content_hash, 2
    db.add(m.MemoryRevision(memory_id=record.id, workspace_id=WORKSPACE, revision=2, actor_id=ACTOR,
                            content_hash=doc.content_hash, title=doc.subject, content=doc.content))
    db.commit()
    stale = _search(db, "缓存测试")
    assert not stale.candidates and stale.degraded_modes == ("embedding_index_pending",)
    assert calls == [["缓存测试"]]


def test_scheduler_skips_ready_profile_with_stale_history_and_skips_eval_workspaces(
    db: Session,
) -> None:
    # Eval workspace should be excluded from background sweeps.
    db.add(
        m.Workspace(
            id="ws-eval",
            tenant_id=TENANT,
            owner_user_id="u-eval",
            name="eval sandbox",
        )
    )
    db.add(
        m.WorkspaceSetting(
            workspace_id="ws-eval",
            key="memory.eval_context",
            value={"workspace_id": "ws-eval"},
        )
    )
    # Owner u1 has v1=stale, v2=ready -> must NOT be selected.
    db.add(
        m.MemoryProfileSnapshot(
            workspace_id=WORKSPACE,
            owner_subject_id="u1",
            version=1,
            status="stale",
            source_fingerprint="fp1",
            stale_reason="superseded_by_new_profile",
        )
    )
    db.add(
        m.MemoryProfileSnapshot(
            workspace_id=WORKSPACE,
            owner_subject_id="u1",
            version=2,
            status="ready",
            source_fingerprint="fp2",
        )
    )
    # Owner u2 has latest v1=stale -> MUST be selected.
    db.add(
        m.MemoryProfileSnapshot(
            workspace_id=WORKSPACE,
            owner_subject_id="u2",
            version=1,
            status="stale",
            source_fingerprint="fp3",
        )
    )
    # Owner u3 has latest v2=failed -> must NOT be selected by stale scan.
    db.add(
        m.MemoryProfileSnapshot(
            workspace_id=WORKSPACE,
            owner_subject_id="u3",
            version=1,
            status="stale",
            source_fingerprint="fp4",
        )
    )
    db.add(
        m.MemoryProfileSnapshot(
            workspace_id=WORKSPACE,
            owner_subject_id="u3",
            version=2,
            status="failed",
            source_fingerprint="fp4",
            stale_reason="refresh_failed|1|permanent|HTTP 404|2026-11-26T00:00:00+00:00",
        )
    )
    db.commit()

    sweep_ids = _sweep_workspace_ids(db)
    assert WORKSPACE in sweep_ids
    assert "ws-eval" not in sweep_ids

    stale_owners = _stale_profile_owner_ids(db, WORKSPACE, limit=10)
    assert stale_owners == ["u2"]


def test_profile_failure_persistent_backoff_distinguishes_permanent_and_transient(
    db: Session,
) -> None:
    workspace = db.get(m.Workspace, WORKSPACE)
    service = MemoryProfileService(db, workspace, ACTOR, get_settings())

    # 1st transient failure -> 5 min backoff; 2nd -> 10 min backoff.
    service._note_refresh_failure(RuntimeError("temporary timeout"))
    snap = db.scalar(select(m.MemoryProfileSnapshot))
    attempts, permanent, failed_at = _parse_refresh_failure_meta(snap.stale_reason)
    assert attempts == 1 and not permanent and failed_at is not None
    assert _profile_failure_cooldown(attempts, permanent) == timedelta(seconds=300)

    service._note_refresh_failure(RuntimeError("temporary timeout"))
    db.refresh(snap)
    attempts, permanent, _ = _parse_refresh_failure_meta(snap.stale_reason)
    assert attempts == 2 and not permanent
    assert _profile_failure_cooldown(attempts, permanent) == timedelta(seconds=600)

    # Permanent HTTP 404 -> 24h backoff.
    service._note_refresh_failure(
        ProviderHTTPError("Provider returned HTTP 404", status_code=404)
    )
    db.refresh(snap)
    attempts, permanent, _ = _parse_refresh_failure_meta(snap.stale_reason)
    assert attempts == 3 and permanent
    assert _profile_failure_cooldown(attempts, permanent) == timedelta(seconds=86_400)


def test_outbox_producers_do_not_enqueue_unimplemented_profile_or_embedding() -> None:
    assert set(MemoryEventIngestor._outbox_kinds("memory.created")) == {
        "markdown",
        "mem0",
        "index",
    }
    assert set(MemoryEventIngestor._outbox_kinds("artifact.updated")) == {"index"}
