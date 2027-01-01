"""Score paired memory_package_replay logs. Never counts a provider request as an answer."""
from __future__ import annotations

from argparse import ArgumentParser
from collections import Counter, defaultdict
from hashlib import sha256
import json
from math import ceil
from pathlib import Path
from random import Random
from statistics import median

from scripts.memory_package_replay import digest


RESOURCES = ("memory_input_tokens", "memory_output_tokens", "total_tokens", "model_calls", "cost_microunits",
             "embedding_calls", "embedding_tokens", "cpu_ms", "db_read_pages", "db_write_pages", "wal_bytes",
             "network_bytes", "disk_bytes", "peak_rss_bytes", "peak_workers", "ttft_p95_ms", "ttft_p99_ms", "db_wait_p95_ms")
SEED = 20270101


def read_log(path):
    raw = path.read_bytes()
    data = json.loads(raw.decode("utf-8-sig").strip().splitlines()[-1])
    if digest(data["plan"]) != data["workloadId"]:
        raise ValueError(f"changed plan in {path.name}")
    data["proof"] = {"log": path.name, "sha256": sha256(raw).hexdigest()}
    return data


def observations(run):
    samples = iter(run["samples"])
    admissions = iter(run["admissions"])
    cases = {}
    for case in run["plan"]["cases"]:
        user = case["subject"]
        if user in cases:
            raise ValueError("repeated subject cluster")
        counts = Counter()
        phases = {}
        for i, (_, unsupported) in enumerate(case["sources"]):
            row = next(admissions, None)
            if not row or row["key"] != f"{user}-{i}":
                raise ValueError("incomplete or reordered admissions")
            counts["proposed"] += 1
            counts["accepted"] += int(row["accepted"])
            counts["unsupported"] += int(row["accepted"] and unsupported is not None)
            counts["rejected_supported"] += int(not row["accepted"] and unsupported is None)
        for phase, _, required, banned in case["steps"]:
            sample = next(samples, None)
            if not sample or (sample["subject"], sample["phase"]) != (user, phase) or phase in phases:
                raise ValueError("incomplete or reordered package observations")
            wire = sample["wire"]
            recalled = sum(term in wire for term in required)
            wrong = sum(term in wire for term in banned)
            phases[phase] = Counter(packages=1, matched=int(recalled == len(required) and not wrong),
                                    banned_packages=int(wrong > 0), required=len(required), recalled=recalled)
            counts.update(phases[phase])
        cases[user] = (counts, phases)
    if next(admissions, None) or next(samples, None) or not cases:
        raise ValueError("unexpected additional records or empty study")
    return cases


def percentile(values, fraction):
    return sorted(values)[max(0, ceil(len(values)*fraction)-1)] if values else None


def rates(counts):
    return {name: counts[num] / counts[den] if counts[den] else None for name, num, den in (
        ("package_match", "matched", "packages"), ("pollution", "unsupported", "accepted"),
        ("required_recall", "recalled", "required"))}


def quality(a, b):
    def totals(keys, phase=None):
        pair = [Counter(), Counter()]
        results = dict(wins=0, losses=0, bothCorrect=0, bothWrong=0)
        for key in keys:
            for dest, data in zip(pair, (a, b), strict=True):
                dest.update(data[key][1][phase] if phase else data[key][0])
            for step in ([phase] if phase else a[key][1]):
                old, new = [data[key][1][step]["matched"] for data in (a, b)]
                results[("bothWrong", "wins", "losses", "bothCorrect")[old*2+new]] += 1
        return dict(baseline=dict(pair[0]), candidate=dict(pair[1]), packages_only=results)

    keys = list(a)
    output = totals(keys)
    output["subjects"] = len(keys)
    output["phases"] = {phase: totals(keys, phase) for phase in a[keys[0]][1]}
    draws = defaultdict(list)
    rng = Random(SEED)
    for _ in range(2000 if len(keys) >= 2 else 0):
        sample = totals(rng.choices(keys, k=len(keys)))
        old, new = rates(Counter(sample["baseline"])), rates(Counter(sample["candidate"]))
        for name in old:
            if old[name] is not None and new[name] is not None:
                draws[name].append(new[name]-old[name])
    output["cluster_bootstrap"] = {"seed": SEED, "draws": 2000 if draws else 0,
        "difference_95": {k: [percentile(v, .025), percentile(v, .975)] for k, v in draws.items() if len(v) == 2000}}
    return output


def summarize(pairs):
    a, b = pairs[0]
    left, right = observations(a), observations(b)
    def wires(run):
        return [r['wire'] for r in run['samples']]

    for old, new in pairs:
        if old["plan"] != new["plan"] or old["plan"] != a["plan"] or old["sqlite"] != new["sqlite"] or old["page_size"] != new["page_size"]:
            raise ValueError("unequal plans or SQLite configuration")
        if observations(old) != left or observations(new) != right:
            raise ValueError("quality varied between runs; report the individual batches")
        if wires(a) != wires(old) or wires(b) != wires(new):
            raise ValueError("provider payload varied between runs despite equal scores")
    result = dict(format="lg-memory-packages/v1", workloadId=a["workloadId"], split=a["plan"]["split"],
                  scope=a["scope"], answers="NOT_VERIFIED", batches=len(pairs), quality=quality(left, right),
                  page_size=a["page_size"], sqlite=a["sqlite"], resources={}, streams={})
    for ix, name in enumerate(("baseline", "candidate")):
        runs = [pair[ix] for pair in pairs]
        resources = {}
        for key in RESOURCES:
            values = [r.get(key) for r in runs]
            resources[key] = ({"status": "measured", "median": median(values), "batches": values}
                              if all(v is not None for v in values) else {"status": "unknown"})
        result["resources"][name] = resources
        phases = defaultdict(list)
        concurrent = []
        for run in runs:
            for row in run["samples"]:
                phases[row["phase"]].append(row["elapsed_ms"])
            concurrent.extend(run["concurrent_supplement"])
        phases["concurrent"] = [r["ms"] for r in concurrent]
        result["streams"][name] = dict(wire_digest=digest(wires(runs[0])), proof=[r["proof"] for r in runs], initial_bytes=[r["initial_bytes"] for r in runs],
            concurrent_valid=sum(r["valid"] for r in concurrent), concurrent_total=len(concurrent),
            package_latency_ms={k: dict(n=len(v), p50=median(v), p95=percentile(v, .95), p99=percentile(v, .99) if len(v)>=100 else None)
                                for k, v in phases.items() if v})
    return result


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--pair", nargs=2, action="append", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(summarize([(read_log(a), read_log(b)) for a, b in args.pair]), indent=2))
