"""Same WAL/FULL checkpoint writes, one file vs four. No HTTP or catalogue work."""
import argparse
import json
import math
import sqlite3
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from pathlib import Path
from threading import Barrier, Lock
from time import perf_counter

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.core.sqlite_shards import LIVE_TABLE, shard_number


def run(root, files, workers, rounds):
    paths = [root / f'{index}.db' for index in range(files)]
    locks = [Lock() for _ in paths]
    barrier = Barrier(workers)
    body = b'checkpoint' * 800
    sessions = []
    for i in range(workers):
        # Balance deliberately. Real workloads can hash several hot sessions
        # to one file; the HTTP benchmark does not impose this distribution.
        session = f'session-{i}'
        while shard_number('w', session) != i % 4:
            session += 'x'
        sessions.append(session)

    def writer(session):
        slot = shard_number('w', session) % files
        with closing(sqlite3.connect(paths[slot])) as db:
            db.execute('PRAGMA synchronous=FULL')
            assert db.execute('PRAGMA journal_mode').fetchone() == ('wal',)
            barrier.wait(timeout=60)
            start = perf_counter()
            latencies = []
            for number in range(rounds):
                t = perf_counter()
                with locks[slot], db:
                    db.execute('''INSERT INTO live_text VALUES(?,?,?,?,?,?,?,?)
                        ON CONFLICT(workspace,session,message,version) DO UPDATE SET
                        sequence=excluded.sequence,tail_id=excluded.tail_id,body=excluded.body''',
                               ('w', session, 'm', 'v', 'base', str(number), number, body))
                latencies.append((perf_counter() - t) * 1000)
            return start, perf_counter(), latencies

    with ExitStack() as stack:
        keepers = [stack.enter_context(closing(sqlite3.connect(path))) for path in paths]
        for db in keepers:
            assert db.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',)
            db.execute('PRAGMA synchronous=FULL')
            db.execute(LIVE_TABLE)
        with ThreadPoolExecutor(workers) as pool:
            records = list(pool.map(writer, sessions))
        elapsed = max(end for _, end, _ in records) - min(start for start, _, _ in records)
        times = sorted(t for _, _, group in records for t in group)
        for slot, db in enumerate(keepers):
            assert db.execute('PRAGMA quick_check').fetchall() == [('ok',)]
            assert set(db.execute('SELECT session,sequence,body FROM live_text')) == {
                (sid, rounds - 1, body) for sid in sessions if shard_number('w', sid) % files == slot}
        return dict(files=files, workers=workers, transactions=len(times), seconds=round(elapsed, 3),
                    tps=round(len(times) / elapsed, 2), p95_ms=round(times[math.ceil(.95 * len(times)) - 1], 2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pairs', type=int, default=3)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    if not __debug__:
        parser.error('Run with assertions enabled')
    with args.out.open('x', encoding='utf-8') as output:
        for pair in range(args.pairs):
            for files in ((4, 1) if pair % 2 else (1, 4)):
                with tempfile.TemporaryDirectory(prefix='lg-writers-') as temp:
                    result = json.dumps(dict(pair=pair + 1, **run(Path(temp), files, 12, 20)))
                    print(result, flush=True)
                    print(result, file=output, flush=True)
