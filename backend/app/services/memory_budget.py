"""Durable resource escrow. A receipt survives worker and accounting window changes."""
from __future__ import annotations

from math import isfinite
from sqlalchemy import select, update
from app.domain.memory_event_models import MemoryBudget, MemoryReceipt
from app.domain.models import utc_now


LOCAL = {"operator_slots": 1, "root_reads": 16, "write_slots": 1}
LOCAL_BOUNDS = {"cpu_us", "reads", "writes", "wal_bytes", "disk_bytes", "peak_bytes"}


def budget_day():
    return utc_now().date().toordinal()


def _locked(db, model, key):
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(model).where(model.id == key).values(id=model.id))
    return db.scalar(select(model).where(model.id == key).with_for_update().execution_options(populate_existing=True))


def remaining(bucket, name):
    if name in LOCAL and "_day" in bucket.limits and bucket.limits["_day"] != budget_day():
        return 0
    return (bucket.limits.get(name, 0) - bucket.held.get(name, 0) - bucket.spent.get(name, 0)
            - bucket.floor.get(name, 0))


def _valid(vector):
    return all(type(v) in (int, float) and isfinite(v) and v >= 0 for v in vector.values())


def reserve(db, job, buckets, upper):
    if not upper or not _valid(upper) or len(set(buckets)) < 2 or "instance" not in buckets:
        raise ValueError("Missing global/user bounds")
    rows = [_locked(db, MemoryBudget, key) for key in sorted(set(buckets))]
    receipt = db.get(MemoryReceipt, job, populate_existing=True)
    if receipt:
        if receipt.buckets != sorted(set(buckets)) or receipt.upper != upper:
            raise ValueError("Conflicting reservation")
        return receipt
    if any(b is None or any(remaining(b, k) < v for k, v in upper.items()) for b in rows):
        return None
    for b in rows:
        b.held = {**b.held, **{k: b.held.get(k, 0)+v for k, v in upper.items()}}
    receipt = MemoryReceipt(id=job, buckets=sorted(set(buckets)), upper=upper, status="HELD")
    db.add(receipt)
    db.flush()
    return receipt


def _capacity(before, after, bound):
    if any(not isinstance(v, dict) or set(v) != LOCAL_BOUNDS or not _valid(v)
           for v in (before, after, bound)) or not all(bound.values()):
        raise ValueError("Replacement capacity requires complete observed bounds")
    return max(0, min(int((before[k] - after[k]) // bound[k]) for k in LOCAL_BOUNDS))


def credit_replacement(db, owner, source_id, *, before, after, bound, evidence_hash, day, workload):
    """Convert *measured* savings into local work tickets. No fee or model capacity is minted."""
    from app.services.memory_governance import digest, lock_guard
    from sqlalchemy.dialects.postgresql import insert as pg_insert
    from sqlalchemy.dialects.sqlite import insert as sqlite_insert
    if not source_id or not workload or len(evidence_hash) != 64 or day != budget_day():
        raise ValueError("Missing or expired measured replacement receipt")
    count = _capacity(before, after, bound)
    if count <= 0:
        return 0
    lock_guard(db, owner)
    keys = sorted(["instance", owner.key])
    insert = pg_insert if db.get_bind().dialect.name == "postgresql" else sqlite_insert
    rows = []
    for key in keys:
        db.execute(insert(MemoryBudget).values(id=key).on_conflict_do_nothing())
        rows.append(_locked(db, MemoryBudget, key))
    ticket = digest("replacement-v1", source_id)
    if db.get(MemoryReceipt, ticket) or day != budget_day():
        return 0
    additions = {k: count * v for k, v in LOCAL.items()}
    for row in rows:
        # Drop unused allowances. Outstanding holds, including UNKNOWN, still
        # reduce today's headroom. Never reset spent, floor or another resource.
        base = row.limits if row.limits.get("_day") == day else row.spent
        row.limits = {**row.limits, "_day": day, **{k: base.get(k, 0) + v for k, v in additions.items()}}
    db.add(MemoryReceipt(id=ticket, buckets=keys, upper=bound, actual={"before": before, "after": after,
        "evidence": evidence_hash, "day": day, "workload": workload, "credited": additions}, status="CREDITED"))
    db.flush()
    return count


def install_profile_calibration(db, owner, payload, trusted_digest):
    """A scoped offline calibration allows earning, but does not allocate any work."""
    from app.services.memory_governance import digest, lock_guard
    from app.services.memory_profile import PROFILE_PROMPT_VERSION
    if (digest(payload) != trusted_digest or payload.get("scope") != owner.key
            or payload.get("format") != "lg-profile-delta/v1" or not payload.get("workload")
            or payload.get("database") != db.get_bind().dialect.name
            or payload.get("prompt") != PROFILE_PROMPT_VERSION
            or not payload.get("provider") or not payload.get("model")
            or type(payload.get("expires")) is not int or payload["expires"] < budget_day()
            or type(payload.get("atoms")) is not int or type(payload.get("dirty")) is not int
            or not 0 <= payload["dirty"] < payload["atoms"]
            or not _capacity(payload["before"], payload["after"], payload["bound"])):
        raise ValueError("Invalid profile delta calibration")
    guard = lock_guard(db, owner)
    guard.checkpoint = {**guard.checkpoint, "profile_delta": {"data": payload, "digest": trusted_digest}}


def credit_profile_delta(db, owner, guard, *, provider, model, prompt, atoms, dirty, fingerprint):
    from app.services.memory_governance import digest, policy_for
    saved = guard.checkpoint.get("profile_delta")
    if not saved or guard.phase == "restricted":
        return 0
    data = saved["data"]
    day = budget_day()
    match = dict(scope=owner.key, provider=provider, model=model, prompt=prompt, atoms=atoms,
                 dirty=dirty, database=db.get_bind().dialect.name)
    if (digest(data) != saved["digest"] or day > data["expires"]
            or any(data.get(k) != v for k, v in match.items())):
        return 0
    policy = policy_for(db, owner.workspace_id)
    if not all(policy[k] for k in ("workspace_enabled", "workspace_learning_enabled", "dream_enabled")):
        return 0
    return credit_replacement(db, owner, digest("profile-delta", owner.key, fingerprint),
        before=data["before"], after=data["after"], bound=data["bound"], evidence_hash=saved["digest"],
        day=day, workload=data["workload"])


def mark_sent(db, job):
    changed = db.execute(update(MemoryReceipt).where(MemoryReceipt.id == job, MemoryReceipt.status == "HELD").values(status="SENT"))
    db.commit()
    return changed.rowcount == 1


def settle(db, job, actual=None, *, release=False, verified=False):
    row = db.get(MemoryReceipt, job)
    if row is None:
        return False
    buckets = [_locked(db, MemoryBudget, name) for name in row.buckets]
    row = _locked(db, MemoryReceipt, job)
    if row.status not in {"HELD", "SENT"} and not (verified and row.status == "UNKNOWN"):
        return False
    if release and row.status != "HELD":
        return False
    if actual is None and not release:
        if row.status == "SENT":
            row.status = "UNKNOWN"
            db.flush()
        return False
    if not release and (set(actual) != set(row.upper) or not _valid(actual)):
        raise ValueError("Incomplete settlement")
    for bucket in buckets:
        bucket.held = {**bucket.held, **{k: bucket.held[k] - v for k, v in row.upper.items()}}
        if not release:
            bucket.spent = {**bucket.spent, **{k: bucket.spent.get(k, 0) + v for k, v in actual.items()}}
    row.status = "RELEASED" if release else "SETTLED"
    row.actual = actual or {}
    db.flush()
    return True
