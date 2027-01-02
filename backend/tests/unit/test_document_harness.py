from __future__ import annotations

import hashlib
import io
import json
import zipfile
from pathlib import Path

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.models import Base, FileRecord, Workspace
import app.domain.memory_event_models  # noqa: F401
from app.domain.schemas.files import DocumentJobCreate
from app.providers.ports.model import ProviderChatMessage
from app.services.context_budget import ContextBudgetManager
from app.services.context_compaction import MICROCOMPACT_MARKER, microcompact_provider_messages
from app.services.document_harness import DocumentHarnessService
from app.services.document_learning import DocumentLearningService
from app.services.tool_results import ToolResultStore


def _make_docx_bytes(paragraphs: list[tuple[str | None, str]], table_rows: list[list[str]] | None = None) -> bytes:
    body_parts: list[str] = []
    for style, content in paragraphs:
        ppr = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
        body_parts.append(f"<w:p>{ppr}<w:r><w:t>{content}</w:t></w:r></w:p>")
    if table_rows:
        tr_xml = []
        for row in table_rows:
            tc_xml = "".join(f"<w:tc><w:p><w:r><w:t>{cell}</w:t></w:r></w:p></w:tc>" for cell in row)
            tr_xml.append(f"<w:tr>{tc_xml}</w:tr>")
        body_parts.append(f"<w:tbl>{''.join(tr_xml)}</w:tbl>")
    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{''.join(body_parts)}</w:body>"
        "</w:document>"
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", doc_xml)
    return buf.getvalue()


def _make_db(tmp_path: Path):
    db_path = tmp_path / "harness.sqlite3"
    engine = create_engine(f"sqlite:///{db_path}", future=True)
    Base.metadata.create_all(engine)
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks_fts "
                "USING fts5(chunk_id UNINDEXED, workspace_id UNINDEXED, file_id UNINDEXED, content)"
            )
        )
        from app.core.sqlite_document_projection import ensure_document_fts_locators
        ensure_document_fts_locators(conn)
    Session = sessionmaker(bind=engine, future=True)
    db = Session()
    settings = Settings(
        database_url=f"sqlite:///{db_path}",
        storage_root=str(tmp_path / "storage"),
    )
    ws = Workspace(id="ws-1", owner_user_id="actor-1", name="Test WS")
    ws2 = Workspace(id="ws-2", owner_user_id="actor-2", name="Other WS")
    db.add_all([ws, ws2])
    db.commit()
    return db, settings


def _store_and_index_file(
    db,
    settings: Settings,
    *,
    workspace_id: str,
    file_id: str,
    filename: str,
    payload: bytes,
    mime_type: str = "text/markdown",
) -> FileRecord:
    object_key = f"{workspace_id}/{file_id}/{filename}"
    target = Path(settings.storage_root) / object_key
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)
    record = FileRecord(
        id=file_id,
        workspace_id=workspace_id,
        original_name=filename,
        object_key=object_key,
        mime_type=mime_type,
        size_bytes=len(payload),
        sha256=hashlib.sha256(payload).hexdigest(),
        storage_status="stored",
        parse_capability="built_in",
        parse_status="not_requested",
        created_by="actor-1",
    )
    db.add(record)
    db.commit()
    doc_svc = DocumentLearningService(db, workspace_id, "actor-1", settings)
    job, _ = doc_svc.create_job(record.id, DocumentJobCreate(), None)
    doc_svc.execute_job(job.id, raise_errors=True)
    db.refresh(record)
    return record


def test_context_budget_manager_tiers_and_hard_block():
    mgr = ContextBudgetManager()
    # Normal tier below the configured compaction threshold
    snap_normal = mgr.evaluate(
        [
            ProviderChatMessage(role="system", content="System prompt"),
            ProviderChatMessage(role="user", content="Hello"),
        ],
        context_window_tokens=32_000,
    )
    assert snap_normal.tier == "normal"
    assert snap_normal.allow_send is True
    assert snap_normal.available_document_tokens > 10_000
    assert snap_normal.recommended_read_tokens == 8_000

    # Exceeded tier (>100%) triggers hard block before sending to provider
    huge_cjk = "测" * 30_000
    snap_exceeded = mgr.evaluate(
        [ProviderChatMessage(role="user", content=huge_cjk)],
        context_window_tokens=32_000,
        max_output_tokens=4_000,
        reasoning_budget_tokens=4_000,
    )
    assert snap_exceeded.tier == "exceeded"
    assert snap_exceeded.allow_send is False
    assert snap_exceeded.recommended_read_tokens == 0
    with pytest.raises(AppError) as exc:
        mgr.enforce_before_send(snap_exceeded)
    assert exc.value.code == "context_budget_exceeded"

    # Tight budget dynamically clamps document tool max_tokens
    tight_text = "测" * 29_500
    snap_compact = mgr.evaluate(
        [ProviderChatMessage(role="user", content=tight_text)],
        context_window_tokens=32_000,
    )
    assert snap_compact.tier in {"compact", "checkpoint"}
    clamped = mgr.clamp_tool_budget(8_000, default_cap=8_000, snapshot=snap_compact)
    assert clamped < 8_000


def test_page_tool_injects_only_selected_images_in_request_order(tmp_path):
    import base64
    from types import SimpleNamespace
    import pymupdf
    from app.services.document_harness_tools import execute_document_harness_tool

    db, settings = _make_db(tmp_path)
    with pymupdf.open() as doc:
        for n in (1, 2, 3):
            doc.new_page(width=100*n, height=200).insert_text((10, 40), f'Page {n}')
        payload = doc.tobytes()
    record = _store_and_index_file(db, settings, workspace_id='ws-1', file_id='pdf', filename='test.pdf',
                                   payload=payload, mime_type='application/pdf')
    access = SimpleNamespace(workspace=db.get(Workspace, 'ws-1'), authorization=SimpleNamespace(can_access_resource=lambda *_: True))
    runtime = SimpleNamespace(workspace_id='ws-1', actor_id='actor-1', extensions=SimpleNamespace(db=db), settings=settings,
                              session_retrieval=access, _read_stored_file_bytes=lambda f, **kw: payload,
                              _success=lambda data, meta, sources: (json.dumps(data), meta, sources))
    def read(pages, visual=True):
        return execute_document_harness_tool(runtime, 'file_read_image', {'file_id': record.id, 'pages': pages},
                                             chat_session_id='chat', model_supports_image_input=visual)
    output, meta, _ = read([3, 1])
    assert 'base64' not in output and json.loads(output)['pages'] == [3, 1]
    widths = [pymupdf.Pixmap(base64.b64decode(p['image_url'].split(',')[1])).width for p in meta['model_image_parts']]
    assert widths == [600, 200]
    preview = json.loads(read([2], False)[0])['page_text_preview']
    assert 'Page 2' in preview and 'Page 1' not in preview
    for invalid in ([0], [4], [True], [1, 1], [1, 2, 3, 4, 5]):
        with pytest.raises(AppError):
            read(invalid)
    access.authorization.can_access_resource = lambda *_: False
    with pytest.raises(AppError, match='File not found'):
        read([1])


def test_document_capacity_is_per_user_across_workspaces(tmp_path, monkeypatch):
    from app.domain.models import DocumentJob
    db, settings = _make_db(tmp_path)
    settings.max_concurrent_document_jobs = 99
    service = DocumentLearningService(db, 'ws-1', 'actor-1', settings)
    service._execution_lease = ('test', 'test')
    monkeypatch.setattr(service, '_lock_execution_lease', lambda: True)
    jobs = [DocumentJob(workspace_id='ws-2' if i < 5 else 'ws-1', created_by='actor-1', file_id=str(i),
                        status='running' if i < 10 else 'queued', request_hash=str(i)) for i in range(11)]
    db.add_all(jobs)
    db.commit()
    assert service._claim_execution(jobs[-1], '') is None
    jobs[0].created_by = 'another-user'
    db.commit()
    assert service._claim_execution(jobs[-1], '').status == 'running'


def test_cancel_attachment_wait_fences_turn_not_shared_job(tmp_path):
    from app.domain.models import DocumentJob
    from app.services.chat_attachment_progress import cancel_attachment_wait, wait_for_attachments
    from app.services.queued_turns import _has_inflight_assistant_message
    db, _ = _make_db(tmp_path)
    job = DocumentJob(workspace_id='ws-1', created_by='actor-1', file_id='abc', status='running', request_hash='q')
    db.add(job)
    db.commit()
    events = wait_for_attachments(sessionmaker(db.get_bind()), 'ws-1', 'session', 'actor-1', {job.id: 'abc'})
    wait_id = json.loads(next(events).split('data: ')[1])['payload']['wait_id']
    assert _has_inflight_assistant_message(db, 'ws-1', 'session')
    with pytest.raises(AppError):
        cancel_attachment_wait('ws-1', 'session', 'another-actor', wait_id)
    cancel_attachment_wait('ws-1', 'session', 'actor-1', wait_id)
    assert 'attachment.cancelled' in next(events)
    assert not _has_inflight_assistant_message(db, 'ws-1', 'session')
    db.refresh(job)
    assert job.status == 'running'


def test_concurrent_document_workers_defer_eleventh_then_drain(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event, Lock
    from sqlalchemy import select, update
    from app.domain.models import DocumentJob, DurableJob, utc_now
    from app.services import document_learning, durable_queue

    db, settings = _make_db(tmp_path)
    factory = sessionmaker(db.get_bind(), expire_on_commit=False)
    for module in (document_learning, durable_queue):
        monkeypatch.setattr(module, 'SessionLocal', factory)
        monkeypatch.setattr(module, 'get_settings', lambda: settings)
    service = DocumentLearningService(db, 'ws-1', 'actor-1', settings)
    for i in range(11):
        raw = f'line {i}'.encode()
        key = f'{i}.txt'
        path = Path(settings.storage_root) / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        db.add(FileRecord(id=key, workspace_id='ws-1', original_name=key, object_key=key,
                          mime_type='text/plain', size_bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest(),
                          storage_status='stored', parse_capability='built_in', parse_status='not_requested'))
        db.commit()
        service.create_job(key, DocumentJobCreate(), None, dispatch=True)
    original = document_learning.parse_document
    lock, full, release = Lock(), Event(), Event()
    entered = []

    def parse(name, *args, **kwargs):
        with lock:
            entered.append(name)
            if len(entered) == 10:
                full.set()
        assert release.wait(30)
        return original(name, *args, **kwargs)

    monkeypatch.setattr(document_learning, 'parse_document', parse)
    def run(i):
        return durable_queue.run_one_durable_job(f'doc-{i}', kind='document.parse_index')

    with ThreadPoolExecutor(max_workers=10) as workers:
        tasks = [workers.submit(run, i) for i in range(10)]
        try:
            assert full.wait(20), entered
            assert run(10)
            assert len(entered) == 10
            with factory() as check:
                assert sorted(check.scalars(select(DocumentJob.status))) == ['queued'] + ['running'] * 10
        finally:
            release.set()
        assert all(t.result() for t in tasks)
    db.execute(update(DurableJob).where(DurableJob.status == 'queued').values(available_at=utc_now()))
    db.commit()
    assert run(11)
    assert len(set(entered)) == 11
    assert list(db.scalars(select(DocumentJob.status))) == ['completed'] * 11


def test_docx_headings_tables_and_workspace_hash_reuse(tmp_path):
    db, settings = _make_db(tmp_path)
    docx_bytes = _make_docx_bytes(
        [
            ("Heading1", "Chapter 1 TCP Basics"),
            (None, "TCP provides reliable ordered delivery over IP networks."),
            ("Heading2", "Congestion Control"),
            (None, "Slow start, congestion avoidance, fast retransmit, fast recovery."),
        ],
        table_rows=[
            ["Mechanism", "Trigger"],
            ["Slow Start", "Connection open"],
            ["Fast Retransmit", "3 duplicate ACKs"],
        ],
    )
    f1 = _store_and_index_file(
        db,
        settings,
        workspace_id="ws-1",
        file_id="file-docx-1",
        filename="network.docx",
        payload=docx_bytes,
        mime_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    # Upload identical bytes under a new file_id -> must reuse parsed chunks by sha256!
    f2 = _store_and_index_file(
        db,
        settings,
        workspace_id="ws-1",
        file_id="file-docx-2",
        filename="network-copy.docx",
        payload=docx_bytes,
        mime_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    harness = DocumentHarnessService(db, "ws-1", "actor-1", settings)
    inspected = harness.file_inspect(f1.id)
    assert inspected["parse_status"] == "ready"
    assert inspected["sections"] >= 2
    assert inspected["table_count"] >= 1
    assert inspected["untrusted_document_data"] is True

    rev2 = harness._active_revision(f2)
    assert rev2 is not None
    assert rev2.artifact_manifest.get("reused_from_revision_id") == f1.active_revision_id

    outline = harness.file_outline(f1.id)
    titles = [s["title"] for s in outline["sections"]]
    assert any("TCP Basics" in t for t in titles)
    assert any("Congestion Control" in t for t in titles)

    tables = harness.file_read_table(f1.id)
    assert tables["total_tables"] >= 1
    assert "Slow Start" in tables["tables"][0]["content"]

    # Workspace isolation: ws-2 cannot inspect ws-1's file
    other_harness = DocumentHarnessService(db, "ws-2", "actor-2", settings)
    with pytest.raises(AppError) as exc:
        other_harness.file_inspect(f1.id)
    assert exc.value.code == "file_not_found"


def test_document_read_pagination_search_and_full_scan_coverage(tmp_path):
    db, settings = _make_db(tmp_path)
    md_text = "\n\n".join(
        [
            "# Chapter 1 Dynamic Programming",
            "Dynamic programming solves overlapping subproblems with optimal substructure. " + ("DP detail. " * 120),
            "# Chapter 2 Greedy Algorithms",
            "Greedy algorithms make locally optimal choices at each step. " + ("Greedy detail. " * 120),
            "# Chapter 3 Graph Theory",
            "Dijkstra shortest path and minimum spanning tree algorithms. " + ("Graph detail. " * 120),
        ]
    ).encode("utf-8")

    rec = _store_and_index_file(
        db,
        settings,
        workspace_id="ws-1",
        file_id="file-algo",
        filename="algorithms.md",
        payload=md_text,
    )
    harness = DocumentHarnessService(db, "ws-1", "actor-1", settings, chat_session_id="sess-algo")

    # Mode A: search
    searched = harness.file_search(query="Dijkstra", file_id=rec.id, max_tokens=1000)
    assert len(searched["hits"]) >= 1
    assert "/w/ws-1/documents/file-algo?chunk=" in searched["hits"][0]["citation"]

    # Mode B: sequential paginated read (small budget forces pagination, never silent truncation)
    collected_ords: list[int] = []
    cursor = None
    pages = 0
    while True:
        res = harness.file_read(rec.id, cursor=cursor, max_tokens=300)
        pages += 1
        for c in res["chunks"]:
            collected_ords.append(c["ordinal"])
        if not res["has_more"]:
            break
        cursor = res["next_cursor"]
        assert cursor is not None
        assert pages < 40
    assert pages >= 2
    assert len(set(collected_ords)) == res["total_document_chunks"]

    # Mode C: full-document Map-Reduce scan with strict coverage enforcement
    scan = harness.file_scan(action="start", file_id=rec.id, task="build_knowledge_graph", batch_tokens=1000)
    scan_id = scan["scan_id"]
    assert scan["total_batches"] >= 3
    assert scan["coverage_ratio"] == 0.0

    # Attempting to aggregate before 100% coverage must fail with incomplete
    premature = harness.file_scan(action="aggregate", scan_id=scan_id)
    assert premature["complete"] is False
    assert premature["status"] == "incomplete"
    assert len(premature["uncovered_batches"]) == scan["total_batches"]

    # Pause & resume
    paused = harness.file_scan(action="pause", scan_id=scan_id)
    assert paused["status"] == "paused"
    blocked_next = harness.file_scan(action="next_batch", scan_id=scan_id)
    assert blocked_next["batch"] is None
    resumed = harness.file_scan(action="resume", scan_id=scan_id)
    assert resumed["status"] == "running"

    # Process every batch and persist structured findings
    while True:
        nxt = harness.file_scan(action="next_batch", scan_id=scan_id)
        batch = nxt.get("batch")
        if batch is None:
            break
        rec_res = harness.file_scan(
            action="record_batch",
            scan_id=scan_id,
            batch_index=batch["batch_index"],
            summary=f"Extracted concepts from {batch['label']}",
            findings={"concepts": [batch["label"]]},
        )
        assert rec_res["facts_ref"].startswith("result_")

    final = harness.file_scan(action="aggregate", scan_id=scan_id)
    assert final["complete"] is True
    assert final["status"] == "completed"
    assert final["coverage_ratio"] == 1.0
    assert final["artifact_ref"].startswith("result_")

    # file_summary prefers completed scan artifact
    summary = harness.file_summary(rec.id)
    assert summary["source_mode"] == "scan_artifact"
    assert summary["coverage_ratio"] == 1.0
    assert len(summary["items"]) == scan["total_batches"]


def test_document_tool_offloading_and_recovery(tmp_path):
    store = ToolResultStore(str(tmp_path), "ws-1", "actor-1", "sess-offload")
    payload = json.dumps(
        {
            "file_id": "file-001",
            "filename": "networks.pdf",
            "pages": [120, 128],
            "summary": "TCP congestion control",
            "chunks": [{"locator": "page:120", "content": "Slow start " * 200}],
        }
    )
    messages = [
        ProviderChatMessage(role="user", content="Read chapter 3"),
        ProviderChatMessage(
            role="assistant",
            tool_calls=[
                {"id": "t1", "type": "function", "function": {"name": "file_read", "arguments": '{"file_id":"file-001"}'}},
                {"id": "t2", "type": "function", "function": {"name": "file_read", "arguments": '{"file_id":"file-001"}'}},
            ],
        ),
        ProviderChatMessage(role="tool", tool_call_id="t1", content=payload),
        ProviderChatMessage(role="tool", tool_call_id="t2", content="recent tool output"),
    ]
    compacted, stats = microcompact_provider_messages(
        messages,
        keep_recent_tool_messages=1,
        min_clear_chars=200,
        store=store,
    )
    assert stats.cleared_count == 1
    stub = compacted[2].content
    assert stub.startswith(MICROCOMPACT_MARKER)
    assert "source=file-001" in stub
    assert "original_result_available=true" in stub
    assert "read_tool_result(" in stub

    # Extract result_ref and verify verbatim recovery
    ref = stub.split("result_ref=", 1)[1].split(";", 1)[0]
    recovered = store.read(ref, field="content")
    assert "Slow start" in recovered["content"]
