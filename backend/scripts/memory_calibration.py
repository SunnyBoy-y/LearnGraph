"""Deterministic, offline sensitivity check. No model, external corpus or configured store."""
from __future__ import annotations

from collections import Counter
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory


def evaluate():
    from app.domain.models import Evidence
    from app.services.memory_learning import Parameters, reduce_performance, choice_tendency

    # Fixed outcomes and cutoffs. Holdout has new subjects, item families, and a later time interval.
    cohorts = {
        "development": ["000001111111", "111110000000", "110110111011", "001001000100", "010101010101", "101010101010"],
        "time_holdout": ["000011011111", "111100100000", "111010111110", "000101000001", "001100110011", "110011001100"],
    }
    options = [1., .9, .8, .6]
    plan = {"cohorts": cohorts, "start": "2026-09-01T00:00:00+00:00", "offset_days": 60,
            "min_prefix": 4, "decay": options, "choice_counts": [0, 2, 4, 6, 7, 8], "thresholds": [.9, .95, .99]}
    result = {"plan": plan, "workloadId": sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest(),
              "scope": "synthetic temporal sensitivity only; binary direction, not calibrated probability or treatment effect",
              "performance": {}, "choices": {}}
    for split, cohort in enumerate(cohorts):
        start = datetime.fromisoformat(plan["start"]) + timedelta(days=split*plan["offset_days"])
        arms = {}
        for decay in options:
            metrics = Counter(n=0, correct=0, missed=0, false_positive=0, changes=0)
            per_subject = []
            for subject, sequence in enumerate(cohorts[cohort]):
                prior = None
                rows, calls = [], []
                for idx, y in enumerate(sequence):
                    at = start + timedelta(days=idx)
                    # Forecast before constructing the next observation; equal scores abstain.
                    if len(rows) >= plan["min_prefix"]:
                        score = reduce_performance(rows, at, Parameters(decay=decay))["recent"]
                        prediction = None if abs(score-.5) < 1e-10 else int(score > .5)
                        calls.append({"at": at.date().isoformat(), "recent": score, "prediction": prediction, "outcome": int(y)})
                        metrics["n"] += 1
                        metrics["correct"] += int(prediction == int(y))
                        metrics["abstain"] += int(prediction is None)
                        metrics["missed"] += int(prediction != 1 and y == "1")
                        metrics["false_positive"] += int(prediction == 1 and y == "0")
                        metrics["changes"] += int(prior is not None and prediction is not None and prior != prediction)
                        if prediction is not None:
                            prior = prediction
                    key = f"{cohort}-{subject}-{idx}"
                    rows.append(Evidence(id=key, source_type="exercise", created_at=at, score=float(y), status="accepted",
                        result="correct" if int(y) else "incorrect", validity_status="active", assistance_level=0, difficulty=1,
                        metadata_json={"opportunity_id":key, "item_family":f"{cohort}-{idx%2}", "variant_id":key}))
                per_subject.append(calls)
            arms[str(decay)] = {"metrics": dict(metrics), "subjects": per_subject}
        result["performance"][cohort] = arms
    for threshold in plan["thresholds"]:
        raw = []
        for wins in plan["choice_counts"]:
            for variant in ("independent", "passive", "single-session", "rejection"):
                rows = [dict(root=str(i), session="a" if variant == "single-session" else str(i%4),
                    options=["a","b"] if i%2 else ["b","a"], chosen="a" if i<wins else "b",
                    assigned_by="user", active_selection=variant != "passive") for i in range(8)]
                stats = choice_tendency(rows, "a", rejected=variant == "rejection", params=Parameters(choice_threshold=threshold))
                raw.append({"wins":wins, "variant":variant, **stats})
        result["choices"][str(threshold)] = raw
    return result


if __name__ == "__main__":
    with TemporaryDirectory(prefix="lg-parameters-") as tmp:
        root = Path(tmp)
        os.environ.update(LEARNGRAPH_DATABASE_URL=f"sqlite:///{root.as_posix()}/isolated.db", LEARNGRAPH_ENV="test",
                          LEARNGRAPH_STORAGE_ROOT=str(root/"files"), LEARNGRAPH_MEMORY_ROOT=str(root/"memory"),
                          LEARNGRAPH_MODELS_DEV_REFRESH_ENABLED="false", LEARNGRAPH_SECRET_PROVIDER="environment")
        sys.path.insert(0, str(Path.cwd()))
        print(json.dumps(evaluate()))
