"""Compare warm source-refresh cost with a Git revision; no model or DB workload."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import random
import statistics
import subprocess
import sys
import tempfile
import time
import types

BACKEND = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline-ref', default='HEAD')
    parser.add_argument('--iterations', type=int, default=10)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    if args.iterations < 2:
        parser.error('Use at least two interleaved samples')
    baseline = subprocess.run(['git', 'show', args.baseline_ref + ':backend/app/services/skill_package.py'],
                              cwd=BACKEND.parent, check=True, capture_output=True, encoding='utf-8').stdout
    with tempfile.TemporaryDirectory(prefix='learngraph-source-benchmark-') as directory:
        root = Path(directory)
        os.environ.update(LEARNGRAPH_DATABASE_URL='sqlite:///' + (root / 'audit.db').as_posix(),
                          LEARNGRAPH_STORAGE_ROOT=str(root / 'storage'),
                          LEARNGRAPH_MEMORY_ROOT=str(root / 'memory'),
                          LEARNGRAPH_SECRET_PROVIDER='environment')
        sys.path.insert(0, str(BACKEND))
        from app.services import skill_package as current
        legacy = types.ModuleType('learngraph_benchmark_baseline')
        legacy.__file__ = current.__file__
        sys.modules[legacy.__name__] = legacy
        exec(compile(baseline, current.__file__, 'exec'), legacy.__dict__)
        before, after = legacy._shipped_sources(), current._shipped_sources()
        assert set(before) == set(after)
        assert all(before[key][0] == after[key][0] and before[key][2] == after[key][2] for key in before)
        samples = {'before': [], 'after': []}
        randomizer = random.Random(7)
        for _ in range(args.iterations):
            order = [('before', legacy), ('after', current)]
            randomizer.shuffle(order)
            for name, module in order:
                module._source_snapshot = None
                started = time.perf_counter()
                module._shipped_sources()
                samples[name].append((time.perf_counter() - started) * 1000)
        report = {'scope': 'Warm source refresh only; no model, DB workload or deployment',
                  'baseline_ref': args.baseline_ref, 'samples_ms': samples,
                  'before_median_ms': statistics.median(samples['before']),
                  'after_median_ms': statistics.median(samples['after']),
                  'verified_packages': len(before),
                  'verified_files': sum(len(value[0]) for value in before.values()),
                  'same_contents_and_content_hashes': True}
        if args.output:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
        print(json.dumps(report))
        database = sys.modules.get('app.core.database')
        if database is not None:
            database.engine.dispose()


if __name__ == '__main__':
    main()
