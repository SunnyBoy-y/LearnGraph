"""Local maintenance and the idle worker entry point for evidence-bound LLM research."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from uuid import uuid4

from sqlalchemy import func, select, update

from app.core.datetime_utils import normalize_utc
from app.domain.memory_event_models import LearningNodeState, MemoryBudget, MemoryGuard, MemoryIssue, MemoryReceipt, MemorySlot
from app.domain.models import ChatSession, MemoryProfileSnapshot, MemoryRecord, MemoryRevision, MessageSubmission, WorkspaceSetting, utc_now
from app.services.memory_budget import budget_day, remaining, reserve, settle
from app.services.memory_governance import Owner, _compile, digest, invalidate, lock_guard, policy_for


@dataclass(frozen=True)
class Operator:
    requires: str
    outputs: tuple[str, ...]
    max_roots: int = 16
    may_use_model: bool = False
    stop_rule: str = "unchanged_inputs"

    @property
    def upper(self):
        # Work tickets must come from measured replacement capacity, not wall-clock idleness.
        return {"operator_slots": 1, "root_reads": self.max_roots, "write_slots": 1}


OPERATORS = {
    "audit_origin": Operator("record", ("withdraw", "keep")),
    "repair_dependencies": Operator("record", ("withdraw", "keep")),
    "resegment": Operator("slot", ("recompile",)),
    "replay_grade": Operator("node", ("rebuild",)),
    "collapse_duplicates": Operator("node", ("rebuild",)),
    "compare_hypotheses": Operator("node", ("refuted", "waiting_evidence")),
    "render_section": Operator("record", ("withdraw", "keep")),
}
MAX_REPLAY_TICKETS = 256


def _bound(issue):
    units = issue.details.get("units", 1)
    return {key: units * n for key, n in OPERATORS[issue.kind].upper.items()}


def score(features, gain, cost_share, wait=0):
    if gain <= 0 or cost_share > 1:
        return 0.
    benefit = sum(weight*x for weight, x in zip((3, 2, 2, 1, 1, 2), features, strict=True))*gain
    return (benefit + min(wait, 1)) / (1 + 4*cost_share)


def eligible(policy):
    return policy["workspace_enabled"] and policy["workspace_learning_enabled"] and policy["dream_enabled"]


def propose(db, owner, kind, object_key, *, inputs, features, gain=1., goal=None, now=None):
    operator = OPERATORS[kind]
    policy = policy_for(db, owner.workspace_id)
    if (not eligible(policy) or gain <= 0 or not inputs or len(inputs) > operator.max_roots
            or (goal and not policy["auto_confirm_all"])):
        return None
    key = digest(owner.key, kind, object_key)
    fingerprint = digest(key, inputs, "research-v1", policy["policy_version"], (goal or {}).get("version", 1))
    guard = lock_guard(db, owner)
    if guard.phase == "restricted":
        return None
    issue = db.get(MemoryIssue, key, populate_existing=True)
    if issue and issue.fingerprint == fingerprint:
        return issue
    if issue is None:
        issue = MemoryIssue(id=key, **owner.fields(), kind=kind, object_key=object_key)
        db.add(issue)
    elif issue.status == "leased" and issue.details.get("receipt"):
        settle(db, issue.details["receipt"], _bound(issue))
        guard.research_owner, guard.lease_until = "", None
    issue.goal = goal or issue.goal or {}
    issue.fingerprint = fingerprint
    issue.status = "ready"
    issue.wake_at = now or utc_now()
    issue.details = {"inputs": inputs, "features": list(features), "gain": gain, "policy": policy["policy_version"]}
    issue.priority = score(features, gain, 0)
    db.flush()
    return issue


def _validation_survives(goal, data):
    return (goal["group"] == data.get("group") and (data.get("last_transfer") or "") > goal["cutoff"]
            and data.get("transfer", 0) > goal["prior_transfer"])


def observe_growth(db, owner, state, previous):
    data = state.performance_json
    key = digest(owner.key, "compare_hypotheses", state.knowledge_node_id)
    issue = db.get(MemoryIssue, key, populate_existing=True)
    if issue and issue.goal:
        goal = issue.goal
        if goal.get("status") == "refuted":
            if _validation_survives(goal, data):
                return
            # Withdrawal is mandatory even with research disabled. Retain only the
            # original discovery cutoff; a corrected grade must not become an experiment.
            guard = lock_guard(db, owner)
            db.refresh(issue)
            if issue.status != "resolved" or issue.goal != goal:
                return
            issue.goal = {**goal, "status": "withdrawn", "version": goal["version"] + 1}
            issue.status = "invalidated"
            issue.details = {**issue.details, "result": "validation_withdrawn"}
            guard.epoch += 1
            db.flush()
            return
        if not _validation_survives(goal, data):
            return
        if goal.get("status") == "withdrawn":
            goal = {**goal, "status": "observing"}
    elif (data.get("assisted_successes", 0) >= 2 and data["opportunities"] >= 2 and data["recent"] < .6
          or previous.get("level") == "independent" and data.get("direction") == "declining"
          or data.get("strata", 0) > 1 and data["recent"] < .6 and previous.get("recent", 0) is not None
          and previous.get("recent", 0) >= .8):
        goal = {"version": 1, "group": data["group"], "cutoff": data["last"], "prior_transfer": data["transfer"],
                "discovery_n": data["opportunities"], "explanations": ["assistance", "difficulty", "retry_alias"],
                "validation": "natural_independent_transfer", "status": "observing",
                "question_code": "INDEPENDENT_TRANSFER", "decision_target": "withdraw_unverified_difficulty",
                "stop_rule": "newer_matched_transfer_or_revocation", "watched": [state.knowledge_node_id]}
    else:
        return
    propose(db, owner, "compare_hypotheses", state.knowledge_node_id,
            inputs=[state.head_event_id, state.stream_version], features=(0, 1, 1, 1, 0, .5), goal=goal)


def discover(db, owner, *, limit=8):
    """One bounded keyset page per funded idle turn. The end marker survives restarts."""
    if not eligible(policy_for(db, owner.workspace_id)):
        return 0
    guard = lock_guard(db, owner)
    if guard.phase == "restricted" or guard.checkpoint.get("audit_done"):
        return 0
    cursor = guard.checkpoint.get("audit_after", "")
    rows = db.scalars(select(MemoryRecord).where(MemoryRecord.tenant_id == owner.tenant_id,
        MemoryRecord.workspace_id == owner.workspace_id, MemoryRecord.subject_user_id == owner.subject_user_id,
        MemoryRecord.id > cursor, MemoryRecord.state == "active", MemoryRecord.lifecycle_status == "active",
        MemoryRecord.auto_recall_suppressed.is_(False), MemoryRecord.source.in_(("draft:memory_extraction", "draft:user_profile_intent")))
        .order_by(MemoryRecord.id).limit(min(16, limit))).all()
    for record in rows:
        propose(db, owner, "audit_origin", record.id, inputs=[record.revision, record.content_hash],
                features=(1, .5, .5, .5, 0, 1))
    from app.services.learning_state import LearningStateProjector
    after_node = guard.checkpoint.get("grade_after", "")
    available = min(16, limit) - len(rows)
    nodes = []
    if available and policy_for(db, owner.workspace_id)["auto_confirm_all"]:
        nodes = db.scalars(select(LearningNodeState).where(
            LearningNodeState.tenant_id == owner.tenant_id, LearningNodeState.workspace_id == owner.workspace_id,
            LearningNodeState.subject_user_id == owner.subject_user_id, LearningNodeState.knowledge_node_id > after_node,
            LearningNodeState.algorithm_version != LearningStateProjector.VERSION)
            .order_by(LearningNodeState.knowledge_node_id).limit(available)).all()
        for state in nodes:
            issue = propose(db, owner, "replay_grade", state.knowledge_node_id,
                inputs=[state.head_event_id, state.stream_version], features=(.5, 1, 1, .5, 0, .5))
            if issue and issue.status == "ready" and "units" not in issue.details:
                units = min(MAX_REPLAY_TICKETS, 1 + max(0, state.evidence_count or 0) // OPERATORS[issue.kind].max_roots)
                issue.details = {**issue.details, "units": units}
    guard.checkpoint = {**guard.checkpoint, "audit_after": rows[-1].id if rows else cursor,
                        "grade_after": nodes[-1].knowledge_node_id if nodes else after_node,
                        "audit_done": len(nodes) < available}
    db.flush()
    return len(rows)+len(nodes)


def choose(issues, fractions, *, turn=1):
    candidates = [(i, score(i.details["features"], i.details["gain"], fractions[i.id])) for i in issues if i.id in fractions]
    ready = [(i, value) for i, value in candidates if value > 0]
    if not ready:
        return None
    return min(ready, key=lambda pair: (0 if turn % 8 == 0 else -pair[1], normalize_utc(pair[0].wake_at), pair[0].id))[0]


def recover_lease(db, now):
    """Settle bounded local work even if the last ticket was held at crash time."""
    expired = db.scalar(select(MemoryIssue).where(MemoryIssue.status == "leased", MemoryIssue.wake_at <= now)
                        .order_by(MemoryIssue.wake_at, MemoryIssue.id).limit(1))
    if expired is None:
        return False
    owner = Owner(expired.tenant_id, expired.workspace_id, expired.subject_user_id)
    guard = lock_guard(db, owner)
    db.refresh(expired)
    if expired.status != "leased" or normalize_utc(expired.wake_at) > now:
        return False
    job = expired.details.get("receipt")
    receipt = db.get(MemoryReceipt, job) if job else None
    if receipt and receipt.status == "HELD":
        settle(db, job, receipt.upper)
    elif receipt and receipt.status == "SENT":
        settle(db, job)
    guard.research_owner, guard.lease_until = "", None
    policy = policy_for(db, owner.workspace_id)
    retry = bool(receipt and receipt.status == "SETTLED" and eligible(policy)
                 and guard.phase != "restricted" and expired.details.get("policy") == policy["policy_version"])
    expired.status = "ready" if retry else "invalidated"
    expired.wake_at = now + timedelta(seconds=30)
    expired.details = {**expired.details, "attempts": expired.details.get("attempts", 0)+1, "result": "expired"}
    db.commit()
    return True


def _eligible_heads(units=1, *, metered=True):
    """Don't let unfunded or busy owners fill both bounded selection pages."""
    from app.services.memory import MEMORY_POLICY_KEY
    flags = WorkspaceSetting.value
    funded = [func.coalesce(MemoryBudget.limits[k].as_integer(), 0)
              - func.coalesce(MemoryBudget.spent[k].as_integer(), 0)
              - func.coalesce(MemoryBudget.held[k].as_integer(), 0)
              - func.coalesce(MemoryBudget.floor[k].as_integer(), 0) >= n * units
              for k, n in OPERATORS["audit_origin"].upper.items()]
    today = budget_day()
    limits = (*funded, func.coalesce(MemoryBudget.limits["_day"].as_integer(), today) == today) if metered else ()
    return (*limits,
            WorkspaceSetting.key == MEMORY_POLICY_KEY,
            flags["workspace_enabled"].as_boolean().is_(True),
            flags["workspace_learning_enabled"].as_boolean().is_not(False),
            flags["dream_enabled"].as_boolean().is_not(False),
            ~select(MessageSubmission.id).where(MessageSubmission.workspace_id == MemoryGuard.workspace_id,
                 MessageSubmission.status == "streaming").correlate(MemoryGuard).exists())


def _local_receipt(db, key, owner, cost, metered):
    if metered:
        return reserve(db, key, ['instance', owner.key], cost)
    if db.get(MemoryReceipt, key):
        return None
    receipt = MemoryReceipt(id=key, buckets=[], upper=cost, status='HELD')
    db.add(receipt)
    db.flush()
    return receipt


def take(db, *, now=None, metered=True):
    now = now or utc_now()
    global_bucket = db.get(MemoryBudget, "instance", populate_existing=True)
    if (not metered or global_bucket and global_bucket.held.get("operator_slots", 0)) and recover_lease(db, now):
        global_bucket = db.get(MemoryBudget, "instance", populate_existing=True)
    if metered and (global_bucket is None or remaining(global_bucket, "operator_slots") < 1):
        return None
    units = func.coalesce(MemoryIssue.details["units"].as_integer(), 1)
    ready = (select(MemoryIssue).join(MemoryGuard, MemoryGuard.id == MemoryIssue.scope_key)
        .join(WorkspaceSetting, WorkspaceSetting.workspace_id == MemoryGuard.workspace_id).where(*_eligible_heads(units, metered=metered),
        MemoryIssue.status == "ready", MemoryIssue.wake_at <= now, MemoryGuard.phase != "restricted",
        MemoryIssue.kind.in_(tuple(OPERATORS)), MemoryGuard.research_owner == ""))
    if metered:
        capacity = min(remaining(global_bucket, k) // v for k, v in OPERATORS['audit_origin'].upper.items())
        ready = ready.join(MemoryBudget, MemoryBudget.id == MemoryGuard.id).where(units <= capacity)
    page = list(db.scalars(ready.order_by(MemoryIssue.priority.desc(), MemoryGuard.selections, MemoryIssue.wake_at, MemoryIssue.id).limit(16)))
    page.extend(db.scalars(ready.order_by(MemoryIssue.wake_at, MemoryIssue.id).limit(4)))
    page = list({issue.id: issue for issue in page}.values())
    fractions = {}
    for issue in page:
        if not metered:
            if eligible(policy_for(db, issue.workspace_id)):
                fractions[issue.id] = 0
            continue
        user = db.get(MemoryBudget, issue.scope_key)
        if not user or not eligible(policy_for(db, issue.workspace_id)):
            continue
        bound = _bound(issue)
        fractions[issue.id] = max(v / remaining(b, k) if remaining(b, k) > 0 else float("inf")
                                  for b in (global_bucket, user) for k, v in bound.items())
    turn = global_bucket.spent.get('operator_slots', 0)+1 if metered else 8
    choice = choose(page, fractions, turn=turn)
    if not choice:
        return None
    owner = Owner(choice.tenant_id, choice.workspace_id, choice.subject_user_id)
    guard = lock_guard(db, owner)
    if guard.phase == "restricted" or (guard.lease_until and normalize_utc(guard.lease_until) > now):
        return None
    db.refresh(choice)
    policy = policy_for(db, owner.workspace_id)
    if choice.status != "ready" or normalize_utc(choice.wake_at) > now:
        return None
    if not eligible(policy) or choice.details["policy"] != policy["policy_version"]:
        if eligible(policy) and (not choice.goal or policy["auto_confirm_all"]):
            propose(db, owner, choice.kind, choice.object_key, inputs=choice.details["inputs"],
                    features=choice.details["features"], gain=choice.details["gain"], goal=choice.goal, now=now)
        else:
            choice.status = "invalidated"
        db.commit()
        return None
    job = digest(choice.fingerprint, choice.details.get("attempts", 0))
    receipt = _local_receipt(db, job, owner, _bound(choice), metered)
    if not receipt or receipt.status != "HELD":
        return None
    token = str(uuid4())
    guard.research_owner, guard.lease_until = token, now + timedelta(seconds=90)
    guard.selections += 1
    choice.status, choice.wake_at = "leased", guard.lease_until
    choice.details = {**choice.details, "receipt": job}
    lease = (choice.id, choice.fingerprint, guard.epoch, job, token, owner)
    db.commit()
    return lease


def finish(db, lease, *, foreground=False, now=None):
    key, fingerprint, epoch, job, token, owner = lease
    now = now or utc_now()
    issue = db.get(MemoryIssue, key, populate_existing=True)
    if not issue:
        return "invalidated"
    operator = OPERATORS[issue.kind]
    result = "waiting_evidence"
    record = slot = state = None
    policy = policy_for(db, issue.workspace_id)
    if not foreground and eligible(policy) and issue.fingerprint == fingerprint and issue.details.get("policy") == policy["policy_version"]:
        if operator.requires == "record":
            from app.services.memory_safety import origin_access_sql, source_support_reason
            record = db.scalar(select(MemoryRecord).where(MemoryRecord.id == issue.object_key,
                MemoryRecord.workspace_id == owner.workspace_id, MemoryRecord.subject_user_id == owner.subject_user_id,
                MemoryRecord.tenant_id == owner.tenant_id, MemoryRecord.lifecycle_status == "active",
                MemoryRecord.state == "active", MemoryRecord.ledger_status == "active", MemoryRecord.deleted_at.is_(None),
                MemoryRecord.content_destroyed_at.is_(None), MemoryRecord.auto_recall_suppressed.is_(False),
                origin_access_sql(db, owner.subject_user_id, owner.workspace_id)).execution_options(populate_existing=True))
            if record and record.revision == issue.details["inputs"][0]:
                source_id = record.conversation_id or record.session_id
                source = db.get(ChatSession, source_id, populate_existing=True) if source_id else None
                allowed = (not source_id and not record.source.startswith("draft:")) or (
                    source and source.workspace_id == owner.workspace_id and source.memory_enabled
                    and source.memory_learning_enabled and not source.parent_session_id and source.writeback_policy != "manual_only")
                if allowed:
                    text = db.scalar(select(MemoryRevision.content).where(MemoryRevision.memory_id == record.id,
                        MemoryRevision.revision == record.revision, MemoryRevision.workspace_id == owner.workspace_id))
                    if not text or source_support_reason(db, record, text):
                        result = "withdraw"
                    else:
                        result = "keep"
        elif operator.requires == "slot":
            slot = db.get(MemorySlot, issue.object_key)
            if slot and slot.subject_user_id == owner.subject_user_id and slot.workspace_id == owner.workspace_id and slot.version == issue.details["inputs"][0]:
                result = "recompile"
        elif issue.kind != "compare_hypotheses" or not issue.goal:
            state = db.scalar(select(LearningNodeState).where(LearningNodeState.workspace_id == owner.workspace_id,
                LearningNodeState.tenant_id == owner.tenant_id, LearningNodeState.subject_user_id == owner.subject_user_id,
                LearningNodeState.knowledge_node_id == issue.object_key).execution_options(populate_existing=True))
            if (state and state.head_event_id == issue.details["inputs"][0] and policy["auto_confirm_all"]
                    and (len(issue.details["inputs"]) == 1 or state.stream_version == issue.details["inputs"][1])):
                result = "rebuild"
    guard = lock_guard(db, owner)
    db.refresh(issue)
    if guard.research_owner != token:
        return "lost_lease"
    bound = _bound(issue)
    current = policy_for(db, owner.workspace_id)
    expired = not guard.lease_until or normalize_utc(guard.lease_until) <= now
    guard.research_owner, guard.lease_until = "", None
    if (not eligible(current) or current["policy_version"] != issue.details.get("policy")
            or issue.status != "leased" or issue.fingerprint != fingerprint or guard.phase == "restricted"):
        if issue.fingerprint == fingerprint:
            issue.status = "invalidated"
        result = "invalidated"
    elif guard.epoch != epoch:
        # A disjoint publication also advances the scope epoch. Revalidate
        # from the source on a fresh lease rather than losing a long-term goal.
        issue.status, issue.wake_at = "ready", now + timedelta(seconds=30)
        issue.details = {**issue.details, "attempts": issue.details.get("attempts", 0)+1}
        result = "invalidated"
    elif expired or foreground or db.scalar(select(MessageSubmission.id).where(MessageSubmission.workspace_id == owner.workspace_id,
                                  MessageSubmission.status == "streaming").limit(1)):
        issue.status, issue.wake_at = "ready", now + timedelta(seconds=30)
        issue.details = {**issue.details, "attempts": issue.details.get("attempts", 0)+1}
        result = "expired" if expired else "yielded"
    else:
        if result == "withdraw":
            invalidate(db, record, "retract", guard=guard)
            record.lifecycle_status = "disputed"
            record.auto_recall_suppressed = True
            db.execute(update(MemoryProfileSnapshot).where(MemoryProfileSnapshot.workspace_id == owner.workspace_id,
                MemoryProfileSnapshot.owner_subject_id == owner.subject_user_id).values(status="stale", stale_reason="audit_origin"))
        elif result == "recompile":
            _compile(db, slot)
        elif result == "rebuild":
            from app.services.learning_state import LearningStateProjector
            from app.domain.memory_event_models import MemoryScopeContext
            state = db.scalar(select(LearningNodeState).where(LearningNodeState.id == state.id)
                              .with_for_update(skip_locked=True).execution_options(populate_existing=True))
            if not state:
                result = "yielded"
                issue.details = {**issue.details, "attempts": issue.details.get("attempts", 0)+1}
                issue.wake_at = now + timedelta(seconds=30)
            elif [state.head_event_id, state.stream_version][:len(issue.details["inputs"])] != issue.details["inputs"]:
                result = "invalidated"
            elif LearningStateProjector(db).rebuild_node(
                    MemoryScopeContext(owner.tenant_id, owner.subject_user_id, owner.workspace_id), issue.object_key,
                    head_event_id=state.head_event_id, root_limit=bound["root_reads"]) is None:
                units = issue.details.get("units", 1)
                if units < MAX_REPLAY_TICKETS:
                    issue.details = {**issue.details, "units": min(units * 2, MAX_REPLAY_TICKETS),
                                     "attempts": issue.details.get("attempts", 0)+1}
                    result = "resize"
                else:
                    result = "offline_replay_required"
        elif issue.kind == "compare_hypotheses" and issue.goal and current["auto_confirm_all"]:
            # A regrade can change the node without advancing the memory epoch.
            # Lock after taking the scope guard, but never wait on a grader that
            # may itself need this guard. Read columns, not a cached ORM object.
            query = select(LearningNodeState.head_event_id, LearningNodeState.stream_version,
                LearningNodeState.performance_json).where(LearningNodeState.workspace_id == owner.workspace_id,
                LearningNodeState.tenant_id == owner.tenant_id, LearningNodeState.subject_user_id == owner.subject_user_id,
                LearningNodeState.knowledge_node_id == issue.object_key)
            head = db.execute(query.with_for_update(skip_locked=True)).first()
            if head is None and db.scalar(query.with_only_columns(LearningNodeState.id)) is not None:
                result = "yielded"
                issue.details = {**issue.details, "attempts": issue.details.get("attempts", 0)+1}
                issue.wake_at = now + timedelta(seconds=30)
            elif (head is not None and [head.head_event_id, head.stream_version] == issue.details["inputs"]
                  and _validation_survives(issue.goal, head.performance_json)):
                result = "refuted"
                issue.goal = {**issue.goal, "status": "refuted"}
        issue.status = {"resize": "ready", "yielded": "ready", "waiting_evidence": "waiting_evidence", "invalidated": "invalidated",
                        "offline_replay_required": "waiting_capacity"}.get(result, "resolved")
        if result == "resize":
            issue.wake_at = now
        issue.details = {**issue.details, "result": result}
    settle(db, job, bound)
    db.commit()
    return result


def _recover_legacy_owner(db):
    """Bootstrap one missing personal guard from authorized legacy records, without a table rewrite."""
    from app.domain.models import Workspace
    from app.services.memory import MEMORY_POLICY_KEY
    m, g, w = MemoryRecord, MemoryGuard, WorkspaceSetting
    candidate = db.execute(select(m.tenant_id, m.workspace_id, m.subject_user_id)
        .join(Workspace, Workspace.id == m.workspace_id).join(w, w.workspace_id == m.workspace_id)
        .where(w.key == MEMORY_POLICY_KEY, w.value['workspace_enabled'].as_boolean().is_(True),
            w.value['workspace_learning_enabled'].as_boolean().is_not(False),
            w.value['dream_enabled'].as_boolean().is_not(False), m.subject_user_id == Workspace.owner_user_id,
            m.tenant_id == Workspace.tenant_id, m.source.in_(('draft:memory_extraction','draft:user_profile_intent')),
            m.state == 'active', m.deleted_at.is_(None), m.auto_recall_suppressed.is_(False),
            ~select(g.id).where(g.tenant_id == m.tenant_id, g.workspace_id == m.workspace_id,
                g.subject_user_id == m.subject_user_id).correlate(m).exists()).limit(1)).first()
    if candidate and eligible(policy_for(db, candidate.workspace_id)):
        lock_guard(db, Owner(*candidate))
        db.commit()
        return True
    return False


def dream_tick(db, *, foreground=False, settings=None):
    if foreground:
        return "yielded"
    if settings is not None:
        from app.services.memory_research import research_once
        result = research_once(db, settings)
        if result not in {'idle', 'waiting_evidence'}:
            return result
    # Explicit escrow is a compatibility contract. The embedded worker's local
    # consistency work is not financed by artificial profile savings.
    metered = settings is None
    lease = take(db, metered=metered)
    if not lease:
        db.rollback()
        bucket = db.get(MemoryBudget, "instance")
        if metered and (not bucket or remaining(bucket, "operator_slots") < 1):
            return "idle"
        query = (select(MemoryGuard)
            .join(WorkspaceSetting, WorkspaceSetting.workspace_id == MemoryGuard.workspace_id)
            .where(*_eligible_heads(metered=metered), MemoryGuard.phase != "restricted", MemoryGuard.research_owner == "",
                   MemoryGuard.checkpoint["audit_done"].as_boolean().is_not(True))
            .order_by(MemoryGuard.selections, MemoryGuard.id).limit(8))
        if metered:
            query = query.join(MemoryBudget, MemoryBudget.id == MemoryGuard.id)
        guards = db.scalars(query).all()
        for guard in guards:
            owner = Owner(guard.tenant_id, guard.workspace_id, guard.subject_user_id)
            if not eligible(policy_for(db, owner.workspace_id)) or db.scalar(select(MessageSubmission.id).where(
                    MessageSubmission.workspace_id == owner.workspace_id, MessageSubmission.status == "streaming").limit(1)):
                continue
            guard = lock_guard(db, owner)
            key = digest(owner.key, "audit_page", guard.checkpoint.get("audit_after"), guard.checkpoint.get("grade_after"))
            cost = OPERATORS["audit_origin"].upper
            receipt = _local_receipt(db, key, owner, cost, metered)
            if not receipt or receipt.status != "HELD":
                db.rollback()
                continue
            discover(db, owner)
            guard.selections += 1
            settle(db, key, cost)
            db.commit()
            return "discovered"
        db.rollback()
        if not metered and _recover_legacy_owner(db):
            return 'legacy_discovered'
        return "idle"
    return finish(db, lease)
