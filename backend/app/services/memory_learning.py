"""Deterministic evidence reducers. Performance is descriptive, never a calibrated probability."""
from __future__ import annotations

from collections import defaultdict
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timedelta
from math import comb, isfinite, sqrt

from app.core.datetime_utils import normalize_utc
from app.domain.models import Evidence


@dataclass(frozen=True)
class Parameters:
    decay: float = .8
    failure_decay: float = .6
    stale_days: int = 60
    choice_window: int = 20
    choice_min: int = 8
    choice_threshold: float = .95
    wilson_z: float = 1.96


DEFAULT = Parameters()


def wilson(successes: int, n: int, z: float = DEFAULT.wilson_z) -> float:
    if not n:
        return 0.
    p = successes / n
    return (p + z*z/(2*n) - z*sqrt(p*(1-p)/n + z*z/(4*n*n))) / (1 + z*z/n)


def choice_tendency(events: list[dict], option: str, *, rejected=False, previous=False, params=DEFAULT) -> dict:
    eligible = {}
    for entry in events:
        options = entry.get("options", [])
        if (not entry.get("root") or not entry.get("session") or len(set(options)) != 2 or option not in options
                or entry.get("chosen") not in options or entry.get("assigned_by") != "user"
                or not entry.get("active_selection") or entry.get("forced")):
            continue
        eligible.setdefault(entry["root"], entry)
    sample = list(eligible.values())[-params.choice_window:]
    s = sum(x["chosen"] == option for x in sample)
    n = len(sample)
    probability = sum(comb(n+1, i) for i in range(s+1)) / 2**(n+1)
    diverse = len({x["session"] for x in sample}) >= 3 and len({tuple(x["options"]) for x in sample}) > 1
    usable = (not rejected and n >= params.choice_min and diverse
              and probability >= .75 and (previous or probability > params.choice_threshold))
    return {"n": n, "s": s, "mean": (s+1)/(n+2), "above_half": probability,
            "adaptation": option if usable else None, "kind": "hypothesis", "effect": None}


def compare_outcomes(events: list[dict], a: str, b: str) -> dict:
    strata = defaultdict(lambda: defaultdict(list))
    seen, unknown = set(), 0
    for event in events:
        if event["root"] in seen or event["action"] not in {a, b}:
            continue
        seen.add(event["root"])
        score = event.get("score")
        if (not event.get("independent") or event.get("mixed") or score is None
                or not 0 <= score <= 1 or not 0 < event.get("lag_hours", 0) <= 168):
            unknown += 1
            continue
        key = tuple(event.get(k) for k in ("subject", "node", "difficulty", "prior", "rubric", "period"))
        key += (event.get("family", "-"),)
        if None in key:
            unknown += 1
            continue
        strata[key][event["action"]].append(score)
    total = diff = covered = 0
    for group in strata.values():
        left, right = group[a], group[b]
        weight = min(len(left), len(right))
        if weight:
            covered += 1
            total += weight
            diff += weight*(sum(left)/len(left)-sum(right)/len(right))
    return {"matched": total, "delta": diff/total if total else None, "unknown": unknown, "kind": "hypothesis",
            "strata": covered, "eligible": sum(len(v) for group in strata.values() for v in group.values())}


def eligible_grade(row: Evidence) -> bool:
    meta = row.metadata_json or {}
    # A failed, finalized package assessment has status 'rejected' in the
    # evidence ledger. It is not a user-rejected or withdrawn observation.
    formal_failure = (row.status == "rejected" and row.result == "incorrect" and meta.get("learning_attempt_id")
                      and row.source_ref == f"learning-attempt:{meta['learning_attempt_id']}")
    return bool(row.validity_status == "active" and meta.get("grade_status", "final") == "final"
                and row.result in {"correct", "incorrect", "passed", "failed"}
                and (row.status in {"accepted", "approved", "active"} or formal_failure
                     or row.result == "incorrect" and row.status == "pending")
                and (len(meta.get("node_ids", [])) <= 1 or meta.get("diagnosed_node") == row.node_id)
                and meta.get("max_score", 1) > 0)


def current_grades(rows: list[Evidence]):
    """Resolve each attempt before evaluating eligibility, assistance or result windows."""
    latest, first, conflicts = {}, {}, set()
    for row in rows:
        meta = row.metadata_json or {}
        if row.source_type not in {"exercise", "assessment", "exam"}:
            continue
        key = str(meta.get("opportunity_id") or meta.get("answer_record_id") or row.source_ref or row.id)
        attempt = int(meta.get("attempt_index", 1))
        identity = key, attempt
        at = normalize_utc(row.created_at)
        first[identity] = min(first.get(identity, at), at)
        rev = int(meta.get("grade_version", 1))
        assisted = bool(row.assistance_level > 0 or meta.get("hint_count") or attempt != 1 or meta.get("assistance_before"))
        eligible = meta.get("execution_kind") != "experiment" and eligible_grade(row)
        signature = (row.score, row.result, eligible, assisted, meta.get("rubric_rev"), meta.get("difficulty_band"),
                     meta.get("error_code"), meta.get("tests_error"), meta.get("diagnosed_node"), meta.get("course_rev"))
        if identity not in latest or rev > latest[identity][0]:
            latest[identity] = (rev, row, signature)
            conflicts.discard(identity)
        elif rev == latest[identity][0] and signature != latest[identity][2]:
            conflicts.add(identity)
    # A new submission identifier is not a new paper. Resolve regrades first;
    # an earlier withdrawn attempt does not turn a seen variant into a fresh one.
    first_paper = {}
    papers = {}
    for identity, (_, row, _) in latest.items():
        meta = row.metadata_json or {}
        if meta.get("learning_attempt_id") and (row.source_content_hash or meta.get("package_id")):
            paper = (row.workspace_id, meta.get("subject_user_id") or meta.get("actor_id"), row.node_id,
                     row.source_content_hash or meta["package_id"])
            observed = first[identity], identity
            papers[identity] = paper
            first_paper[paper] = min(first_paper.get(paper, observed), observed)
    for identity, (rev, row, signature) in latest.items():
        if identity in conflicts or not signature[2]:
            continue
        raw = (row.metadata_json or {}).get("occurred_at")
        occurred = normalize_utc(datetime.fromisoformat(raw)) if raw else first[identity]
        repeat = identity in papers and first_paper[papers[identity]][1] != identity
        yield identity[0], rev, row, occurred, signature[3] or repeat


def reduce_performance(rows: list[Evidence], now: datetime, params=DEFAULT, *, previous=None) -> dict:
    groups = defaultdict(list)
    assisted = 0
    for key, rev, row, occurred, was_assisted in current_grades(rows):
        meta = row.metadata_json or {}
        if was_assisted:
            assisted += int(row.result in ("correct", "passed"))
            continue
        y = row.score if row.score is not None else float(row.result in ("correct", "passed"))
        if not isfinite(y) or not 0 <= y <= 1:
            continue
        group = (str(meta.get("course_rev", "-")), str(meta.get("rubric_rev", "-")), str(meta.get("difficulty_band", row.difficulty)))
        groups[group].append((occurred, key, rev, row.id, y, meta))
    result = {"participation": sum(r.validity_status == "active" for r in rows), "assisted_successes": assisted,
              "opportunities": 0, "recent": None, "n_eff": 0., "failure_pressure": 0., "level": "insufficient",
              "diagnostics": {}, "roots": [], "transfer": 0, "retention": "unknown", "direction": "unknown",
              "strata": len(groups), "grade_version": 0, "last": None}
    if previous and (len(groups) != 1 or assisted):
        raise ValueError("Increment is not an independent run")
    if not groups:
        return result
    # Incomparable rubrics or difficulty bands must not create artificial growth.
    group = max(groups, key=lambda g: max(x[:2] for x in groups[g]))
    observations = sorted(groups[group])
    a = b = q = f = 0.
    recent = []
    families, days, transfers = set(), set(), set()
    diagnostics = {}
    independent = False
    prefix = correct = prior_count = 0
    old_roots = []
    if previous:
        checkpoint = previous["_checkpoint"]
        if (previous["group"] != list(group) or previous["strata"] != 1 or len(observations) != len(rows)
                or observations[0][0] <= datetime.fromisoformat(previous["last"])
                or any(row[-1].get("transfer_tag") for row in observations)):
            raise ValueError("Increment requires a replay")
        a, b, q, f = previous["statistics"]
        recent = checkpoint["window"][:]
        families, days = set(checkpoint["families"]), set(checkpoint["days"])
        independent = previous["level"] == "independent"
        diagnostics = deepcopy(previous["diagnostics"])
        result["assisted_successes"] = previous["assisted_successes"]
        result["participation"] += previous["participation"]
        result["retention"] = previous["retention"]
        prefix, correct = previous["opportunities"], previous["independent_correct"]
        prior_count = previous["transfer"]
        if previous.get("last_transfer"):
            result["last_transfer"] = previous["last_transfer"]
        old_roots = previous["roots"]
    for occurred, key, rev, row_id, y, meta in observations:
        a, b = params.decay*a+y, params.decay*b+1
        q, f = params.decay**2*q+1, params.failure_decay*f+1-y
        recent = [*recent[-5:], y]
        day = occurred.date().isoformat()
        days.add(day)
        if family := meta.get("item_family"):
            families.add(family)
        if y == 1 and meta.get("transfer_tag") and meta.get("variant_id") and meta["variant_id"] not in transfers:
            transfers.add(meta["variant_id"])
            result["last_transfer"] = occurred.isoformat()
        if meta.get("clean_recall_interval_hours", 0) >= 24:
            result["retention"] = "retained" if y == 1 else "struggling"
        code = meta.get("error_code") if y < 1 else meta.get("tests_error")
        if code and (y < 1 or code in diagnostics):
            state = diagnostics.setdefault(code, {"status": "unseen", "errors": 0, "recoveries": {}})
            state["last"] = occurred.isoformat()
            if y < 1:
                state["recoveries"] = {}
                state["errors"] += 1
                state["status"] = "active" if state["errors"] >= 2 else "suspected"
            elif state["status"] != "resolved" and meta.get("variant_id"):
                state["recoveries"].setdefault(str(meta["variant_id"]), day)
                state["status"] = "recovering"
                if len(set(state["recoveries"].values())) >= 2:
                    state.update(status="resolved", errors=0, recoveries={})
        if independent:
            independent = not (a/b < .6 and recent[-3:].count(0) >= 2)
        elif (a/b >= .8 and b*b/q >= 4 and len(families) >= 2 and len(days) >= 2
              and recent[-3:].count(1) >= 2 and not any(x["status"] == "active" for x in diagnostics.values())):
            independent = True
    for value in diagnostics.values():
        if value["status"] != "resolved" and now - datetime.fromisoformat(value["last"]) >= timedelta(days=params.stale_days):
            value["status"] = "stale"
    if len(recent) == 6:
        delta = (sum(recent[3:]) - sum(recent[:3])) / 3
        result["direction"] = "improving" if delta >= .3 else "declining" if delta <= -.3 else "stable"
    if result["retention"] != "unknown" and now - occurred >= timedelta(days=params.stale_days):
        result["retention"] = "stale"
    result["_checkpoint"] = {"window": recent, "families": sorted(families)[:2], "days": sorted(days)[:2]}
    result["_checkpoint"]["last_variant"] = observations[-1][-1].get("variant_id")
    result["_checkpoint"]["last_family"] = observations[-1][-1].get("item_family")
    result.update(recent=a/b, n_eff=b*b/q, failure_pressure=f, opportunities=prefix+len(observations),
                  diagnostics=diagnostics, roots=(old_roots+[r[3] for r in observations[-20:]])[-20:], transfer=prior_count+len(transfers),
                  last=occurred.isoformat(), grade_version=rev, statistics=[a, b, q, f], group=list(group),
                  independent_correct=correct+sum(x[4] == 1 for x in observations),
                  level="independent" if independent else "developing" if prefix+len(observations) >= 3 and families else "insufficient")
    return result
