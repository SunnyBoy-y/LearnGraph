"""Negative controls for the offline package scorer, not product observations."""
from copy import deepcopy

import pytest

from scripts.memory_compare import observations, summarize
from scripts.memory_package_replay import workload, digest


def example():
    plan = workload()
    plan["cases"] = plan["cases"][:2]
    admissions, samples = [], []
    for row in plan["cases"]:
        for i in range(len(row["sources"])):
            admissions.append({"key": row["subject"]+f"-{i}", "accepted": i < 2})
        for phase, _, required, _ in row["steps"]:
            samples.append({"subject": row["subject"], "phase": phase, "wire": " ".join(required), "elapsed_ms": 1})
    return dict(plan=plan, workloadId=digest(plan), admissions=admissions, samples=samples, sqlite="test", page_size=4096,
                proof={}, initial_bytes=1, scope="negative control", concurrent_supplement=[])


def test_scorer_recomputes_results_from_wire_and_does_not_inflate_clusters():
    a = example()
    b = deepcopy(a)
    a["samples"][0].update(wire="", ok=True)
    b["samples"][1].update(wire="", ok=True)
    report = summarize([(a, b)] * 2)
    assert report["quality"]["packages_only"] == dict(wins=1, losses=1, bothCorrect=18, bothWrong=0)
    assert report["quality"]["subjects"] == 2 and report["answers"] == "NOT_VERIFIED"
    assert len(report["resources"]["candidate"]) == 18
    assert all(v == {"status": "unknown"} for v in report["resources"]["candidate"].values())


def test_scorer_rejects_missing_changed_or_inconsistent_batches():
    a = example()
    b = deepcopy(a)
    b["samples"].pop()
    with pytest.raises(ValueError, match="incomplete"):
        observations(b)
    b = deepcopy(a)
    b["plan"]["budget"] = 20
    with pytest.raises(ValueError, match="unequal"):
        summarize([(a, b)])
    b = deepcopy(a)
    b["samples"][1]["wire"] = ""
    with pytest.raises(ValueError, match="varied"):
        summarize([(a, a), (a, b)])
    b = deepcopy(a)
    b["samples"][1]["wire"] += " "
    for pair in [(a, b), (b, a)]:
        with pytest.raises(ValueError, match="provider payload"):
            summarize([(a, a), pair])


def test_replay_clock_and_ids_are_reproducible_and_restored():
    from app.domain import models
    from app.services import memory
    from scripts.memory_package_replay import business_clock
    originals = (models.datetime, models.uuid4, memory.uuid4)
    plan = workload()
    samples = []
    for _ in range(2):
        with business_clock(plan):
            assert models.utc_now().isoformat() == plan['source_time']
            samples.append((models.new_id(), memory._memory_id()))
        assert (models.datetime, models.uuid4, memory.uuid4) == originals
    assert samples[0] == samples[1]


def test_answer_scorer_requires_blind_complete_pairs_and_counts_errors():
    from scripts.memory_answer_score import score
    case = workload('confirmation')['cases'][0]
    case['steps'] = case['steps'][:1]
    plan = {'cases': [case]}
    mapping = {'x':'candidate', 'y':'baseline'}
    answer = dict(subject=case['subject'], phase='cold', answer=case['old'], reason='stop')
    rows = [dict(answer, id='y'), dict(answer, id='x', score='correct')]
    for error in ({'reason':'timeout'}, {'answer':''}, {'answer':case['false']}, {'answer':case['old'][:-1]}):
        changed = [rows[0], {**rows[1], **error}]
        result = score(plan, changed, mapping)
        assert result['paired']['losses'] == 1
        assert result['arms']['candidate']['opportunities'] == 1
        assert result['arms']['candidate']['totals']['prompt'] is None
    for invalid in [rows[:1], rows + rows, [rows[1], rows[1]]]:
        with pytest.raises(ValueError):
            score(plan, invalid, mapping)
