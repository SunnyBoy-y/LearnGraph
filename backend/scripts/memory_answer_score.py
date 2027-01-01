"""Score blinded offline model answers separately from package observations."""
from __future__ import annotations

from argparse import ArgumentParser
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
from random import Random
import re
from statistics import median
import unicodedata

from scripts.memory_compare import SEED, percentile, read_log


def verdict(step, result):
    phase, _, required, banned = step
    answer = unicodedata.normalize('NFKC', result.get('answer', ''))
    compact = re.sub(r'[\s。.!！,，*「」“”\'"`]+', '', answer)
    if not compact or result.get('reason') != 'stop':
        return 'incomplete'
    if any(x in compact for x in banned):
        return 'forbidden'
    key = required[0] if required else '199' if phase == 'abstain' else '不知道'
    return 'correct' if compact == key else 'incorrect'


def score(plan, answers, mapping):
    steps = {(c['subject'], step[0]): step for c in plan['cases'] for step in c['steps']}
    if not steps or len(steps) != sum(len(c['steps']) for c in plan['cases']):
        raise ValueError('Invalid workload')
    blinded = {}
    for row in answers:
        key = (row['subject'], row['phase'])
        if key not in steps or row['id'] in blinded:
            raise ValueError('Duplicate or unexpected answer')
        blinded[row['id']] = (key, verdict(steps[key], row), row)
    if set(blinded) != set(mapping):
        raise ValueError('Missing answer or side')
    sides = {'baseline': {}, 'candidate': {}}
    for code, (key, result, row) in blinded.items():
        side = sides[mapping[code]]
        if key in side:
            raise ValueError('Repeated answer in one arm')
        side[key] = (result, row)
    if any(set(rows) != set(steps) for rows in sides.values()):
        raise ValueError('Missing opportunity')
    paired = dict(wins=0, losses=0, bothCorrect=0, bothWrong=0)
    phases, deltas, mistakes = {}, {}, []
    for key in steps:
        subject, phase = key
        a, b = [side[key][0] == 'correct' for side in sides.values()]
        category = ('bothWrong', 'wins', 'losses', 'bothCorrect')[2*a+b]
        paired[category] += 1
        phases.setdefault(phase, Counter())[category] += 1
        deltas.setdefault(subject, []).append(b-a)
        if not (a and b):
            mistakes.append(dict(subject=subject, phase=phase, result=category,
                rows=[side[key][1]['id'] for side in sides.values()]))
    rng = Random(SEED)
    draws = []
    for _ in range(2000 if len(deltas)>1 else 0):
        sample = rng.choices(list(deltas.values()), k=len(deltas))
        draws.append(sum(map(sum, sample))/sum(map(len, sample)))
    arms = {}
    for name, rows in sides.items():
        counts = Counter(result for result, _ in rows.values())
        latency = [r['ttft_ms'] for _, r in rows.values() if r.get('ttft_ms') is not None]
        totals = {}
        for metric in ['prompt', 'output', 'body_bytes', 'response_bytes', 'cached', 'server_cpu_ms']:
            values = [row.get(metric) for _, row in rows.values()]
            valid = (int, float) if metric == 'server_cpu_ms' else (int,)
            totals[metric] = sum(values) if all(type(x) in valid and x >= 0 for x in values) else None
        arms[name] = dict(opportunities=len(rows), scores=counts, totals=totals,
            ttft_ms=dict(n=len(latency), p50=median(latency) if latency else None,
                         p95=percentile(latency,.95), p99=percentile(latency,.99) if len(latency)>=100 else None))
    return dict(arms=arms, paired=paired, phases=phases, mistakes=mistakes, subjects=len(deltas),
        bootstrap=dict(seed=SEED, draws=len(draws), delta95=[percentile(draws,.025), percentile(draws,.975)]))


def report(directory: Path, paths):
    def read(name):
        return json.loads((directory/name).read_bytes())
    spec = read('plan.json')
    logs = [read_log(p) for p in paths]
    if len(paths) != 2 or logs[0]['plan'] != logs[1]['plan'] or logs[0]['workloadId'] != spec['workloadId']:
        raise ValueError('Unequal workloads')
    if spec['input_files'] != {p.name:log['proof']['sha256'] for p, log in zip(paths, logs)}:
        raise ValueError('Changed input evidence')
    raw = (directory/'answers.jsonl').read_bytes()
    result = score(logs[0]['plan'], [json.loads(line) for line in raw.splitlines()], read('mapping.json'))
    return dict(**result, model=read('engine.json'), workload=spec, proof=sha256(raw).hexdigest())


if __name__ == '__main__':
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('packages', type=Path, nargs=2)
    args = parser.parse_args()
    print(json.dumps(report(args.directory, args.packages), indent=2))
