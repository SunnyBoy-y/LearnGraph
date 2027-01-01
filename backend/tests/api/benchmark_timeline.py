"""Run explicitly: python -m pytest -q -s tests/api/benchmark_timeline.py.

Uses pytest's disposable SQLite database and the real, authenticated ASGI routes.
No provider, deployed service, browser, or network transport is involved.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import json
from math import ceil
from statistics import median
from threading import Barrier
from time import perf_counter, process_time, sleep

import pytest
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from sqlalchemy import event

from app.api.routers import chat
from app.core import admission, database, turn_latency
from app.core.database import active_stream_count, snapshot_sqlite_metrics
from app.core.database import SessionLocal, engine
from app.domain.models import Message, utc_now


def stats(times):
    return {"n": len(times), "median_ms": round(median(times), 2),
            "p95_ms": round(sorted(times)[ceil(.95 * len(times)) - 1], 2)}


def test_timeline_load(client, register_user, auth_headers, monkeypatch):
    token, workspace, *_ = register_user("timeline_load")
    headers = auth_headers(token, workspace)
    now = utc_now()

    def seed(size):
        result = client.post("/api/v1/sessions", headers=headers, json={"title": f"fixture {size}"})
        assert result.status_code == 201
        sid = result.json()["id"]
        with SessionLocal() as db:
            for i in range(148):
                text = "a" * size if i % 2 else f"question {i}"
                parts = [{"type": "text", "content": text, "data": {}}]
                if i % 2:
                    parts.extend({"type": "tool_call", "data": {"index": j, "result": "x" * size}}
                                 for j in range(6))
                db.add(Message(workspace_id=workspace, session_id=sid, role="assistant" if i % 2 else "user",
                               content=text, parts=parts, created_at=now + timedelta(seconds=i)))
            db.commit()
        url = f"/api/v1/sessions/{sid}/messages?limit=50&compact=false"
        response = client.get(url, headers=headers)
        assert response.status_code == 200 and len(response.json()["items"]) == 50
        return url, response.headers["etag"], len(response.content)

    small, large = seed(64), seed(15900)

    def read(page, conditional):
        url, tag, size = page
        start = perf_counter()
        response = client.get(url, headers={**headers, "If-None-Match": tag} if conditional else headers)
        duration = (perf_counter() - start) * 1000
        assert response.status_code == (304 if conditional else 200)
        assert response.headers["etag"] == tag and len(response.content) == (0 if conditional else size)
        return duration

    statements = []

    def capture(conn, cursor, statement, *args):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", capture)
    try:
        read(large, True)
    finally:
        event.remove(engine, "before_cursor_execute", capture)
    print("SQL", len(statements), [s.partition('FROM ')[2].split()[0] for s in statements if 'FROM ' in s])
    def work(i):
        return read(small, False) if i % 4 == 0 else read(large, True)

    enabled = chat._can_fingerprint_page
    serialize = chat._timeline_json
    for mode in (False, True, True, False):
        monkeypatch.setattr(chat, "_can_fingerprint_page", enabled if mode else lambda *_: False)
        monkeypatch.setattr(chat, "_timeline_json", serialize if mode else lambda data: JSONResponse(jsonable_encoder(data)))
        print("optimized", mode, flush=True)
        for page in (small, large):
            for conditional in (False, True):
                print(page[2], "304" if conditional else "200", stats([read(page, conditional) for _ in range(30)]))
        start, cpu = perf_counter(), process_time()
        with ThreadPoolExecutor(max_workers=4) as pool:
            times = list(pool.map(work, range(120)))
        print("mixed", json.dumps({"wall_s": round(perf_counter() - start, 3), "cpu_s": round(process_time() - cpu, 3),
              "small": stats(times[::4]), "large": stats([t for i, t in enumerate(times) if i % 4])}))
        print("recovery", stats([read(small, False) for _ in range(30)]), flush=True)


@pytest.mark.parametrize('optimized', [False, True, True, False])
def test_mixed_streams(client, register_user, auth_headers, stub_chat_service, monkeypatch, optimized):
    """Fixed work, real persistence and admission, no external model calls."""
    print('optimized', optimized, flush=True)
    if not optimized:
        monkeypatch.setattr(chat, '_can_fingerprint_page', lambda *_: False)
        monkeypatch.setattr(chat, '_timeline_json', lambda data: JSONResponse(jsonable_encoder(data)))
    _mixed_streams(client, register_user, auth_headers, monkeypatch)


@pytest.mark.parametrize('schedule_s', [0, 6, 12], ids=['burst', 'paced', 'steady'])
@pytest.mark.parametrize('after_driver', [False, True, True, False])
def test_writer_handoff(client, register_user, auth_headers, stub_chat_service, monkeypatch, after_driver, schedule_s):
    """Keep the same read path, writer policy and durability across both variants."""
    source = database.source_engine
    assert source.dialect.name == 'sqlite'
    with source.connect() as conn:
        print('after_driver', after_driver, 'schedule_s', schedule_s, 'synchronous', conn.exec_driver_sql('PRAGMA synchronous').scalar_one(),
              'journal', conn.exec_driver_sql('PRAGMA journal_mode').scalar_one(), flush=True)
    if not after_driver:
        # Restore the previous handoff only in this isolated benchmark. The
        # post-driver pop is a no-op if this earlier signal took the token.
        for name in ('commit', 'rollback'):
            event.listen(source, name, database._sqlite_release_gate)
    try:
        _mixed_streams(client, register_user, auth_headers, monkeypatch, schedule_s=schedule_s)
    finally:
        if not after_driver:
            for name in ('commit', 'rollback'):
                event.remove(source, name, database._sqlite_release_gate)


def _mixed_streams(client, register_user, auth_headers, monkeypatch, *, schedule_s=0):
    paced = schedule_s > 0
    reads_per_page = 120
    token, workspace, *_ = register_user("timeline_mixed")
    headers = auth_headers(token, workspace)

    def new_session(i, owner=headers):
        result = client.post("/api/v1/sessions", headers=owner, json={"title": f"mixed {i}"})
        assert result.status_code == 201
        return f'/api/v1/sessions/{result.json()["id"]}/messages'

    owners = [headers]
    if paced:
        owners.extend(auth_headers(*register_user(f'paced{i}')[:2]) for i in range(3))
    turns = 1 if paced else 3
    streams = {}
    for i in range(48 if paced else 8):
        owner = owners[i % len(owners)]
        streams[new_session(i, owner)] = owner
    small, large = new_session(8), new_session(9)
    now = utc_now()
    with SessionLocal() as db:
        for path, length in ((small, 150), (large, 31000)):
            for i in range(50):
                text = "t" * length
                db.add(Message(workspace_id=workspace, session_id=path.split('/')[-2], role="assistant",
                               content=text, parts=[{"type": "text", "content": text}], created_at=now + timedelta(seconds=i)))
        db.commit()
    params = {"compact": "false", "limit": 50}
    initial = client.get(large, params=params, headers=headers)
    assert initial.status_code == 200
    conditional = {**headers, "If-None-Match": initial.headers["etag"]}

    def read(path):
        start = perf_counter()
        response = client.get(path, params=params, headers=conditional if path == large else headers)
        assert response.status_code == (304 if path == large else 200)
        return (perf_counter() - start) * 1000

    read(large)
    print("idle", stats([read(small) for _ in range(30)]), flush=True)
    start_together = Barrier(len(streams) + 3, timeout=30)
    launch_lag = []

    def await_launch(offset):
        if not paced:
            start_together.wait()
            return
        deadline = load_start + offset
        sleep(max(0, deadline - perf_counter()))
        launch_lag.append((perf_counter() - deadline) * 1000)

    def generate(index, path):
        await_launch(index * schedule_s / len(streams))
        times = []
        for turn in range(turns):
            start = perf_counter()
            response = client.post(path + '/stream', headers=streams[path], json={"content": f"test {turn}"})
            times.append((perf_counter() - start) * 1000)
            assert response.status_code == 200, response.status_code
            assert 'message.completed' in response.text and 'message.failed' not in response.text
        return times

    def browse(path):
        await_launch(0)
        times = []
        for _ in range(40):
            times.append(read(path))
            sleep(.03)
        return times

    def scheduled_read(path, index):
        await_launch(index * schedule_s / reads_per_page)
        return read(path)

    gate = admission.build_agent_stream_gate()
    monkeypatch.setattr(admission, '_gate', gate)
    phases = {}

    def record(trace):
        phases[trace.trace_id] = dict(trace.marks)

    monkeypatch.setattr(turn_latency.TurnLatency, 'report', record)
    before = snapshot_sqlite_metrics()
    checked_out = engine.pool.checkedout()
    with ThreadPoolExecutor(max_workers=len(streams)) as writers, ThreadPoolExecutor(max_workers=40) as readers:
        # Independent schedules: finishing a generation early never causes an
        # extra request. Interleave reads by deadline for the bounded reader pool.
        load_start = perf_counter() + (.2 if paced else 0)
        jobs = [writers.submit(generate, i, path) for i, path in enumerate(streams)]
        if paced:
            polls = [readers.submit(scheduled_read, path, i) for i in range(reads_per_page) for path in (small, large)]
        else:
            polls = [readers.submit(browse, path) for path in (large, large, small)]
        generation = [time for job in jobs for time in job.result()]
        generations_done = perf_counter()
        if paced:
            samples = [job.result() for job in polls]
            foreground, background = samples[::2], samples[1::2]
            print('launch_lag', stats(launch_lag))
        else:
            background, other, foreground = (job.result() for job in polls)
            background += other
    after = snapshot_sqlite_metrics()
    errors = ('locked_retries', 'gate_timeouts', 'release_failures', 'gate_watchdog_resets')
    counters = {key: round(after[key] - before[key], 2) for key in
                (*errors, 'write_transactions', 'write_ms', 'gate_wait_ms', 'gate_contentions')}
    print('generation_wall_s', round(generations_done - load_start, 3), 'load_wall_s', round(perf_counter() - load_start, 3))
    for start, end in [('admission_start', 'admitted'), ('admitted', 'preflight_done'),
                       ('preflight_done', 'worker_ready'), ('worker_ready', 'worker_end')]:
        samples = [marks[end] - marks[start] for marks in phases.values() if start in marks and end in marks]
        if samples:
            print(start, end, stats(samples))
    print('writes', stats(generation), 'poll', stats(background), 'foreground', stats(foreground))
    print('admission', gate.snapshot(), 'contention', counters, 'checked_out', checked_out, engine.pool.checkedout())
    assert all(counters[key] == 0 for key in errors), counters
    assert gate.snapshot()['acquired'] == gate.snapshot()['released'] == len(generation)
    assert gate.snapshot()['queue_expired'] == gate.snapshot()['rejected'] == 0
    assert active_stream_count() == gate.in_flight() == gate.snapshot()['queued'] == 0
    assert engine.pool.checkedout() == checked_out
    for path, owner in streams.items():
        response = client.get(path, params=params, headers=owner)
        assert response.status_code == 200
        answers = [row for row in response.json()['items'] if row['role'] == 'assistant']
        assert len(answers) == turns and all(row['status'] == 'completed' and row['content'] for row in answers)
    print('recovery', stats([read(small) for _ in range(30)]), flush=True)
