from __future__ import annotations

import asyncio
import hashlib
import threading
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.errors import AppError
from app.core.security import Principal
from app.domain.models import ActionItem, ChatSession, FileRecord, FileReference, Goal, Graph, GraphNode, Message, Project, ResourceACL, Roadmap, Workspace
from app.domain.models import BudgetPolicy, MessageControl, MessageStreamEvent, MessageVersion, UsageEvent
from app.providers.ports.model import ProviderStreamEvent
from app.providers.local.storage import LocalObjectStorageProvider
from app.providers.minio_storage import MinioObjectStorageProvider
from app.repositories.scoped import ScopedRepository
from app.services.authorization import AuthorizationService
from app.services.billing import BillingQuote, BillingService
from app.services.chat import ChatService
from app.services.file_browser import FileBrowser
from app.services.files import FileService
from app.services.stream_buffer import StreamCancellation
from app.services.usage import UsageService


@pytest.fixture
def env():
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        workspace = Workspace(id="w", tenant_id="t", owner_user_id="owner", name="Test")
        principal = Principal(user_id="owner", username="owner", tenant_id="t", session_id="auth")
        context = SimpleNamespace(workspace_id="w", workspace=workspace, principal=principal)
        yield db, context
    engine.dispose()


def files(db, count, *, prefix="file", workspace="w"):
    db.add_all([FileRecord(id=f"{prefix}-{i:05d}", workspace_id=workspace, original_name=f"{prefix}-{i}.txt",
        object_key=f"{workspace}/{prefix}/{i}", size_bytes=i + 1, sha256=f"{i:064x}",
        parse_capability="built_in") for i in range(count)])
    db.commit()
    db.expunge_all()


def test_snapshot_reads_only_the_last_cursor_of_the_requested_version(env):
    db, _ = env
    db.add(ChatSession(id="s", workspace_id="w", title="test"))
    db.add(Message(id="m", workspace_id="w", session_id="s", role="assistant", version=2))
    db.add_all([MessageVersion(id=f"v{i}", workspace_id="w", message_id="m", version=i, status="completed")
                for i in (1, 2)])
    db.add_all([MessageStreamEvent(id=f"e{i}", workspace_id="w", session_id="s", message_id="m",
        message_version_id="v1", sequence=i, event_type="part.delta", payload={"content": "x" * 256})
        for i in range(1000)])
    db.commit()
    db.expunge_all()
    sql, loaded = [], []
    def capture(conn, cursor, statement, *args):
        if "FROM message_stream_events" in statement:
            sql.append(statement.lower())
    event.listen(db.bind, "before_cursor_execute", capture)
    event.listen(db, "loaded_as_persistent", lambda _, row: loaded.append(row) if isinstance(row, MessageStreamEvent) else None)
    chat = ChatService(db, "w", "owner", SimpleNamespace())
    previous = chat.get_message_snapshot("s", "m", "v1")
    current = chat.get_message_snapshot("s", "m", "v2")
    assert (previous.last_event_id, previous.last_sequence) == ("e999", 999)
    assert (current.last_event_id, current.last_sequence) == (None, 0)
    assert not loaded and len(sql) == 2
    assert all("limit" in query and "payload" not in query and "workspace_id" in query for query in sql)


def test_retry_summary_and_history_share_one_timeline(env, monkeypatch):
    db, _ = env
    db.add(ChatSession(id="s", workspace_id="w", title="test"))
    start = datetime(2026, 2, 3, tzinfo=timezone.utc)
    for i, text in enumerate(("old question", "kept question", "retry target", "later message")):
        db.add(Message(id=f"u{i}", workspace_id="w", session_id="s", role="user", status="completed",
                       content=text, created_at=start + timedelta(seconds=i)))
    db.commit()
    chat = ChatService(db, "w", "owner", SimpleNamespace(provider_id="p", model_id="m"))
    reads = []
    original = chat._session_timeline
    def timeline(session_id):
        reads.append(session_id)
        return original(session_id)
    def summary(session_id, messages):
        assert [m.id for m in messages] == ["u0", "u1"]
        return SimpleNamespace(summary="earlier summary"), {"u0"}
    monkeypatch.setattr(chat, "_session_timeline", timeline)
    monkeypatch.setattr(chat, "_latest_prefix_summary", summary)
    monkeypatch.setattr(chat, "_recall_turn_memory", lambda *args, **kwargs: (None, {}))
    messages, _ = chat._build_structured_messages("s", "current question", history_before_message_id="u2")
    assert reads == ["s"]
    users = [m for m in messages if m.role == "user"]
    assert [m.context_kind for m in users] == ["history_summary", None, "turn_evidence", None]
    assert "earlier summary" in users[0].content
    assert users[1].content == "kept question"
    assert users[3].content == "current question"


def test_delta_checks_are_bounded_but_local_cancellation_is_immediate(env, monkeypatch):
    db, _ = env
    control = MessageControl(workspace_id="w", message_version_id="v")
    db.add(control)
    db.commit()
    chat = ChatService(db, "w", "owner", SimpleNamespace())
    now, reads = [5.0], []
    monkeypatch.setattr("app.services.stream_buffer.time", SimpleNamespace(monotonic=lambda: now[0]))
    def check():
        reads.append(now[0])
        return chat._is_version_cancelled("v")
    cancelled = StreamCancellation(check)
    delta = ProviderStreamEvent("text_delta", content="x")
    assert not any(cancelled.on_event(delta) for _ in range(1000))
    assert not cancelled.on_event(ProviderStreamEvent("reasoning_delta", content="x"))
    assert len(reads) == 1
    assert not cancelled.on_event(ProviderStreamEvent("tool_calls"))
    assert not cancelled()
    assert len(reads) == 3
    with Session(db.bind) as other:
        other.get(MessageControl, "v").cancel_requested = True
        other.commit()
    assert cancelled.on_event(delta)
    assert len(reads) == 4


def test_external_cancellation_and_deleted_controls_are_rechecked(env, monkeypatch):
    db, _ = env
    db.add(MessageControl(workspace_id="w", message_version_id="v"))
    db.commit()
    chat = ChatService(db, "w", "owner", SimpleNamespace())
    now = [1.0]
    monkeypatch.setattr("app.services.stream_buffer.time", SimpleNamespace(monotonic=lambda: now[0]))
    cancelled = StreamCancellation(lambda: chat._is_version_cancelled("v"))
    delta = ProviderStreamEvent("text_delta", content="x")
    assert not cancelled.on_event(delta)
    # A Core write bypasses mapper notifications, as would a different process.
    db.execute(MessageControl.__table__.update().values(cancel_requested=True))
    db.commit()
    now[0] += 0.051
    assert cancelled.on_event(delta)
    db.execute(MessageControl.__table__.delete())
    db.commit()
    assert cancelled()


def test_library_status_aggregates_do_not_call_python_per_suffix(env):
    db, context = env
    files(db, 100)
    records = list(db.scalars(select(FileRecord).order_by(FileRecord.id)))
    records[0].original_name = "\u00c9tude.PnG"
    records[1].original_name = "other.JPG"
    records[1].parse_status = "failed"
    records[2].original_name = "report.TAR.GZ"
    records[3].original_name = "test.Mp3"
    records[4].original_name = "report.pdf"
    records[4].mime_type = "image/jpeg"
    records[5].mime_type = "video/mp4"
    records[6].original_name = "picture.jpg"
    records[6].mime_type = "application/pdf"
    db.commit()
    browser = FileBrowser(db, context)
    calls = []
    def lower(value):
        calls.append(value)
        return value.lower()
    db.connection().connection.driver_connection.create_function("lg_file_lower", 1, lower, deterministic=True)
    page = browser.page(status="attachment")
    assert page["counts"] == {"attachment": 4, "pending": 95, "failed": 1, "all": 100}
    assert page["total_count"] == len(page["items"]) == 4
    assert {item.id for item in page["items"]} == {records[i].id for i in (0, 2, 3, 5)}
    assert page["total_bytes"] == 5050
    assert browser.page(category="image")["total_count"] == 2
    assert browser.page(category="archive")["total_count"] == 1
    assert not calls
    assert browser.page(q="\u00e9tude", category="image")["total_count"] == 1


def test_usage_summary_keeps_precision_scope_and_breakdowns_without_loading_entities(env):
    db, _ = env
    start = datetime(2026, 2, 3, tzinfo=timezone.utc)
    def add(**changes):
        values = dict(workspace_id="w", provider_id="local_mock", model_id="m", feature="chat", currency="USD",
                      created_at=start, input_tokens=10, cached_input_tokens=2, cache_creation_input_tokens=1,
                      output_tokens=4, reasoning_tokens=3, total_tokens=14, cost_status="priced",
                      cost_amount="0.00000000000000000000000000001", usage_units={"cached_input_tokens": 2,
                      "cache_creation_input_tokens": 1}, pricing_snapshot={"cost_components": {"cache_write:12h": "0.2"}})
        db.add(UsageEvent(**{**values, **changes}))
    add()
    add(archived_at=start)
    add(model_id="other", cost_status="provider_reported", cost_amount="5", usage_units={"cache_status": "invalid"},
        created_at=start + timedelta(days=1, microseconds=-1))
    add(cost_amount=None, cost_status="unpriced", reserved_amount="0.03", created_at=start + timedelta(days=1))
    add(record_stage="reserved", reserved_amount="0.1")
    add(record_stage="released", reserved_amount="100")
    add(currency=None)
    add(currency=None, cost_status="non_billable")
    add(workspace_id="other")
    add(currency="CNY")
    db.commit()
    db.expunge_all()
    loaded = []
    event.listen(db, "loaded_as_persistent", lambda _, row: loaded.append(row) if isinstance(row, UsageEvent) else None)
    service = UsageService(db, "w")
    summary = service.summary()
    assert not loaded
    assert (summary.attempts, summary.unpriced_events, summary.unknown_currency_events) == (4, 1, 1)
    assert (summary.cost_amount, summary.reserved_amount) == ("5.00000000000000000000000000002", "0.13")
    assert (summary.component_requests, summary.cost_components) == (2, {"cache_write": "0.4"})
    assert (summary.provider_reported_requests, summary.provider_reported_amount) == (1, "5")
    assert (summary.input_tokens, summary.output_tokens, summary.reasoning_tokens, summary.total_tokens) == (40, 16, 12, 56)
    assert (summary.cache_read_tokens, summary.cache_write_tokens, summary.cache_invalid_requests) == (6, 3, 1)
    assert [r["attempts"] for r in summary.breakdown["day"]] == [3, 1]
    assert [r["unknown_events"] for r in summary.breakdown["model_id"]] == [1, 0]
    assert service.summary(model_id="m", start_at=start, end_at=start + timedelta(days=1)).attempts == 2
    assert service.summary(feature="absent").attempts == 0


def test_reservation_scans_each_period_once_and_preserves_exact_budget_rules(env, monkeypatch):
    db, context = env
    now = datetime(2026, 2, 3, tzinfo=timezone.utc)
    db.add(context.workspace)
    db.add_all([
        BudgetPolicy(id="all", workspace_id="w", name="All", currency="USD", hard_limit="20"),
        BudgetPolicy(id="target", workspace_id="w", name="Target", currency="USD", provider_id="p",
                     model_id="m", feature="chat", hard_limit="1.00000000000000000000000000002"),
        BudgetPolicy(id="day", workspace_id="w", name="Day", currency="USD", model_id="m",
                     period="calendar_day_utc", hard_limit="5"),
    ])
    def add(**changes):
        values = dict(workspace_id="w", provider_id="p", model_id="m", feature="chat", currency="USD",
                      created_at=now, cost_status="priced", cost_amount="0.00000000000000000000000000001")
        db.add(UsageEvent(**{**values, **changes}))
    add()
    add(archived_at=now)
    add(record_stage="reserved", reserved_amount="0.4", created_at=now - timedelta(days=40))
    add(record_stage="released", reserved_amount="100")
    add(cost_amount="2", model_id="other")
    add(cost_amount="100", workspace_id="other")
    add(cost_amount="100", currency="CNY")
    add(cost_amount="100", created_at=now - timedelta(days=40))
    add(currency=None, cost_status="non_billable")
    db.commit()
    db.expunge_all()
    service = BillingService(db, "w", "owner")
    monkeypatch.setattr("app.services.alert_email.notify_budget_alert", lambda *args, **kwargs: None)
    loaded, sql = [], []
    def capture(conn, cursor, statement, *args):
        if "FROM usage_events" in statement:
            sql.append(statement)
    event.listen(db.bind, "before_cursor_execute", capture)
    event.listen(db, "loaded_as_persistent", lambda _, obj: loaded.append(obj) if isinstance(obj, UsageEvent) else None)
    def reserve(amount):
        service._lock_budget()
        service._reserve(BillingQuote("p", "m", "chat", True, "USD", projected_amount=amount, quoted_at=now.isoformat()))
    reserve("0.6")
    assert not loaded and len(sql) == 2
    assert all("pricing_snapshot" not in query and "GROUP BY" in query for query in sql)
    with pytest.raises(AppError) as blocked:
        reserve("0.00000000000000000000000000001")
    assert blocked.value.code == "budget_hard_limit_exceeded"
    assert blocked.value.details["policy_id"] == "target"
    assert blocked.value.details["spent_amount"] == "0.00000000000000000000000000002"
    assert blocked.value.details["reserved_amount"] == "1"
    add(currency=None)
    add(currency=None)
    add(cost_amount=None, reserved_amount="0.1")
    add(record_stage="reserved", reserved_amount=None)
    db.commit()
    with pytest.raises(AppError) as unknown:
        reserve("0")
    assert unknown.value.code == "usage_price_required"
    assert unknown.value.details["unknown_events"] == 4
    assert not loaded


def test_message_pages_load_only_the_requested_window_including_old_branch_anchors(env):
    db, _ = env
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    db.add(ChatSession(id="root", workspace_id="w", title="Root"))
    db.add_all([Message(id=f"m-{i:05d}", workspace_id="w", session_id="root", role="assistant",
        content="body" * 2048, parts=[{"type": "text", "content": "x" * 8192}], created_at=start + timedelta(seconds=i)) for i in range(1200)])
    db.add(ChatSession(id="branch", workspace_id="w", title="Branch", parent_session_id="root", source_message_id="m-00100"))
    db.add(Message(id="child", workspace_id="w", session_id="branch", role="user", content="local"))
    db.commit()
    db.expunge_all()
    chat = ChatService.__new__(ChatService)
    chat.db, chat.workspace_id = db, "w"
    chat.messages = ScopedRepository(db, Message, "w")
    loaded = []
    event.listen(db, "loaded_as_persistent", lambda session, obj: loaded.append(obj.id) if isinstance(obj, Message) else None)
    page_sizes = []
    counts = []

    @event.listens_for(db, 'do_orm_execute', retval=True)
    def observe_page(state):
        if state.is_select and 'parts' in state.statement.selected_columns:
            # Check actual projected rows, not just the final Python slice.
            result = state.invoke_statement().freeze()
            page_sizes.append(len(result.data))
            return result()
        if state.is_select and 'count(' in str(state.statement).lower():
            counts.append(state.statement)

    latest = chat.list_messages_page("root", limit=20)
    assert page_sizes == [21] and not loaded
    assert latest["total_count"] == 1200 and len(latest["items"]) == 20
    page_sizes.clear()
    older = chat.list_messages_page("root", limit=20, before_id="m-00100")
    assert page_sizes == [21] and not loaded
    assert older['total_count'] == 1200
    assert older["items"][0]["id"] == "m-00080"
    page_sizes.clear()
    branch = chat.list_messages_page("branch", limit=20)
    assert page_sizes == [1, 20] and not loaded
    assert branch["total_count"] == 102
    assert branch["items"][-1]["id"] == "child"
    assert branch["items"][-2]["id"] == "m-00100"
    assert counts
    counts.clear()
    full = chat.list_messages_page('branch', limit=102, compact=False)
    assert full['total_count'] == len(full['items']) == 102
    assert not full['has_more_before'] and not counts and not loaded
    raw = chat.timeline_page_source('branch', limit=102, before_id=None)
    assert raw.total == 102 and not raw.has_more and not counts
    assert chat.render_message_window(raw.messages(), raw.total, raw.has_more, compact=False) == full


def test_file_browser_bounds_orm_rows_and_filters_before_paging(env):
    db, context = env
    files(db, 1000)
    loaded = []
    event.listen(db, "loaded_as_persistent", lambda session, obj: loaded.append(obj.id) if isinstance(obj, FileRecord) else None)
    result = FileBrowser(db, context).page(page=3, page_size=20, sort="size-asc")
    assert len(loaded) == len(result["items"]) == 20
    assert result["items"][0].size_bytes == 41
    assert result["total_count"] == 1000 and result["counts"]["all"] == 1000
    assert result["origin_counts"]["learning"] == 1000
    assert result["total_bytes"] == 500500
    result = FileBrowser(db, context).page(q="file-999", page_size=20)
    assert [item.original_name for item in result["items"]] == ["file-999.txt"]
    assert result["total_count"] == 1


def test_storage_summary_is_one_aggregate_query(env):
    from app.api.routers.files import file_storage_summary
    db, context = env
    files(db, 1000)
    statements = []
    def capture(*args): statements.append(args[2])
    event.listen(db.bind, "before_cursor_execute", capture)
    try:
        result = file_storage_summary(db, context, None)
    finally:
        event.remove(db.bind, "before_cursor_execute", capture)
    assert result.file_count == 1000 and result.total_bytes == 500500
    assert len(statements) == 1


def test_numbered_upload_names_use_a_constant_number_of_queries(env):
    db, _ = env
    files(db, 500, prefix="report")
    records = list(db.scalars(select(FileRecord)))
    for i, record in enumerate(records): record.original_name = "report.txt" if i == 0 else f"report ({i}).txt"
    db.commit()
    statements = []
    def capture(*args): statements.append(args[2])
    event.listen(db.bind, "before_cursor_execute", capture)
    try:
        assert FileService._unique_original_name(db, "w", "report.txt", "f" * 64) == "report (500).txt"
    finally:
        event.remove(db.bind, "before_cursor_execute", capture)
    assert len(statements) <= 3


def test_library_light_pages_skip_statistics_and_keep_exact_scope(env):
    db, context = env
    files(db, 120)
    browser = FileBrowser(db, context)
    for options in ({}, {"q": "001", "category": "document"}, {"status": "pending"}):
        full = browser.page(page=2, **options)
        statements = []
        def capture(*args): statements.append(args[2])
        event.listen(db.bind, "before_cursor_execute", capture)
        try:
            light = browser.page(page=2, include_stats=False, **options)
        finally:
            event.remove(db.bind, "before_cursor_execute", capture)
        assert light["total_count"] == full["total_count"]
        assert [row.id for row in light["items"]] == [row.id for row in full["items"]]
        assert not {"counts", "origin_counts", "directories", "total_bytes"} & light.keys()
        assert not any("GROUP BY" in query for query in statements)
    assert browser.statistics()["counts"]["all"] == 120


def test_file_page_index_migration_is_idempotent_and_covers_recent_sort(env):
    from app.core.migrations.file_library import apply_file_page_index
    db, _ = env
    with db.bind.begin() as connection:
        connection.exec_driver_sql("DROP INDEX ix_files_workspace_created_id")
        apply_file_page_index(connection)
        apply_file_page_index(connection)
        plan = connection.exec_driver_sql("EXPLAIN QUERY PLAN SELECT id FROM files WHERE workspace_id='w' ORDER BY created_at DESC,id DESC LIMIT 20").all()
    assert any("ix_files_workspace_created_id" in row[-1] for row in plan)
    assert not any("TEMP B-TREE" in row[-1] for row in plan)


def test_usage_high_cardinality_returns_report_dimension_rollups(env):
    from decimal import Decimal
    from app.services.usage_aggregation import usage_aggregates
    from app.services.usage import _CacheCounts
    db, _ = env
    for i in range(250):
        db.add(UsageEvent(workspace_id="w", provider_id="local_mock", model_id="m", feature="chat", currency="USD",
            cost_status="priced", cost_amount=f"0.{i:030d}", input_tokens=10+i, total_tokens=10+i,
            usage_units={"uncached_input_tokens":10+i},
            pricing_snapshot={"cost_components":{"input":f"0.{i:030d}"}}))
    db.commit()
    rows, components = usage_aggregates(db, select(UsageEvent).where(UsageEvent.workspace_id == "w"), _CacheCounts)
    assert len(rows) == 1
    assert rows[0]["count"] == 250
    summary = UsageService(db, "w").summary()
    assert summary.cost_amount == "0.000000000000000000000000031125"
    assert components["input"] == Decimal(summary.cost_amount)
    assert summary.cache_invalid_requests == 0


def test_usage_component_json_numbers_keep_integer_precision(env):
    db, _ = env
    value = 123456789012345678901234567890
    db.add(UsageEvent(workspace_id="w", provider_id="local_mock", model_id="m", feature="chat", currency="USD",
        cost_status="priced", cost_amount="0", pricing_snapshot={"cost_components":{"input":value,"cache:1h":None}}))
    db.commit()
    assert UsageService(db, "w").summary().cost_components == {"input":str(value),"cache":"0"}


def test_usage_report_cache_respects_writers_rollbacks_filters_and_caller_mutation(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'reports.sqlite'}")
    UsageEvent.__table__.create(engine)
    statements = []

    @event.listens_for(engine, "before_cursor_execute")
    def record(conn, cursor, sql, *args):
        if "lg_usage_rollup" in sql:
            statements.append(sql)

    def usage(amount):
        return UsageEvent(workspace_id="w", provider_id="local_mock", model_id="m", feature="chat",
                          currency="USD", cost_status="priced", cost_amount=amount)

    try:
        with Session(engine) as db:
            db.add(usage("1"))
            db.commit()
            service = UsageService(db, "w")
            first = service.summary()
            first.breakdown.clear()
            assert service.summary().breakdown["day"]
            assert len(statements) == 1
            assert UsageService(db, "another").summary().attempts == 0
            assert service.summary(model_id="other").attempts == 0
            with Session(engine) as other:
                other.add(usage("2"))
                other.commit()
            assert service.summary().cost_amount == "3"
            db.add(usage("4"))
            db.flush()
            assert service.summary().cost_amount == "7"
            db.rollback()
            assert service.summary().cost_amount == "3"
            db.add(usage("8"))
            db.commit()
            assert service.summary().cost_amount == "11"
    finally:
        engine.dispose()


def test_usage_sqlite_returns_one_row_per_report_group_not_per_event(env, monkeypatch):
    import json
    db, _ = env
    db.add_all([UsageEvent(workspace_id="w", provider_id="local_mock", model_id="m", feature="chat", currency="USD",
        cost_status="priced", cost_amount=f"0.{i:010d}", input_tokens=10, total_tokens=10)
        for i in range(1300)])
    db.commit()
    execute = db.execute
    sizes = []
    def capture(statement, *args, **kwargs):
        result = execute(statement, *args, **kwargs)
        if "lg_usage_rollup" not in str(statement):
            return result
        def packets():
            for row in result:
                sizes.append(json.loads(row[0])["count"])
                yield row
        return packets()
    monkeypatch.setattr(db, "execute", capture)
    summary = UsageService(db, "w").summary()
    assert summary.attempts == sum(sizes) == 1300
    assert sizes == [1300]


@pytest.mark.parametrize("owner", [True, False])
def test_sql_resource_acl_matches_existing_authorization(env, owner, monkeypatch):
    db, context = env
    files(db, 6)
    principal = context.principal if owner else Principal(user_id="reader", username="reader", tenant_id="t", session_id="auth")
    auth = AuthorizationService(db, principal)
    monkeypatch.setattr(auth, "workspace_permissions", lambda workspace: frozenset({"workspace.read"}))
    for index, grantee, permissions in [(1, "reader", ["read"]), (2, "other", ["read"]), (3, "reader", ["write"])]:
        db.add(ResourceACL(workspace_id="w", tenant_id="t", resource_type="file", resource_id=f"file-{index:05d}",
            grantee_type="user", grantee_id=grantee, permissions=permissions, granted_by="owner"))
    db.commit()
    records = list(db.scalars(select(FileRecord)))
    expected = {record.id for record in records if auth.can_access_resource(context.workspace, "file", record.id, "read")}
    actual = set(db.scalars(select(FileRecord.id).where(FileRecord.workspace_id == "w", auth.resource_predicate(context.workspace, "file", FileRecord))))
    assert actual == expected


def test_local_storage_writes_yield_and_keep_bytes(tmp_path, monkeypatch):
    main_thread = threading.get_ident()
    from pathlib import Path
    original = Path.open
    threads = []
    class SlowOutput:
        def __init__(self, inner): self.inner = inner
        def write(self, data):
            threads.append(threading.get_ident()); time.sleep(.01); return self.inner.write(data)
        def close(self): self.inner.close()
    def open_file(path, mode="r", *args, **kwargs):
        handle = original(path, mode, *args, **kwargs)
        return SlowOutput(handle) if mode == "xb" else handle
    monkeypatch.setattr(Path, "open", open_file)
    provider = LocalObjectStorageProvider(tmp_path)
    async def exercise():
        async def chunks():
            for _ in range(4): yield b"payload"
        return await provider.store("w", "test.txt", chunks(), 100)
    result = asyncio.run(exercise())
    assert threads and all(thread != main_thread for thread in threads)
    assert provider.read_bytes(result.object_key) == b"payload" * 4
    assert result.sha256 == hashlib.sha256(b"payload" * 4).hexdigest()


def test_minio_publish_runs_outside_the_event_loop():
    main_thread = threading.get_ident()
    threads, payloads = [], []
    def put(bucket, key, payload, size, **kwargs):
        threads.append(threading.get_ident()); payloads.append(payload.read()); time.sleep(.01)
    provider = MinioObjectStorageProvider.__new__(MinioObjectStorageProvider)
    provider.bucket, provider.client = "test", SimpleNamespace(put_object=put)
    async def exercise():
        async def chunks(): yield b"payload"
        return await provider.store("w", "test.txt", chunks(), 100)
    assert asyncio.run(exercise()).size_bytes == 7
    assert threads[0] != main_thread and payloads == [b"payload"]


def test_chunk_completion_keeps_loop_responsive_and_finalizes_in_worker(tmp_path):
    service = FileService.__new__(FileService)
    parts = tmp_path / "parts"; parts.mkdir()
    for i in range(4): (parts / f"part-{i:06d}.bin").write_bytes(b"x" * 1024 * 1024)
    service._read_chunk_meta = lambda upload_id: (parts, dict(total_chunks=4, total_size=4 * 1024 * 1024, filename="test.bin"))
    service.storage = LocalObjectStorageProvider(tmp_path / "storage")
    service.settings = SimpleNamespace(max_upload_bytes=10 * 1024 * 1024)
    service.workspace_id = "w"
    main_thread = threading.get_ident()
    def finalize(**kwargs):
        assert threading.get_ident() != main_thread
        return kwargs["stored"]
    service._finalize_stored_upload = finalize
    async def exercise():
        ticks, done = 0, False
        async def heartbeat():
            nonlocal ticks
            while not done:
                ticks += 1
                await asyncio.sleep(.001)
        task = asyncio.create_task(heartbeat())
        try:
            result = await service.complete_chunk_upload("test")
            assert result.size_bytes == 4 * 1024 * 1024
            assert ticks > 0
        finally:
            done = True
            await task
    asyncio.run(exercise())
    assert not parts.exists()


def test_action_sql_checks_all_parent_bindings_before_limit(env, monkeypatch):
    from app.services.dashboard import DashboardService
    db, context = env
    db.add_all([Goal(id=key, workspace_id="w", title=key, raw_prompt="test") for key in ("open", "private")])
    db.add_all([Graph(id="graph-" + key, workspace_id="w", title=key, goal_id=key) for key in ("open", "private")])
    db.add(GraphNode(id="node", workspace_id="w", graph_id="graph-private", label="private"))
    db.add(Project(id="project", workspace_id="w", title="Project"))
    db.add(Roadmap(id="roadmap", workspace_id="w", goal_id="private", title="Roadmap", status="published"))
    db.add(ResourceACL(workspace_id="w", tenant_id="t", resource_type="goal", resource_id="private",
                       grantee_type="user", grantee_id="other", permissions=["read"], granted_by="owner"))
    bindings = [{"goal_id": "private"}, {"graph_id": "graph-private"}, {"node_id": "node"}, {"roadmap_id": "roadmap"},
                {"project_id": "missing"}, {"node_id": "missing"}, {"graph_id": "missing"}, {"roadmap_id": "missing"}]
    db.add_all([ActionItem(id=f"blocked-{i}", workspace_id="w", title="Blocked", priority=100, **values) for i, values in enumerate(bindings)])
    db.add_all([ActionItem(id=f"allowed-{i:02d}", workspace_id="w", title="Allowed", goal_id="open", priority=1) for i in range(20)])
    db.commit()
    reader = Principal(user_id="reader", username="reader", tenant_id="t", session_id="auth")
    dashboard = DashboardService(db, context.workspace, reader)
    monkeypatch.setattr(dashboard.authz, "workspace_permissions", lambda workspace: frozenset({"workspace.read"}))
    expected = {action.id for action in db.scalars(select(ActionItem)) if dashboard.authz.can_access_action_record(context.workspace, action, "read")}
    actual = set(db.scalars(select(ActionItem.id).where(dashboard.authz.action_predicate(context.workspace))))
    assert actual == expected == {f"allowed-{i:02d}" for i in range(20)}
    db.expunge_all()
    loaded = []
    event.listen(db, "loaded_as_persistent", lambda session, obj: loaded.append(obj.id) if isinstance(obj, ActionItem) else None)
    assert len(dashboard._next_actions()) == len(loaded) == 8


def test_library_directories_and_origin_match_legacy_for_shared_files(env):
    db, context = env
    files(db, 2)
    db.add(Project(id="project", workspace_id="w", title="Project"))
    db.add_all([ChatSession(id="root", workspace_id="w", title="Root"),
                ChatSession(id="child", workspace_id="w", title="Child", parent_session_id="root"),
                ChatSession(id="project-root", workspace_id="w", title="Project root", project_id="project")])
    db.add_all([Message(id="msg", workspace_id="w", session_id="child", role="user"),
                Message(id="generated", workspace_id="w", session_id="project-root", role="assistant")])
    db.add_all([FileReference(workspace_id="w", file_id="file-00000", target_type="message", target_id="msg", relation="attachment"),
                FileReference(workspace_id="w", file_id="file-00001", target_type="message", target_id="generated", relation="generated_image")])
    db.commit()
    result = FileBrowser(db, context).page(sort="size-asc")
    assert result["items"][0].origin == "conversation"
    assert result["items"][0].directories[0].id == "session:root"
    assert result["items"][1].origin == "generated"
    assert result["items"][1].directories[0].id == "project:project"
    assert FileBrowser(db, context).page(directory="session:root")["total_count"] == 1
    assert FileBrowser(db, context).page(directory="project:project")["total_count"] == 1
    assert FileBrowser(db, context).page(origin="generated")["items"][0].id == "file-00001"


def test_sql_acl_preserves_organization_role_and_revoked_grants(env, monkeypatch):
    db, context = env
    files(db, 6)
    context.workspace.organization_id = "org"
    reader = Principal(user_id="reader", username="reader", tenant_id="t", session_id="auth")
    auth = AuthorizationService(db, reader)
    monkeypatch.setattr(auth, "workspace_permissions", lambda workspace: frozenset({"workspace.read"}))
    monkeypatch.setattr(auth, "_active_membership", lambda org: SimpleNamespace(role_id="role"))
    for index, kind, grantee, permissions, revoked in [
        (0, "user", "other", ["read"], False), (1, "organization", "org", ["read"], False),
        (2, "role", "role", ["read"], False), (3, "role", "role", ["write"], False),
        (4, "user", "other", ["read"], True),
    ]:
        db.add(ResourceACL(workspace_id="w", tenant_id="t", resource_type="file", resource_id=f"file-{index:05d}",
            grantee_type=kind, grantee_id=grantee, permissions=permissions, granted_by="owner",
            revoked_at=datetime.now(timezone.utc) if revoked else None))
    db.commit()
    expected = {record.id for record in db.scalars(select(FileRecord)) if auth.can_access_resource(context.workspace, "file", record.id, "read")}
    actual = set(db.scalars(select(FileRecord.id).where(auth.resource_predicate(context.workspace, "file", FileRecord))))
    assert actual == expected == {f"file-{i:05d}" for i in (1, 2, 4, 5)}


def test_file_browser_natural_name_order_and_unicode_search(env):
    db, context = env
    files(db, 3)
    for i, name in enumerate(["Report-10.txt", "report-2.txt", "ÉTUDE.txt"]):
        db.get(FileRecord, f"file-{i:05d}").original_name = name
    db.commit()
    result = FileBrowser(db, context).page(sort="name-asc", q="report")
    assert [item.original_name for item in result["items"]] == ["report-2.txt", "Report-10.txt"]
    assert FileBrowser(db, context).page(q="étude")["total_count"] == 1
