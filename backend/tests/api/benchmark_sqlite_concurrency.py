"""Run from backend/ with the test interpreter, not against a live server.

    python tests/api/benchmark_sqlite_concurrency.py --before PATH_TO_OLD_BACKEND --pairs 5 --out results.jsonl
    python tests/api/benchmark_sqlite_concurrency.py --journal-pairs 8 --out journal.jsonl

Each worker loads the checkout in its working directory. Both revisions use the
same HTTP driver, test DB isolation, authentication and deterministic provider.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import runpy
import socket
import subprocess
import sys
import tempfile
import threading
import time
from datetime import timedelta
from pathlib import Path
from time import perf_counter as now

CASES = [('warm', 4, 2, 0), ('c4', 24, 4, 0), ('c12', 24, 12, 0),
         ('solo12', 24, 12, 0), ('mixed', 24, 12, 60), ('burst', 32, 32, 0)]
PIECE = 'abcdefghijklmno'
STEPS = 420


def observe_nested_writes(db):
    """Measure the same lock overlap on both snapshots, independent of their counters."""
    from sqlalchemy import event
    from app.core.sqlite_shards import PayloadStore

    nested = []
    write = PayloadStore.write

    @event.listens_for(db.source_engine, 'checkout')
    def remember_owner(_connection, record, _proxy):
        if store := record.info.get('lg_store'):
            store._benchmark_info = record.info

    def measured(store, index, values):
        if db._WRITE_GATE_MARKER not in getattr(store, '_benchmark_info', {}):
            return write(store, index, values)
        start = now()
        try:
            return write(store, index, values)
        finally:
            nested.append((now() - start) * 1000)

    PayloadStore.write = measured
    return nested


def p95(samples):
    return round(sorted(samples)[math.ceil(.95 * len(samples)) - 1], 2) if samples else None


async def client(url):
    import httpx

    async with httpx.AsyncClient(base_url=url, timeout=120, trust_env=False) as http:
        users = []
        for i in range(5):
            response = await http.post('/api/v1/auth/register', json={
                'username': f'loadrun{i}', 'display_name': 'test', 'password': 'Local01Test!fixture',
            })
            assert response.status_code == 201, response.status_code
            auth = {'Authorization': 'Bearer ' + response.json()['access_token']}
            workspace = (await http.get('/api/v1/workspaces', headers=auth)).json()[0]['id']
            users.append({**auth, 'X-Workspace-ID': workspace})

        async def create(i):
            headers = users[1 + i % 4]
            resp = await http.post('/api/v1/sessions', headers=headers, json={'title': f'load{i}'})
            assert resp.status_code == 201, resp.status_code
            return f"/api/v1/sessions/{resp.json()['id']}/messages", headers

        pages = [await create(0), await create(0)]
        print(json.dumps([users[1]['X-Workspace-ID'], *[path.split('/')[-2] for path, _ in pages]]), flush=True)
        assert input() == 'seeded'
        params = {'limit': 50, 'compact': 'false'}
        tag = (await http.get(pages[1][0], headers=pages[1][1], params=params)).headers['etag']

        async def read(k):
            path, headers = pages[k]
            headers = {**headers, 'If-None-Match': tag} if k else headers
            start = now()
            resp = await http.get(path, headers=headers, params=params)
            assert resp.status_code == (304 if k else 200), resp.status_code
            return (now() - start) * 1000

        await read(0)
        await read(1)
        for name, n, concurrency, pairs in json.loads(input()):
            paths = [await create(0 if name == 'solo12' else i) for i in range(n)]
            pending, completed, reads = iter(paths), [], [[], []]
            print('ready', flush=True)
            assert input() == 'go'

            async def write():
                for path, headers in pending:
                    start = now()
                    resp = await http.post(path + '/stream', headers=headers, json={'content': 'test'})
                    end = now()
                    assert resp.status_code == 200 and b'message.completed' in resp.content, resp.status_code
                    assert b'message.failed' not in resp.content
                    completed.append(((end - start) * 1000, end))

            async def poll(k, i):
                await asyncio.sleep(max(0, started + .025 * i - now()))
                reads[k].append(await read(k))

            started = now()
            await asyncio.gather(*(write() for _ in range(concurrency)),
                                 *(poll(k, i) for i in range(pairs) for k in range(2)))
            assert len(completed) == n
            print(json.dumps(dict(gen_s=round(max(t for _, t in completed) - started, 3),
                                  p95_ms=p95([v for v, _ in completed]), read200_ms=p95(reads[0]),
                                  read304_ms=p95(reads[1]))), flush=True)
            assert input() == 'verify'
            for path, headers in paths:
                data = (await http.get(path, headers=headers, params=params)).json()
                answer, = [row for row in data['items'] if row['role'] == 'assistant']
                assert answer['status'] == 'completed' and answer['content']
                if name.startswith('long'):
                    assert answer['content'] == PIECE * STEPS, len(answer['content'])
                else:
                    assert answer['content'] == '\u4f60\u597d\uff0c\u4e16\u754c'
                mid = answer['id']
                events = (await http.get(f'{path}/{mid}/events', headers=headers, params={'limit': 500})).json()
                assert isinstance(events, list) and events and events[-1]['type'] == 'message.completed', str(type(events))
                assert [e['sequence'] for e in events] == list(range(1, len(events) + 1))
                assert len({e['event_id'] for e in events}) == len(events)
            print('verified', flush=True)


def worker(label, pair, out, journal_pairs=0):
    root = Path.cwd()
    sys.path[:0] = [str(root), str(root / 'tests/api')]
    isolation = runpy.run_path('tests/conftest.py')
    api = runpy.run_path('tests/api/conftest.py')
    import pytest
    import uvicorn
    from app.core import admission, database as db, turn_latency
    from app.domain.models import Message, utc_now
    from app.main import app
    from app.providers.ports.model import ProviderStreamEvent
    from model_stub import StubModelProvider

    isolation['_assert_engine_is_not_real_database']()
    api['stub_chat_service'].__wrapped__(pytest.MonkeyPatch())
    marks = []
    turn_latency.TurnLatency.report = lambda trace: marks.append(dict(trace.marks))

    def paced_answer(self, *args, **kwargs):
        for _ in range(STEPS):
            time.sleep(.012)
            yield PIECE

    def paced_chat(self, *args, **kwargs):
        for text in paced_answer(self):
            yield ProviderStreamEvent(type='text_delta', content=text)
        yield ProviderStreamEvent(type='completed', finish_reason='stop')

    sock = socket.socket()
    sock.bind(('127.0.0.1', 0))
    sock.listen(256)
    server = uvicorn.Server(uvicorn.Config(app, log_level='warning', access_log=False, timeout_graceful_shutdown=5))
    thread = threading.Thread(target=server.run, kwargs={'sockets': [sock]}, daemon=True)
    thread.start()
    while not server.started:
        assert thread.is_alive()
        time.sleep(.05)
    with db.source_engine.connect() as conn:
        assert conn.exec_driver_sql('PRAGMA synchronous').scalar_one() == 2
        assert conn.exec_driver_sql('PRAGMA journal_mode').scalar_one() == 'wal'
    child = subprocess.Popen([sys.executable, '-B', __file__, '--client', f'http://127.0.0.1:{sock.getsockname()[1]}'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

    def send(text):
        print(text, file=child.stdin, flush=True)

    def receive():
        text = child.stdout.readline().strip()
        assert text, 'HTTP driver exited'
        return text

    try:
        workspace, small, large = json.loads(receive())
        dt = utc_now()
        with db.SessionLocal() as dbs:
            for sid, size in [(small, 150), (large, 31000)]:
                text = 't' * size
                for i in range(50):
                    dbs.add(Message(workspace_id=workspace, session_id=sid, role='assistant', content=text,
                                    parts=[{'type': 'text', 'content': text}], created_at=dt + timedelta(seconds=i)))
            dbs.commit()
        send('seeded')
        long_cases = [('long', 6, 6, 0)]
        fixed = bool(getattr(db.engine.dialect, 'layout_id', None))
        nested = observe_nested_writes(db) if fixed else []
        journals = getattr(db.settings, 'sqlite_stream_journals', False) if not fixed else False
        if label == 'after' and journals:
            long_cases.append(('long_unsharded', 6, 6, 0))
            if int(pair) % 2 == 0:
                long_cases.reverse()
        cases = CASES + long_cases
        if journal_pairs:
            assert journals and label == 'after'
            # Avoid starting one variant immediately after the 32-client burst.
            # Warm both paths before rotating the order within a single server.
            cases = [CASES[0], *long_cases]
            for index in range(journal_pairs):
                cases.extend(reversed(long_cases) if index % 2 else long_cases)
        send(json.dumps(cases))
        for index, (name, n, concurrency, pairs) in enumerate(cases):
            assert receive() == 'ready'
            if name.startswith('long'):
                if journals:
                    db.settings.sqlite_stream_journals = journals if name == 'long' else False
                StubModelProvider.stream_chat = paced_chat
                StubModelProvider.stream_answer = paced_answer
            gate = admission.build_agent_stream_gate()
            admission.configure_agent_stream_gate(gate)
            marks.clear()
            before = db.snapshot_sqlite_metrics()
            pool = db.engine.pool_metrics()
            nested.clear()
            send('go')
            result = json.loads(receive())
            result.update(payload_writes_inside_gate=len(nested), payload_ms_inside_gate=round(sum(nested), 2))
            after = db.snapshot_sqlite_metrics()
            result.update({k: round(after.get(k, 0) - before.get(k, 0), 2) for k in (
                'write_transactions', 'write_ms', 'gate_wait_ms', 'gate_timeouts', 'locked_retries',
                'journal_write_transactions', 'journal_write_ms', 'journal_gate_wait_ms', 'journal_gate_timeouts',
                'payload_write_transactions', 'payload_write_ms',
            )})
            counts = gate.snapshot()
            result.update(pair=int(pair), revision=label, case=name, requests=n, clients=concurrency, reads=pairs * 2,
                          journal_mode='fixed' if fixed else getattr(db.settings, 'sqlite_stream_journals', False),
                          pool_timeouts=db.engine.pool_metrics()['checkout_timeouts'] - pool['checkout_timeouts'],
                          first_encoded_ms=p95([r['sse_encoded'] for r in marks if 'sse_encoded' in r]),
                          peak=counts['peak_in_flight'], rejected=counts['rejected'], expired=counts['queue_expired'],
                          queue_peak=counts['queue_peak'], queue_wait_s=counts['queue_wait_seconds'])
            assert counts['released'] == counts['acquired'] == n and not counts['queued'] and not counts['in_flight']
            send('verify')
            assert receive() == 'verified'
            if name == 'long' and label == 'after' and journals is True:
                assert result['journal_write_transactions'] > 0, 'Long workload did not exercise a journal'
            if name == 'long_unsharded':
                assert not result['journal_write_transactions']
            if journal_pairs and index >= 3:
                result['pair'] = 1 + (index - 3) // 2
            if name != 'warm' and (not journal_pairs or index >= 3):
                print(json.dumps(result), flush=True)
                if out:
                    with open(out, 'a', encoding='utf-8') as file:
                        print(json.dumps(result), file=file)
        assert child.wait(timeout=15) == 0
        with db.source_engine.connect() as conn:
            assert conn.exec_driver_sql('PRAGMA quick_check(1)').scalar_one() == 'ok'
            assert conn.exec_driver_sql('PRAGMA foreign_key_check').first() is None
            if fixed:
                from app.core.sqlite_shards import FILES
                for i in range(len(FILES)):
                    shard = conn.info['lg_store'].open(i)
                    assert shard.execute('PRAGMA quick_check').fetchall() == [('ok',)]
                    if i < 4:
                        assert shard.execute('SELECT count(*) FROM objects').fetchone()[0] > 0
                        assert not shard.execute('SELECT 1 FROM live_text').fetchone()
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait()
        server.should_exit = True
        thread.join(15)
        assert not thread.is_alive()


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('This benchmark requires assertions')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--before', type=Path)
    parser.add_argument('--pairs', type=int, default=1)
    parser.add_argument('--journal-pairs', type=int, default=0)
    parser.add_argument('--out', type=Path)
    parser.add_argument('--worker', nargs=2)
    parser.add_argument('--client')
    args = parser.parse_args()
    if args.client:
        asyncio.run(client(args.client))
    elif args.journal_pairs:
        if args.before or args.pairs != 1 or args.journal_pairs < 2 or args.journal_pairs % 2:
            parser.error('--journal-pairs requires an even positive count without --before or --pairs')
        if args.out:
            args.out.touch(exist_ok=False)
        worker('after', 1, args.out, args.journal_pairs)
    elif args.worker:
        worker(*args.worker, args.out)
    else:
        targets = [('after', Path.cwd())]
        if args.before:
            targets.insert(0, ('before', args.before.resolve()))
        output = []
        if args.out:
            args.out.touch(exist_ok=False)
            output = ['--out', str(args.out.resolve())]
        for pair in range(1, args.pairs + 1):
            for label, cwd in targets:
                # Only the parent can reliably remove the worker's temporary WAL
                # and shard files on Windows after pooled handles have closed.
                with tempfile.TemporaryDirectory(prefix='lg-writer-bench-') as temp:
                    subprocess.run([sys.executable, '-B', str(Path(__file__).resolve()), '--worker', label, str(pair),
                                    *output], cwd=cwd, check=True, timeout=300,
                                   env={**os.environ, 'TMP': temp, 'TEMP': temp, 'TMPDIR': temp})
            targets.reverse()
