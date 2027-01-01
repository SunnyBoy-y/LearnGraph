"""Transactional publication index over the canonical MemoryRecord/Revision ledger."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from functools import cached_property
from hashlib import sha256
import json
import re
import unicodedata

from sqlalchemy import bindparam, select, update
from sqlalchemy.orm import Session

from app.core.datetime_utils import normalize_utc
from app.core.errors import AppError
from app.domain.memory_event_models import MemoryDecision, MemoryDependency, MemoryGuard, MemoryIssue, MemorySlot
from app.domain.models import ChatSession, MemoryEvidence, MemoryProfileSnapshot, MemoryRecord, MemoryRevision, Message, WorkspaceSetting, utc_now
from app.services.memory_decisions import Claim, DIMENSIONS, ORDER, ORDER_VALUES, PERSONAL_FIELD, compile_cells, preference_atoms, select_cell


def digest(*items) -> str:
    return sha256(json.dumps(items, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()


def stamp(value: datetime) -> str:
    return normalize_utc(value).isoformat(timespec="microseconds")


@dataclass(frozen=True)
class Owner:
    tenant_id: str
    workspace_id: str
    subject_user_id: str

    @cached_property
    def key(self):
        return digest(self._identity())

    def _identity(self):
        return dict(tenant_id=self.tenant_id, workspace_id=self.workspace_id, subject_user_id=self.subject_user_id)

    def fields(self, key=None):
        return {**self._identity(), "scope_key": key or self.key}

    @classmethod
    def of(cls, record):
        return cls(record.tenant_id, record.workspace_id, record.subject_user_id or "@workspace")


# Reuse only compiled statement shapes. Permission values and cell choices are never cached.
_POLICY = select(WorkspaceSetting.value).where(WorkspaceSetting.workspace_id == bindparam("workspace"),
    WorkspaceSetting.key == bindparam("policy_key"))
_LOCK = select(MemoryGuard).where(MemoryGuard.id == bindparam("owner_id")).with_for_update().execution_options(populate_existing=True)
_PHASES = select(MemoryGuard.id, MemoryGuard.phase).where(MemoryGuard.id.in_(bindparam("owners", expanding=True)))
_DECISIONS = (select(MemoryDecision.record_id, MemoryDecision.revision, MemoryDecision.id, MemoryDecision.lifecycle,
    MemoryDecision.tenant_id, MemoryDecision.subject_user_id, MemoryDecision.workspace_id,
    MemoryDecision.decision, MemoryDecision.attributes["reason"].as_string().label("reason"), MemorySlot.cells)
    .outerjoin(MemorySlot, (MemorySlot.id == MemoryDecision.slot_id)
        & (MemorySlot.scope_key == MemoryDecision.scope_key)
        & (MemorySlot.workspace_id == MemoryDecision.workspace_id)
        & (MemorySlot.tenant_id == MemoryDecision.tenant_id)
        & (MemorySlot.subject_user_id == MemoryDecision.subject_user_id)
        & (MemorySlot.suppression != 'permanent'))
    .where(MemoryDecision.workspace_id.in_(bindparam("workspaces", expanding=True)),
           MemoryDecision.record_id.in_(bindparam("records", expanding=True))))
_PRIOR = select(MemoryDecision).where(MemoryDecision.workspace_id == bindparam("workspace"),
    MemoryDecision.record_id == bindparam("record"), (MemoryDecision.lifecycle == "active") |
    (MemoryDecision.id == bindparam("decision_key"))).execution_options(populate_existing=True)


def policy_for(db, workspace):
    from app.services.memory import MEMORY_POLICY_KEY, policy_values
    row = db.execute(_POLICY, {"workspace": workspace, "policy_key": MEMORY_POLICY_KEY}).first()
    return policy_values(row[0] if row else {})


def _channel_binding(db, session, subject):
    capsule = session.context_capsule or {}
    from app.domain.im_models import IMBinding
    return db.scalar(select(IMBinding).where(IMBinding.id == capsule.get("im_binding_id"),
        IMBinding.workspace_id == session.workspace_id, IMBinding.session_id == session.id,
        IMBinding.user_id == subject).execution_options(populate_existing=True))


def _authored_in_channel(binding, message):
    origin = (message.provider_trace or {}).get("channel_source") or {}
    return bool(origin.get("binding") == binding.id and origin.get("sender") == digest(binding.sender)
                and origin.get("authored") == digest(message.content.strip()) and message.session_id == binding.session_id
                and message.workspace_id == binding.workspace_id and message.role == "user" and message.status == "completed")


def channel_permitted(db, session, subject, message=None):
    if not (session.context_capsule or {}).get("im_channel"):
        return not (message is not None and (message.provider_trace or {}).get("channel_source"))
    binding = _channel_binding(db, session, subject)
    if not binding:
        return False
    return message is None or _authored_in_channel(binding, message)


def channel_witness(db, session, subject, evidence_ids):
    """A valid binding today does not authorize content from a previous sender or room."""
    from app.domain.models import MemoryEvidence, Message
    channel = (session.context_capsule or {}).get("im_channel")
    if not channel or not evidence_ids or not session.memory_enabled or not session.memory_learning_enabled:
        return None
    binding = _channel_binding(db, session, subject)
    if not binding:
        return None
    keys = sorted(set(evidence_ids))
    anchors = db.execute(select(MemoryEvidence.id, Message).join(Message, Message.id == MemoryEvidence.message_id)
        .where(MemoryEvidence.workspace_id == session.workspace_id, Message.workspace_id == session.workspace_id,
               MemoryEvidence.deleted_at.is_(None), MemoryEvidence.authorship == "user", MemoryEvidence.id.in_(keys))
        .order_by(MemoryEvidence.id).execution_options(populate_existing=True)).all()
    if len(anchors) != len(keys) or not all(_authored_in_channel(binding, m) for _, m in anchors):
        return None
    return {"binding": binding.id, "channel": channel, "sender": digest(binding.sender),
            "connection": digest(binding.connection), "evidence": keys,
            "inputs": digest([(m.id, m.version, m.content) for _, m in anchors])}


def lock_guard(db: Session, owner: Owner) -> MemoryGuard:
    # The upsert acquires SQLite's writer reservation even inside an outer atomic_write.
    from sqlalchemy.dialects.postgresql import insert as pg_insert
    from sqlalchemy.dialects.sqlite import insert as sqlite_insert
    dialect = db.get_bind().dialect.name
    if dialect in {"sqlite", "postgresql"}:
        insert = pg_insert if dialect == "postgresql" else sqlite_insert
        db.execute(insert(MemoryGuard).values(id=owner.key, **owner.fields()).on_conflict_do_nothing())
    guard = db.scalar(_LOCK, {"owner_id": owner.key})
    if guard is None:
        if dialect in {"sqlite", "postgresql"}:
            raise AppError(409, "memory_scope_unavailable", "记忆范围不可用")
        guard = MemoryGuard(id=owner.key, **owner.fields())
        db.add(guard)
        db.flush()
    return guard


def _self_report(text):
    """Same explicit skill + same learning context, not a best-match topic or a grade."""
    report = re.fullmatch(
        r'我(?:现在|最近|之前|以前)?(?:在)?(?:学习|复习|学)?(?P<context>[^，,。；;？?]{0,35}?)(?:时)?'
        r'(?P<state>(?:还|仍然|仍)?(?:分不清|弄不清|不理解|不懂|不会|不能|没法|没学会)|'
        r'(?:已经|已|终于)?(?:能独立|可以独立|学会了|弄懂了|理解了|能|会|分得清))'
        r'(?P<object>[^，,。；;？?]{2,90}?)(?:了)?[。.]?',text.strip())
    if not report or re.search(r'并不|不是|如果|据说|可能|假设|听说|是否|有时|不一定|也许|并非|没有|从未',text):
        return None
    context = report['context'].strip()
    if any(x in context for x in ('不','没','只','但','暂时')):
        return None
    state, subject = report['state'], report['object']
    if state.endswith(('分不清','分得清')):
        subject = '区分'+subject
    if (not subject or re.search(r'但是|可能|的话|并且|之后|觉得',subject)
            or state in {'会','能'} and not context):
        return None
    return 'self_report.skill:' + digest(context,subject), not re.search(r'不|没',state)


def identify(record, text):
    if field := PERSONAL_FIELD.fullmatch(text.strip()):
        return "personal." + field[1], field[2].strip()
    if report := _self_report(text):
        return report
    match = ORDER.search(text)
    if match and not re.search(r"不要先|别先|不先|不用先", text):
        return "teaching.order", ORDER_VALUES[match[1]]
    atoms = preference_atoms(text)
    if len(atoms) == 1:
        return "preference.topic:" + atoms[0][0], str(atoms[0][1])
    if (style := re.search(r"简洁|简短|精简|详细|详尽", text)) and re.search(r"讲|解答|回答|解释|备考|课|希望", text):
        return "teaching.depth", "detailed" if style[0] in {"详细", "详尽"} else "brief"
    if record.atom_kind == "plan" and record.canonical_key:
        if record.temporal_status in {"cancelled", "completed"}:
            return f"plan.{record.canonical_key}.status", record.temporal_status
        return f"plan.{record.canonical_key}.scheduled_for", stamp(record.event_at) if record.event_at else text
    if record.node_id and re.search(r"我(?:已|还|没|不|懂|会)", text):
        return f"self_report.{record.node_id}", text
    # An import or a late extraction gets a fresh record ID. Match the same
    # unregistered statement, not arbitrary similar topics or distinct numbers.
    normalized = unicodedata.normalize("NFKC", text).casefold().strip().strip("。.!！")
    normalized = re.sub(r"\s+", " ", re.sub(r"^用户(?=[是有住在每])", "我", normalized))
    return f"episode.{digest(normalized)}", normalized


def infer_intent(text):
    conditions = {}
    if re.search(r"备考时|考试复习时|备考期间", text):
        conditions["stage"] = "exam"
    if match := re.search(r"(?:在|对于|讲|^)([\w]{1,20}?)课(?:上|时|程|要|讲|请|中|[，,])", text):
        # A possessive or relative clause before 'course' is not the name of a course.
        if not match[1].endswith(("的", "这个", "该", "本", "那门", "这门")):
            conditions["course"] = match[1]
    result = {"condition": conditions}
    if re.search(r"说错了|之前.{0,6}不对|更正|纠正一下", text):
        result["transition"] = "CORRECTS"
    elif re.search(r"改成|改到|改为|改用|从今天起|从现在起|以后改", text):
        result["transition"] = "SUPERSEDES"
    return result


def sources(db, record):
    ids = list(record.evidence_ids or [])
    if not ids:
        return [], None
    rows = db.execute(select(MemoryEvidence, Message).outerjoin(Message, (Message.id == MemoryEvidence.message_id) &
                      (Message.workspace_id == record.workspace_id)).where(MemoryEvidence.workspace_id == record.workspace_id,
                      MemoryEvidence.id.in_(ids), MemoryEvidence.deleted_at.is_(None))).all()
    roots = {}
    times = []
    for ev, msg in rows:
        if ev.authorship != "user" or not ev.profile_eligible:
            continue
        if ev.message_id and (not msg or msg.role != "user" or msg.status != "completed"):
            continue
        root = (msg.id if msg else ev.source_id) or ev.id
        version = str(msg.version) if msg else ev.content_hash
        quote = (record.structured_payload or {}).get("source_quote") or ev.excerpt or ""
        start = ((msg.content if msg else ev.excerpt) or "").find(quote) if quote else -1
        roots[root] = {"root": root, "version": version, "role": "assertion", "evidence": ev.id,
                       "span": [start, start + len(quote)] if start >= 0 else None}
        times.append(normalize_utc(msg.created_at if msg else ev.observed_at))
    return list(roots.values()), min(times, default=None)


def _applicable_claims(decisions, *, known_at=None, use="answer"):
    for row in decisions:
        attrs = row.attributes
        if use not in attrs["uses"]:
            continue
        claim = attrs["claim"]
        if (row.lifecycle == 'historical' or attrs.get('superseded_at')) and (known_at is None or attrs.get('sys_to', 0) <= known_at):
            # A change ends a true interval. A correction removes the old
            # belief from the revised timeline, not from earlier knowledge.
            end = attrs.get("superseded_at")
            if not end or end <= claim["start"]:
                continue
            claim = {**claim, "end": min(end, claim.get("end") or end)}
        # The decision PK is authoritative, including for legacy full claims.
        yield Claim(**{**claim, "key": row.id})


def _compile(db, slot, *, now=None):
    db.flush()
    decisions = db.scalars(select(MemoryDecision).where(MemoryDecision.scope_key == slot.scope_key, MemoryDecision.slot_id == slot.id,
        MemoryDecision.tenant_id == slot.tenant_id, MemoryDecision.workspace_id == slot.workspace_id,
        MemoryDecision.subject_user_id == slot.subject_user_id,
        MemoryDecision.lifecycle.in_(("active", "historical"))).order_by(MemoryDecision.known_seq)).all()
    from app.services.memory_graph import sync_conflicts
    pairs = set()
    _set_partition(slot, decisions, conflicts=pairs, now=now)
    sync_conflicts(db, slot, decisions, pairs)
    db.flush()


def _set_partition(slot, decisions, *, conflicts=None, now=None):
    slot.cells = compile_cells(list(_applicable_claims(decisions)), conflicts=conflicts)
    slot.version += 1
    now = stamp(now or utc_now())
    slot.next_boundary = min((datetime.fromisoformat(p) for c in slot.cells for p in (c["start"], c["end"]) if p and p > now), default=None)


def advance_boundaries(db, *, now=None, limit=32):
    """Process elapsed boundaries even when optional research is off."""
    from app.services.memory_graph import revoke_dependents
    now = now or utc_now()
    due = db.scalars(select(MemorySlot).where(MemorySlot.next_boundary <= now)
                     .order_by(MemorySlot.next_boundary, MemorySlot.id).limit(limit)).all()
    changed = 0
    for slot in sorted(due, key=lambda s: (Owner.of(s).key, s.id)):
        owner = Owner.of(slot)
        guard = lock_guard(db, owner)
        db.refresh(slot)
        if not slot.next_boundary or normalize_utc(slot.next_boundary) > normalize_utc(now):
            continue
        guard.epoch += 1
        heads = db.scalars(select(MemoryDecision).where(MemoryDecision.slot_id == slot.id,
            MemoryDecision.scope_key == slot.scope_key, MemoryDecision.lifecycle == 'active')).all()
        starts = [head.id for head in heads if stamp(slot.next_boundary) <= head.attributes['claim']['start'] <= stamp(now)]
        if starts:
            guard.checkpoint = {**guard.checkpoint, 'research_dirty': True,
                'research_due': sorted(set(guard.checkpoint.get('research_due', [])) | set(starts))}
        elapsed = []
        for head in heads:
            claim = head.attributes['claim']
            if head.attributes.get('superseded_at') and head.attributes['superseded_at'] <= stamp(now):
                head.lifecycle = 'historical'
                elapsed.append(head.id)
            elif claim.get('end') and claim['end'] <= stamp(now):
                elapsed.append(head.id)
        if elapsed:
            revoke_dependents(db, owner, elapsed, reason='expired')
        db.execute(update(MemoryProfileSnapshot).where(MemoryProfileSnapshot.workspace_id == owner.workspace_id,
            MemoryProfileSnapshot.owner_subject_id == owner.subject_user_id,
            MemoryProfileSnapshot.status == 'ready').values(status='stale', stale_reason='time_boundary'))
        _compile(db, slot, now=now)
        changed += 1
    return changed


def _record_scope(owner, record):
    return digest(owner.key, record.scope_type, record.scope_id or record.session_id or "-", record.project_id or "-", record.audience_type)


def publish(db: Session, record: MemoryRecord, text: str, operation: str, *, intent=None,
            expected_epoch=None, expected_policy=None, groups=None) -> MemoryDecision | None:
    """Called before event mirroring. Caller owns commit, audit and projection delivery."""
    owner = Owner.of(record)
    guard = lock_guard(db, owner)
    if expected_epoch is not None and guard.epoch != expected_epoch:
        raise AppError(409, "memory_stale_revision", "记忆已更新")
    if expected_policy is not None and policy_for(db, owner.workspace_id)["policy_version"] != expected_policy:
        raise AppError(409, "memory_policy_changed", "记忆设置已更新")
    if operation == "DELETE" or record.ledger_status not in ("active", None):
        invalidate(db, record, "archive", guard=guard)
        return None
    intent = infer_intent(text) if intent is None else intent
    scope = _record_scope(owner, record)
    attribute, value = identify(record, text)
    slot_key = digest(intent.get("attribute", attribute))
    slot_id = digest(scope, slot_key)
    key = digest(scope, record.id, record.revision, operation)
    fingerprint = digest(slot_id, text, record.evidence_ids, intent)
    previous = db.scalars(_PRIOR, {"workspace": owner.workspace_id, "record": record.id, "decision_key": key}).all()
    existing = next((item for item in previous if item.id == key), None)
    if existing:
        if existing.digest != fingerprint:
            raise AppError(409, "memory_idempotency_conflict", "同一版本的内容不同")
        return existing
    attrs = record.structured_payload or {}
    provenance = attrs.get("governance") or {}
    roots, observed = sources(db, record)
    native_observed = observed
    observed = observed or normalize_utc(record.created_at or utc_now())
    slot = db.get(MemorySlot, slot_id, populate_existing=True)
    fresh_slot = slot is None
    if fresh_slot:
        slot = MemorySlot(id=slot_id, slot_key=slot_key, version=0, **owner.fields(scope))
    elif (slot.scope_key != scope or slot.slot_key != slot_key or
          (slot.tenant_id, slot.workspace_id, slot.subject_user_id) != (owner.tenant_id, owner.workspace_id, owner.subject_user_id)):
        raise AppError(409, "memory_partition_invalid", "记忆分区不匹配")
    elif slot.suppression == "permanent" or (slot.suppressed_at and
            (observed <= normalize_utc(slot.suppressed_at) or operation == "RESTORE_DELETE" or
             (native_observed is None and not provenance.get("action")))):
        raise AppError(409, "memory_source_revoked", "该来源已失效")
    if guard.phase == "restricted":
        raise AppError(409, "memory_restricted", "记忆正在恢复")
    prior = previous
    if owner.subject_user_id != '@workspace':
        guard.checkpoint = {**guard.checkpoint, 'research_dirty': True}
    guard.epoch += 1
    transition = intent.get("transition", "CORRECTS" if prior else "ASSERT")
    if (attribute.startswith('self_report.skill:') and not fresh_slot and native_observed
            and transition == 'ASSERT' and ('现在' in text or '已经' in text)):
        transition = 'SUPERSEDES'
    condition = intent.get("condition", {})
    if not set(condition) <= set(DIMENSIONS) or not all(isinstance(v, str) for v in condition.values()):
        raise ValueError("Unregistered memory condition")
    start = stamp(intent.get("start") or record.valid_from or observed)
    if prior and transition == "SUPERSEDES" and not intent.get("start") and not native_observed and not record.valid_from:
        start = stamp(utc_now())
    end = intent.get("end") or record.valid_until
    if end and stamp(end) <= start:
        raise AppError(422, "memory_interval_invalid", "记忆生效区间无效")
    target = intent.get("target", "")
    if transition in {'CORRECTS','SUPERSEDES'} and not target:
        candidates = [old for old in (prior or db.scalars(select(MemoryDecision).where(
            MemoryDecision.scope_key == scope, MemoryDecision.slot_id == slot_id, MemoryDecision.lifecycle == "active")).all())
            if old.slot_id == slot_id and 'claim' in old.attributes and old.attributes['claim'].get('condition', {}) == condition
            and (transition == 'CORRECTS' or (old.attributes['claim']['start'] < start
                 and not old.attributes['claim'].get('temporary') and not intent.get('temporary')))]
        if len(candidates) == 1:
            target = candidates[0].id
            if transition == 'CORRECTS' and "start" not in intent:
                start = candidates[0].attributes["claim"]["start"]
        elif len(candidates) > 1:
            transition = "ASSERT"
    claim = {"value": digest(intent.get("value", value)), "start": start}
    if end:
        claim["end"] = stamp(end)
    if condition:
        claim["condition"] = condition
    if transition != "ASSERT":
        claim["transition"] = transition
    if target:
        claim["target"] = target
    if intent.get("temporary"):
        claim["temporary"] = True
    by = provenance.get("decision_by", "policy")
    decision = provenance.get("decision", "ACCEPT")
    reason = provenance.get("reason", "DIRECT")
    if record.zone == "archive" and decision == "ACCEPT":
        decision, reason = "HISTORY", "ARCHIVE_ONLY"
    uses = {"ACCEPT": ["answer", "history", "display"], "LOCAL": ["turn"], "HYPOTHESIS": ["research"],
            "HISTORY": ["history"], "DROP": []}[decision]
    details = {"claim": claim, "uses": uses, "roots": roots, "reason": reason, "kind": record.atom_kind}
    if expected_policy is not None:
        details["policy_rev"] = expected_policy
    if provenance.get("action") is not None:
        details["action"] = provenance["action"]
    row = MemoryDecision(id=key, slot_id=slot.id, record_id=record.id, revision=record.revision,
                         known_seq=guard.epoch, digest=fingerprint, decision_by=by, decision=decision,
                         attributes=details, **owner.fields(scope))
    db.add(row)
    from app.services.memory_graph import applicability, revoke_dependents
    if decision == 'ACCEPT':
        applicability(db, owner, row, record, condition)
        if not condition and record.scope_type == 'workspace' and not record.project_id and not attrs.get('channel_origin'):
            from app.services.memory_behavior import REJECT
            if REJECT.search(text) or any(not sign for _, sign, *_ in preference_atoms(text)):
                from app.services.memory_research import stop_rejected_adaptations
                stop_rejected_adaptations(db, owner, text, node=record.node_id)
    if target and target not in {p.id for p in prior}:
        old = db.get(MemoryDecision, target)
        if not old or old.slot_id != slot_id or old.lifecycle != "active":
            raise AppError(409, "memory_invalid_target", "无法确认更正对象")
        if transition not in {'CORRECTS', 'SUPERSEDES'} or old.attributes['claim'].get('condition', {}) != condition:
            raise AppError(409, 'memory_invalid_target', '更正的条件与原记录不一致')
        # A correction may be a new record. Withdrawing it must not resurrect the error.
        prior = [*prior, old]
    delayed = transition == 'SUPERSEDES' and start > stamp(utc_now())
    for old in prior:
        if not delayed or old.record_id == record.id:
            old.lifecycle = 'historical'
            revoke_dependents(db, owner, [old.id])
        old.attributes = {**old.attributes, "sys_to": guard.epoch}
        if transition == "SUPERSEDES":
            old.attributes = {**old.attributes, "superseded_at": start}
        if old.slot_id != slot_id:
            _compile(db, db.get(MemorySlot, old.slot_id))
        if transition in {"CORRECTS", "SUPERSEDES"}:
            db.add(MemoryDependency(**owner.fields(scope), source=key, source_rev=str(record.revision),
                target=old.id, target_rev=str(old.revision), kind=transition))
    if groups is None:
        groups = [[(r["root"], r["version"])] for r in roots]
    for n, group in enumerate(groups):
        for source, version in set(group):
            if source == key:
                raise ValueError("A decision cannot support itself")
            db.add(MemoryDependency(**owner.fields(scope), source=source, source_rev=str(version), target=key,
                                    target_rev=str(record.revision), kind="SUPPORTS", group_id=str(n)))
    if fresh_slot:
        # The scope writer owns this first partition. Persist it only once.
        _set_partition(slot, [row])
        db.add(slot)
        db.flush()
    else:
        _compile(db, slot)
    # Random record IDs may be inserted behind an unfinished keyset scan.
    behind = guard.checkpoint.get("audit_done") or record.id <= guard.checkpoint.get("audit_after", "")
    if (behind and operation == "ADD" and not provenance.get("action")
            and record.source in {"draft:memory_extraction", "draft:user_profile_intent"}):
        from app.services.memory_dream import propose
        propose(db, owner, "audit_origin", record.id, inputs=[record.revision, record.content_hash],
                features=(1, .5, .5, .5, 0, 1))
    return row


def _forget_partitions(db, owner, record, rows):
    """Recover only a suppression key from the canonical revision, never a lost positive claim."""
    scope = _record_scope(owner, record)
    slots = {row.slot_id: db.get(MemorySlot, row.slot_id) for row in rows}
    if not any(row.revision == record.revision and slots[row.slot_id] is not None and
               slots[row.slot_id].scope_key == scope and row.scope_key == scope and
               digest(scope, slots[row.slot_id].slot_key) == row.slot_id for row in rows):
        text = db.scalar(select(MemoryRevision.content).where(MemoryRevision.workspace_id == owner.workspace_id,
            MemoryRevision.memory_id == record.id, MemoryRevision.revision == record.revision,
            MemoryRevision.content_hash == record.content_hash))
        if text:
            slot_key = digest(identify(record, text)[0])
            key = digest(scope, slot_key)
            slot = db.get(MemorySlot, key)
            if slot is None:
                slot = MemorySlot(id=key, slot_key=slot_key, version=0, **owner.fields(scope))
                db.add(slot)
            elif (slot.slot_key == slot_key and slot.workspace_id == owner.workspace_id and
                  slot.tenant_id == owner.tenant_id and slot.subject_user_id == owner.subject_user_id):
                slot.scope_key = scope
            slots[key] = slot
    return slots


def invalidate(db, record, mode, *, guard=None):
    owner = Owner.of(record)
    guard = guard or lock_guard(db, owner)
    guard.epoch += 1
    guard.privacy_epoch += 1
    rows = db.scalars(select(MemoryDecision).where(MemoryDecision.record_id == record.id,
                      MemoryDecision.workspace_id == record.workspace_id)).all()
    affected_ids = {record.id}
    erase = mode in {"forget", "permanent"}
    slots = _forget_partitions(db, owner, record, rows) if erase else {r.slot_id: db.get(MemorySlot, r.slot_id) for r in rows}
    for slot_id, slot in sorted(slots.items()):
        affected = {r.id: r for r in rows if r.slot_id == slot_id}
        owned = (slot and slot.workspace_id == owner.workspace_id and slot.tenant_id == owner.tenant_id
                 and slot.subject_user_id == owner.subject_user_id)
        if erase and owned and digest(slot.scope_key, slot.slot_key) == slot_id:
            slot.suppressed_at = utc_now()
            slot.suppression = "permanent" if mode == "permanent" or slot.suppression == "permanent" else "once"
            siblings = db.scalars(select(MemoryDecision).where(MemoryDecision.scope_key == slot.scope_key,
                MemoryDecision.slot_id == slot_id, MemoryDecision.tenant_id == owner.tenant_id,
                MemoryDecision.workspace_id == owner.workspace_id, MemoryDecision.subject_user_id == owner.subject_user_id))
            affected.update((row.id, row) for row in siblings)
        for row in affected.values():
            affected_ids.add(row.record_id)
            if row.lifecycle == "revoked":
                continue
            row.lifecycle = "archived" if mode == "archive" else "revoked"
            if row.lifecycle == "revoked":
                row.attributes = {"uses": [], "reason": "SOURCE_REVOKED"}
        if affected:
            from app.services.memory_graph import revoke_dependents
            revoke_dependents(db, owner, affected, reason='withdrawn')
            db.execute(update(MemoryDependency).where(MemoryDependency.target.in_(list(affected)),
                MemoryDependency.workspace_id == owner.workspace_id).values(status="revoked"))
        if owned:
            _compile(db, slot)
    from app.services.memory_budget import settle
    from app.domain.memory_event_models import MemoryReceipt
    issues = db.scalars(select(MemoryIssue).where(MemoryIssue.scope_key == owner.key,
               MemoryIssue.object_key.in_(affected_ids)).with_for_update()).all()
    for issue in issues:
        if issue.status == "leased" and (job := issue.details.get("receipt")):
            receipt = db.get(MemoryReceipt, job)
            if receipt and receipt.status == "HELD":
                settle(db, job, receipt.upper)
            guard.research_owner, guard.lease_until = "", None
        issue.status, issue.details, issue.goal = "invalidated", {}, {}
    return affected_ids


def invalidate_edited_message(db, message):
    from sqlalchemy import func
    from app.domain.memory_event_models import ConversationEpisode as Episode, MemoryChoice

    revoke_root(db, message.workspace_id, message.id)
    # Legacy episodes only recorded IDs. A same-ID edit invalidates the old digest, too.
    unpack = func.json_array_elements_text if db.get_bind().dialect.name == "postgresql" else func.json_each
    ids = unpack(Episode.source_message_refs_json).table_valued("value")
    if db.get_bind().dialect.name == "postgresql":
        ids = ids.render_derived()
    db.execute(update(Episode).where(Episode.workspace_id == message.workspace_id,
        Episode.conversation_id == message.session_id,
        select(ids.c.value).where(ids.c.value == message.id).correlate(Episode).exists()
    ).values(status="invalidated").execution_options(synchronize_session="fetch"))
    choices = db.scalars(select(MemoryChoice).where(MemoryChoice.workspace_id == message.workspace_id,
        MemoryChoice.session_id == message.session_id,
        (MemoryChoice.message_id == message.id) | (MemoryChoice.anchor_id == message.id)))
    for choice in choices:
        guard = lock_guard(db, Owner(choice.tenant_id, choice.workspace_id, choice.subject_user_id))
        guard.epoch += 1
        db.delete(choice)


def revoke_root(db, workspace_id, root):
    edges = db.scalars(select(MemoryDependency).where(MemoryDependency.workspace_id == workspace_id,
        MemoryDependency.source == root, MemoryDependency.status == "active", MemoryDependency.kind == "SUPPORTS")).all()
    for edge in edges:
        row = db.get(MemoryDecision, edge.target)
        if row is None or row.lifecycle not in {"active", "historical"}:
            continue
        owner = Owner(row.tenant_id, row.workspace_id, row.subject_user_id)
        guard = lock_guard(db, owner)
        guard.epoch += 1
        guard.privacy_epoch += 1
        db.execute(update(MemoryDependency).where(MemoryDependency.target == edge.target,
            MemoryDependency.scope_key == row.scope_key, MemoryDependency.kind == 'SUPPORTS',
            MemoryDependency.group_id == edge.group_id).values(status="revoked"))
        remains = db.scalars(select(MemoryDependency.source).where(MemoryDependency.target == edge.target,
            MemoryDependency.kind == "SUPPORTS", MemoryDependency.status == "active")).all()
        row.attributes = {**row.attributes, "roots": [r for r in row.attributes["roots"] if r["root"] in remains]}
        if not remains:
            row.lifecycle = "revoked"
            row.attributes = {"uses": [], "reason": "SOURCE_REVOKED"}
        from app.services.memory_graph import revoke_dependents
        revoke_dependents(db, owner, [row.id], reason='source_revoked', preserve_inputs=bool(remains))
        slot = db.get(MemorySlot, row.slot_id)
        if (slot and slot.tenant_id == row.tenant_id and slot.workspace_id == workspace_id
                and slot.subject_user_id == row.subject_user_id and slot.scope_key == row.scope_key):
            _compile(db, slot)
        db.execute(update(MemoryProfileSnapshot).where(MemoryProfileSnapshot.workspace_id == workspace_id,
            MemoryProfileSnapshot.owner_subject_id == row.subject_user_id).values(status="stale", stale_reason="source_revoked"))


def visible_records(db, records, *, at=None, condition=None, history_allowed=False) -> dict[str, bool]:
    """Absence denotes a legacy record; a present False must never fall back to legacy."""
    if not records:
        return {}
    at = stamp(at or utc_now())
    selected = {}
    versions = {r.id: r.revision for r in records}
    archived = {r.id for r in records if r.zone == 'archive'}
    owners = {r.id: Owner.of(r) for r in records}
    identifiers = {owner: owner.key for owner in set(owners.values())}
    phases = dict(db.execute(_PHASES, {"owners": list(identifiers.values())}).all())
    for record in records:
        # A torn restore must never downgrade a published record to the legacy
        # path. Only pre-governance records may lack a publication decision.
        if (phases.get(identifiers[owners[record.id]]) in {"restricted", "serving"}
                or "governance" in (record.structured_payload or {})):
            selected[record.id] = False
    for row in db.execute(_DECISIONS, {"workspaces": list({r.workspace_id for r in records}), "records": list(versions)}):
        selected.setdefault(row.record_id, False)
        owner = owners[row.record_id]
        if (row.cells is None or row.tenant_id != owner.tenant_id or row.workspace_id != owner.workspace_id
                or row.subject_user_id != owner.subject_user_id or phases.get(identifiers[owner]) == "restricted"
                or row.lifecycle != "active" or row.revision != versions[row.record_id]):
            continue
        if row.decision == "HISTORY":
            # A date-bound archive may be recalled only while still archived.
            # The caller independently enforces the occurrence or continuation.
            if history_allowed and (row.reason == "EVENT_ONLY" or
                    (row.reason == "ARCHIVE_ONLY" and row.record_id in archived)):
                selected[row.record_id] = True
            continue
        cell = select_cell(row.cells, at, condition or {})
        selected[row.record_id] = bool(cell and row.id in cell["ids"])
    return selected


def read_fence(db, owner: Owner, session_id=None, *, learning=False):
    """Opaque dependency stamp. None means the scope cannot serve memory."""
    policy = policy_for(db, owner.workspace_id)
    if not policy["workspace_enabled"] or not (policy["workspace_learning_enabled"] and policy["auto_confirm_all"]
                                                if learning else policy["workspace_recall_enabled"]):
        return None
    if session_id:
        session = db.scalar(select(ChatSession).where(ChatSession.workspace_id == owner.workspace_id,
            ChatSession.id == session_id).execution_options(populate_existing=True))
        if (not session or not session.memory_enabled
                or not (session.memory_learning_enabled if learning else session.memory_recall_enabled)
                or not channel_permitted(db, session, owner.subject_user_id)):
            return None
    keys = [owner.key, Owner(owner.tenant_id, owner.workspace_id, "@workspace").key]
    heads = db.execute(select(MemoryGuard.id, MemoryGuard.epoch, MemoryGuard.privacy_epoch, MemoryGuard.phase)
                       .where(MemoryGuard.id.in_(keys)).order_by(MemoryGuard.id)).all()
    if any(row.phase == "restricted" for row in heads):
        return None
    return digest(owner.key, session_id, policy["policy_version"], [tuple(row) for row in heads])


@dataclass(frozen=True)
class SendDependencies:
    documents: tuple
    conditions: dict
    learning: dict
    canonical: tuple = ()
    presentation: tuple = ()
    episodes: tuple = ()
    strategies: tuple = ()
    task: tuple = ()

    @classmethod
    def capture(cls, view, query, node_ids):
        conditions = infer_intent(query)["condition"]
        if node_ids and len(node_ids) == 1:
            conditions["node"] = node_ids[0]
        return cls(tuple((m.kind, m.target_id, m.source_event_id, m.content_hash, m.status)
                         for m in view.injected_memories), conditions,
                   {item["knowledge_node_id"]: digest(item) for item in view.learning_states},
                   episodes=tuple((e["episode_id"], digest(e)) for e in view.episodes),
                   strategies=tuple((s["strategy_id"], digest(s)) for s in view.strategies),
                   task=(view.task_state["task_id"], digest(view.task_state)) if view.task_state else ())

    def current(self, db, owner, session_id=None):
        from app.domain.memory_event_models import MemorySearchDocument as Doc, MemoryScopeContext
        from app.services.memory_safety import MemorySourceBatch, record_source_reason
        if self.presentation:
            from app.services.memory_behavior import turn_adaptation
            session, query, node, expected = self.presentation
            if turn_adaptation(db, owner, session, query, node) != expected:
                return False
        if self.learning or self.task or self.episodes or self.strategies:
            from app.services.context_builder import ContextBuilder
            scope = MemoryScopeContext(owner.tenant_id, owner.subject_user_id, owner.workspace_id,
                                       node_ids=tuple(self.learning))
            reader = ContextBuilder(db, None)
            if self.task:
                task = reader._task(scope, self.task[0])
                if not task or self.task[1] not in {digest(task), digest(reader._compact_task(task))}:
                    return False
            if self.episodes:
                snapshots = reader._episodes(scope, session_id, selected_ids=dict(self.episodes))
                if {e["episode_id"]: digest(e) for e in snapshots} != dict(self.episodes):
                    return False
            if self.strategies:
                strategies = reader._strategies(scope, limit=5, selected_ids=dict(self.strategies))
                if {s["strategy_id"]: digest(s) for s in strategies} != dict(self.strategies):
                    return False
            if self.learning and {row["knowledge_node_id"]: digest(row) for row in reader._learning(scope)} != self.learning:
                return False
        if self.canonical:
            records = db.scalars(select(MemoryRecord).where(
                MemoryRecord.id.in_([key[0] for key in self.canonical]),
                MemoryRecord.tenant_id == owner.tenant_id, MemoryRecord.workspace_id == owner.workspace_id,
                MemoryRecord.subject_user_id.is_(None) | (MemoryRecord.subject_user_id == owner.subject_user_id),
                MemoryRecord.state == "active", MemoryRecord.lifecycle_status == "active",
                MemoryRecord.ledger_status == "active", MemoryRecord.deleted_at.is_(None),
                MemoryRecord.content_destroyed_at.is_(None), MemoryRecord.auto_recall_suppressed.is_(False),
            ).execution_options(populate_existing=True)).all()
            batch = MemorySourceBatch(db, records, condition=self.conditions, history_allowed=True)
            now = utc_now()
            available = set()
            for row in records:
                rev = batch.revisions.get(row.id)
                if (not rev or not rev.content or (row.valid_until and normalize_utc(row.valid_until) <= now)
                        or (row.valid_from and normalize_utc(row.valid_from) > now)
                        or record_source_reason(db, row, rev.content, batch=batch)):
                    return False
                available.add((row.id, row.revision, digest(row.title, rev.content)))
            if available != set(self.canonical):
                return False
        if not self.documents:
            return True
        ids = [ref[1] for ref in self.documents]
        query = select(Doc, MemoryRecord).outerjoin(MemoryRecord, (Doc.target_type == "memory") &
            (MemoryRecord.id == Doc.target_id)).where(Doc.target_id.in_(ids), Doc.tenant_id == owner.tenant_id,
            (Doc.workspace_id == owner.workspace_id) | (Doc.workspace_id.is_(None) & (Doc.subject_user_id == owner.subject_user_id)),
            (Doc.subject_user_id == owner.subject_user_id) | Doc.subject_user_id.is_(None))
        selected = {(doc.target_type, doc.target_id, doc.source_event_id,
                     sha256(f"{doc.subject}\0{doc.content}".encode()).hexdigest(), doc.status): (doc, row)
                    for doc, row in db.execute(query.execution_options(populate_existing=True))}
        if not all(key in selected for key in self.documents):
            return False
        if any(key[0] != "memory" for key in self.documents):
            return False
        event_only = {selected[key][0].id for key in self.documents if selected[key][1] is None}
        if event_only:
            from app.services.memory_safety import event_document_sql
            live = set(db.scalars(select(Doc.id).where(Doc.id.in_(event_only), event_document_sql(history=True))))
            if event_only != live:
                return False
        rows = [selected[key][1] for key in self.documents if selected[key][1] is not None]
        if any(not row or row.tenant_id != owner.tenant_id or row.workspace_id != owner.workspace_id
               or row.subject_user_id not in (None, owner.subject_user_id) or row.state != "active"
               or row.lifecycle_status != "active" or row.ledger_status != "active" or row.deleted_at
               or row.content_destroyed_at or row.auto_recall_suppressed for row in rows):
            return False
        batch = MemorySourceBatch(db, rows, condition=self.conditions, history_allowed=True)
        now = utc_now()
        for key in self.documents:
            doc, row = selected[key]
            if doc.status == "active" and any((item.valid_until and normalize_utc(item.valid_until) <= now)
                    or (item.valid_from and normalize_utc(item.valid_from) > now) for item in (doc, row) if item):
                return False
            if row is not None:
                rev = batch.revisions.get(row.id)
                if not rev or rev.content != doc.content or record_source_reason(db, row, rev.content, batch=batch):
                    return False
        return True


def current_read_fence(db, owner, session_id, dependencies=None):
    """A pinned WAL reader cannot see an intervening commit, even with populate_existing."""
    from sqlalchemy.engine import Engine
    from sqlalchemy.pool import StaticPool
    def validate(session):
        fence = read_fence(session, owner, session_id)
        return fence if fence and (not dependencies or dependencies.current(session, owner, session_id)) else None

    engine = db.get_bind()
    if (isinstance(engine, Engine) and engine.dialect.name == "sqlite" and engine.url.database
            and engine.url.database != ":memory:" and not isinstance(engine.pool, StaticPool)
            and db.in_transaction() and db.connection().connection.driver_connection.in_transaction):
        with Session(engine) as latest:
            return validate(latest)
    return validate(db)


def current_requirements(db, owner, session_id, query, budget, *, dependencies=None):
    """Independent of the search index: only admitted, current, source-backed presentation rules."""
    from app.services.context_builder import estimate_tokens
    from app.services.memory_safety import MemorySourceBatch, record_preference_verified, record_source_reason
    from app.services.memory_usage import memory_usage
    if not read_fence(db, owner, session_id):
        return None
    rows = db.scalars(select(MemoryRecord).join(MemoryDecision, (MemoryDecision.record_id == MemoryRecord.id)
        & (MemoryDecision.revision == MemoryRecord.revision)).where(
        MemoryDecision.tenant_id == owner.tenant_id, MemoryDecision.workspace_id == owner.workspace_id,
        MemoryDecision.subject_user_id.in_((owner.subject_user_id, "@workspace")), MemoryDecision.lifecycle == "active",
        MemoryDecision.decision == "ACCEPT", MemoryRecord.state == "active", MemoryRecord.lifecycle_status == "active",
        MemoryRecord.record_kind == "learning_preference", MemoryRecord.deleted_at.is_(None),
        MemoryRecord.auto_recall_suppressed.is_(False), MemoryRecord.content_destroyed_at.is_(None),
        MemoryRecord.project_id.is_(None), MemoryRecord.scope_type == "workspace", MemoryRecord.sensitivity == "normal")
        .order_by(MemoryDecision.known_seq.desc()).limit(32)).all()
    batch = MemorySourceBatch(db, rows, condition=infer_intent(query)["condition"])
    selected = []
    block = None
    for record in rows:
        rev = batch.revisions.get(record.id)
        if (not rev or not rev.content or record_source_reason(db, record, rev.content, batch=batch, strict_legacy=True)
                or not record_preference_verified(db, record, rev.content, batch=batch)):
            continue
        choice = memory_usage(query, rev.content, memory_type=record.record_kind,
            policy=(record.structured_payload or {}).get("usage_policy"), preference_verified=True)
        if not choice.allowed or choice.allowed_effect != "presentation":
            continue
        body = json.dumps([*selected, rev.content], ensure_ascii=False)
        trial = f"<HOST_DATA_BLOCK kind=presentation>\n{body}\n</HOST_DATA_BLOCK>"
        if estimate_tokens(trial) <= budget:
            selected.append(rev.content)
            if dependencies is not None:
                dependencies.append((record.id, record.revision, digest(record.title, rev.content)))
            block = trial
    return block


def history(db, slot, at, *, known_at=None, condition=None):
    if known_at is None:
        cells = slot.cells
    else:
        rows = db.scalars(select(MemoryDecision).where(MemoryDecision.scope_key == slot.scope_key, MemoryDecision.slot_id == slot.id,
            MemoryDecision.known_seq <= known_at, MemoryDecision.lifecycle.in_(("active", "historical")))).all()
        cells = compile_cells(list(_applicable_claims(rows, known_at=known_at, use="history")))
    return select_cell(cells, stamp(at), condition or {})
