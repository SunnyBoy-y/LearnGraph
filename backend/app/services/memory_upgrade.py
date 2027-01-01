"""Scoped online upgrade. Schema DDL, content classification and restore are separate operations."""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import func, select, tuple_

from app.core.errors import AppError
from app.domain.memory_event_models import MemoryDecision, MemoryGuard, MemorySlot
from app.domain.models import MemoryEvidence, MemoryRecord, MemoryRevision
from app.services.memory_governance import Owner, digest, invalidate, lock_guard, publish, stamp
from app.services.memory_safety import MemorySourceBatch, source_support_reason, unsafe_memory_reason


@dataclass(frozen=True)
class Classification:
    record_id: str
    revision: int
    version: str
    result: str
    reason: str
    decision_by: str = "policy"


def _scope(table, owner):
    return (table.workspace_id == owner.workspace_id, table.tenant_id == owner.tenant_id,
            table.subject_user_id == (None if owner.subject_user_id == "@workspace" and table is MemoryRecord
                                       else owner.subject_user_id))


def _revision(db, record):
    return db.scalar(select(MemoryRevision).where(MemoryRevision.memory_id == record.id,
        MemoryRevision.workspace_id == record.workspace_id, MemoryRevision.revision == record.revision,
        MemoryRevision.is_active.is_(True)).execution_options(populate_existing=True))


def _inactive(record):
    return (record.state != "active" or record.deleted_at or record.content_destroyed_at or record.auto_recall_suppressed
            or record.ledger_status != "active" or record.lifecycle_status != "active")


def classify(db, record, *, governed=None, batch=None):
    version = digest(record.content_hash, record.revision, record.state, record.updated_at, record.evidence_ids)

    def result(status, reason, by="policy"):
        return Classification(record.id, record.revision, version, status, reason, by)

    if governed is None:
        governed = db.scalar(select(MemoryDecision.id).where(*_scope(MemoryDecision, Owner.of(record)),
            MemoryDecision.record_id == record.id, MemoryDecision.revision == record.revision).limit(1))
    if governed:
        return result("unchanged", "ALREADY_GOVERNED")
    if _inactive(record):
        return result("revoked", "NOT_ACTIVE")
    rev = batch.revisions.get(record.id) if batch else _revision(db, record)
    if not rev or not rev.is_active or not rev.content or rev.content_hash != record.content_hash or unsafe_memory_reason(rev.content):
        return result("blocked", "UNAVAILABLE_REVISION")
    if record.source in {"draft:learning_agent", "reflection", "profile_summary", "session_summary"}:
        return result("deactivated", "DERIVED_ONLY")
    if batch:
        evidence = [ev for key in record.evidence_ids or [] if (ev := batch.evidence.get((record.workspace_id, key)))
                    and not ev.deleted_at and ev.authorship == "user" and ev.profile_eligible]
    else:
        evidence = list(db.scalars(select(MemoryEvidence).where(MemoryEvidence.workspace_id == record.workspace_id,
            MemoryEvidence.id.in_(record.evidence_ids or []), MemoryEvidence.deleted_at.is_(None),
            MemoryEvidence.authorship == "user", MemoryEvidence.profile_eligible.is_(True)).execution_options(populate_existing=True)))
    for root in evidence:
        if root.content_hash != record.content_hash or not rev.actor_id or rev.actor_id.startswith("system:"):
            continue
        if record.subject_user_id and record.subject_user_id != rev.actor_id:
            continue
        if ((root.source_kind == "user_memory_edit" and root.source_id == f"{record.id}:revision:{rev.revision}"
             and rev.operation == "UPDATE") or (root.source_kind == "user_input" and root.source_id == record.id
             and rev.operation == "ADD" and record.source in {"user", "user_input", "user_manual"})):
            return result("reclassified", "VERIFIED_EDIT", "human")
    if evidence and record.source in {"draft:memory_extraction", "draft:user_profile_intent"}:
        if not source_support_reason(db, record, rev.content, batch=batch):
            return result("reclassified", "VERIFIED_SOURCE")
    return result("blocked", "NO_PRIMARY_EVIDENCE")


def preview(db, owner: Owner, *, after="", limit=64):
    if not 1 <= limit <= 256:
        raise ValueError("Invalid page size")
    with db.no_autoflush:
        rows = db.scalars(select(MemoryRecord).where(*_scope(MemoryRecord, owner), MemoryRecord.id > after)
                          .order_by(MemoryRecord.id).limit(limit)).all()
        if not rows:
            return []
        governed = set(db.scalars(select(MemoryDecision.record_id).where(*_scope(MemoryDecision, owner),
            tuple_(MemoryDecision.record_id, MemoryDecision.revision).in_([(r.id, r.revision) for r in rows]))))
        # A preview shares a read snapshot. apply_page deliberately does a fresh
        # authoritative check under the write guard, never trusting this cache.
        active = [r for r in rows if r.id not in governed and not _inactive(r)]
        batch = MemorySourceBatch(db, active) if active else None
        return [classify(db, record, governed=record.id in governed, batch=batch) for record in rows]


def counts(page):
    results = Counter(row.result for row in page)
    return {"scanned": len(page), **{key: results[key] for key in (
        "unchanged", "reclassified", "deactivated", "blocked", "revoked", "stale_skipped", "error")}}


def apply_page(db, owner, page, *, after=""):
    """Caller commits each page. Never cross a stale row, even after interruption."""
    from app.services.memory_projector import MemoryProjector
    projector = MemoryProjector(db)
    guard = lock_guard(db, owner)
    if guard.phase == "restricted" or guard.checkpoint.get("cursor", "") != after:
        raise AppError(409, "memory_upgrade_stale", "迁移水位已变化")
    if not after and not guard.checkpoint.get("complete"):
        high = db.scalar(select(func.max(MemoryRecord.id)).where(*_scope(MemoryRecord, owner)))
        guard.checkpoint = {**guard.checkpoint, "high": high or "", "start_epoch": guard.epoch}
    guard.phase = "backfill"
    results = []
    for item in page:
        record = db.scalar(select(MemoryRecord).where(*_scope(MemoryRecord, owner), MemoryRecord.id == item.record_id)
                           .with_for_update().execution_options(populate_existing=True))
        if not record or item.record_id <= after or classify(db, record) != item:
            results.append(Classification(item.record_id, item.revision, item.version, "stale_skipped", "SOURCE_CHANGED"))
            break
        if item.result != "unchanged":
            if item.result == "revoked":
                # A tombstone has no payload. Do not rewrite archived data or
                # convert recoverable deletion into irreversible revocation.
                archived = record.zone == "archive" or (record.state == "deleted" and record.recoverable_until)
                invalidate(db, record, "archive" if archived else "retract", guard=guard)
                projector.snapshot_record(record, "")
                slot_id = digest(owner.key, "legacy-inactive", record.id)
                if db.get(MemorySlot, slot_id) is None:
                    db.add(MemorySlot(id=slot_id, slot_key=slot_id, **owner.fields()))
                db.add(MemoryDecision(id=digest(owner.key, record.id, record.revision, "inactive"),
                    slot_id=slot_id, record_id=record.id, revision=record.revision, known_seq=guard.epoch,
                    digest=item.version, decision_by="policy", decision="DROP",
                    lifecycle="archived" if archived else "revoked",
                    attributes={"uses": [], "reason": item.reason}, **owner.fields()))
                after = item.record_id
                guard.checkpoint = {**guard.checkpoint, "cursor": after}
                db.flush()
                results.append(item)
                continue
            data = dict(record.structured_payload or {})
            allowed = item.result == "reclassified"
            data["governance"] = {"decision": "ACCEPT" if allowed else "DROP", "decision_by": item.decision_by,
                                  "reason": item.reason, "migration": 1}
            record.structured_payload = data
            if item.decision_by != "human":
                record.confirmation_count = 0
                record.assertion_type = "inferred"
            if not allowed:
                record.auto_recall_suppressed = True
                record.summary_eligibility = "excluded"
            db.flush()
            rev = _revision(db, record)
            publish(db, record, (rev.content if rev else None) or "", "MIGRATE")
            projector.snapshot_record(record, rev.content if allowed else "")
        after = item.record_id
        guard.checkpoint = {**guard.checkpoint, "cursor": after}
        db.flush()
        results.append(item)
    if not page:
        guard.phase = "reconciling"
        db.flush()
        missing = db.scalar(select(MemoryRecord.id).where(*_scope(MemoryRecord, owner),
            ~select(MemoryDecision.id).where(*_scope(MemoryDecision, owner), MemoryDecision.record_id == MemoryRecord.id,
                MemoryDecision.revision == MemoryRecord.revision).exists()).limit(1))
        orphan = db.scalar(select(MemoryDecision.id).where(*_scope(MemoryDecision, owner),
            MemoryDecision.lifecycle == "active", ~select(MemorySlot.id).where(*_scope(MemorySlot, owner),
            MemorySlot.id == MemoryDecision.slot_id, MemorySlot.scope_key == MemoryDecision.scope_key).exists()).limit(1))
        if missing or orphan:
            guard.phase = "restricted" if orphan else "backfill"
            guard.checkpoint = {**guard.checkpoint, "cursor": "", "complete": False,
                                "fault": "orphan" if orphan else "catch_up"}
        else:
            guard.phase = "compared"
            guard.checkpoint = {**guard.checkpoint, "cursor": "", "complete": True, "fault": None,
                                "compared_epoch": guard.epoch}
            db.flush()
            guard.phase = "serving"
    db.flush()
    return counts(results)


def withdrawal_ledger(db, owner):
    guard = lock_guard(db, owner)
    records = list(db.execute(select(MemoryDecision.record_id, MemoryDecision.revision).where(
        *_scope(MemoryDecision, owner), MemoryDecision.lifecycle.in_(("revoked", "archived")))
        .order_by(MemoryDecision.record_id, MemoryDecision.revision)))
    slots = db.scalars(select(MemorySlot).where(*_scope(MemorySlot, owner), MemorySlot.suppressed_at.is_not(None))
                       .order_by(MemorySlot.id))
    return {"owner": owner.key, "epoch": guard.privacy_epoch, "seq": guard.epoch,
            "revoked": [list(r) for r in records], "slots": [{"id": s.id, "scope": s.scope_key, "slot": s.slot_key,
                "suppression": s.suppression, "at": stamp(s.suppressed_at)} for s in slots]}


def restrict(db, owner):
    guard = lock_guard(db, owner)
    guard.phase = "restricted"
    guard.epoch += 1
    db.flush()


def resume(db, owner, *, page_size=64, max_pages=1):
    """Persist one contiguous page per transaction. A crash leaves the previous cursor usable."""
    if not 1 <= max_pages <= 10000:
        raise ValueError("Invalid batch count")
    totals = Counter()
    for _ in range(max_pages):
        try:
            guard = db.get(MemoryGuard, owner.key, populate_existing=True)
            after = guard.checkpoint.get("cursor", "") if guard else ""
            page = preview(db, owner, after=after, limit=page_size)
            result = apply_page(db, owner, page, after=after)
            current = db.get(MemoryGuard, owner.key)
            state = {"phase": current.phase, "complete": bool(current.checkpoint.get("complete")),
                     "cursor_hash": digest(current.checkpoint.get("cursor", "")), "seq": current.epoch}
            db.commit()
        except Exception:
            db.rollback()
            raise
        totals.update(result)
        if result["stale_skipped"] or not page:
            break
    return {**state, "counts": dict(totals)}


def restore(db, owner, ledger, *, trusted_digest):
    """The current digest must come from outside the restored snapshot, not the supplied ledger."""
    guard = lock_guard(db, owner)
    if guard.phase != "restricted" or not ledger or ledger["owner"] != owner.key or digest(ledger) != trusted_digest:
        return False
    if ledger["epoch"] < guard.privacy_epoch:
        return False
    for record_id, revision in ledger["revoked"]:
        record = db.scalar(select(MemoryRecord).where(*_scope(MemoryRecord, owner), MemoryRecord.id == record_id))
        if record and record.revision <= revision:
            invalidate(db, record, "retract", guard=guard)
            record.auto_recall_suppressed = True
            record.summary_eligibility = "excluded"
    for spec in ledger["slots"]:
        slot = db.get(MemorySlot, spec["id"])
        if slot is None:
            slot = MemorySlot(id=spec["id"], slot_key=spec["slot"], **owner.fields(spec["scope"]))
            db.add(slot)
        elif slot.workspace_id != owner.workspace_id or slot.subject_user_id != owner.subject_user_id:
            raise ValueError("Scope mismatch")
        slot.suppressed_at = datetime.fromisoformat(spec["at"])
        slot.suppression = spec["suppression"]
    guard.privacy_epoch = max(guard.privacy_epoch, ledger["epoch"])
    guard.epoch = max(guard.epoch, ledger["seq"]) + 1
    guard.phase = "serving"
    db.flush()
    return True
