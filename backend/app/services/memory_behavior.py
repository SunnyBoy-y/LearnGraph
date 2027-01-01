"""Voluntary presentation choices. No user prose, grades or action permissions are stored here."""
from __future__ import annotations

import re
from datetime import timedelta

from sqlalchemy import select
from sqlalchemy.orm import aliased

from app.core.datetime_utils import normalize_utc
from app.domain.memory_event_models import LearningNodeState, MemoryChoice
from app.domain.models import ChatSession, Evidence, Message
from app.services.chat_goal_origin import is_goal_continuation, message_turn_origin
from app.services.memory_decisions import NO_STORE, NOT_SELF, ORDER, ORDER_VALUES, resolve_option
from app.services.memory_governance import digest, lock_guard, policy_for
from app.services.memory_learning import DEFAULT, choice_tendency, compare_outcomes, current_grades


PICK = re.compile(r"第[一二三四五六七八九1-9]个")
REJECT = re.compile(r"(?:不要|别|不想|不喜欢)(?:再)?(?:用|这样|这么|先|看图|图示|这种讲法)")
TEACHING = re.compile(r"解释|讲|教我|怎么理解|学习|复习|举例|概念|[学课]习")


def bind_choice(db, workspace, session_id, text, *, reply_to=None, before=None):
    if not PICK.search(text) or NOT_SELF.search(text):
        return None
    query = select(Message).where(Message.workspace_id == workspace, Message.session_id == session_id,
                                  Message.status == "completed", Message.role.in_(("assistant", "user")))
    if before:
        query = query.where(Message.created_at < before)
    if reply_to:
        query = query.where(Message.id == reply_to)
    rows = db.scalars(query.order_by(Message.created_at.desc(), Message.id.desc()).limit(13)).all()
    lists = []
    for row in rows:
        if row.role == "user" and (PICK.search(row.content) or REJECT.search(row.content)):
            break
        if row.role != "assistant":
            continue
        if re.search(r"(?:^|[\n；;，, ])\s*1[.、:：)） ]*\D", row.content) and re.search(r"[\n；;，, ]\s*2", row.content):
            lists.append((row.id, row.content))
    else:
        if len(rows) == 13 and not reply_to:
            return None
    chosen = resolve_option(text, lists, reply_to)
    if not chosen:
        return None
    anchor = next(r for r in rows if r.id == lists[0][0])
    options = [resolve_option(f"第{i}个", lists) for i in (1, 2)]
    if None in options or len(set(options)) != 2 or re.search(r"[\n；;，, ]\s*3", anchor.content):
        return None
    return {"chosen": chosen, "options": options, "anchor": anchor.id, "anchor_version": anchor.version,
            "anchor_digest": digest(anchor.content),
            "forced": bool(re.search(r"必须选|只能选|强制|默认(?:为|选)", anchor.content))}


def observe(db, owner, message, *, node=None, reply_to=None):
    text = message.content
    rejected = bool(REJECT.search(text))
    if (not (rejected or PICK.search(text)) or NO_STORE.search(text) or NOT_SELF.search(text)
            or re.search(r"这次|临时|仅本轮|本次", text) or message.role != "user" or message.status != "completed"
            or message.workspace_id != owner.workspace_id or is_goal_continuation(message_turn_origin(message))):
        return None
    policy = policy_for(db, owner.workspace_id)
    session = db.get(ChatSession, message.session_id, populate_existing=True)
    from app.services.memory_governance import channel_permitted
    if (not policy["workspace_enabled"] or not policy["workspace_learning_enabled"] or not policy["auto_confirm_all"]
            or not session or session.workspace_id != owner.workspace_id or not session.memory_enabled
            or session.status == "deleted" or not session.memory_learning_enabled
            or session.writeback_policy == "manual_only" or session.parent_session_id
            or not channel_permitted(db, session, owner.subject_user_id, message)):
        return None
    data = {"rejected": True} if rejected else bind_choice(db, owner.workspace_id, session.id, text,
                                                          reply_to=reply_to, before=message.created_at)
    if not data or data.get("forced"):
        return None
    guard = lock_guard(db, owner)
    if guard.phase == "restricted" or policy != policy_for(db, owner.workspace_id):
        return None
    if rejected and not session.project_id and not (session.context_capsule or {}).get('im_channel'):
        from app.services.memory_research import stop_rejected_adaptations
        stop_rejected_adaptations(db, owner, text, node=node)
    key = digest(owner.key, session.id, message.id)
    row = db.get(MemoryChoice, key)
    if not row:
        row = MemoryChoice(id=key, **owner.fields(), session_id=session.id, message_id=message.id)
        db.add(row)
    row.context_key = digest(session.project_id, node, (session.context_capsule or {}).get("im_binding_id"))
    row.observed_at = message.created_at
    row.anchor_id = data.get("anchor")
    row.data = {**data, "root": key, "session": session.id, "assigned_by": "user", "active_selection": not rejected,
                "message_version": message.version, "source_digest": digest(text)}
    if node and not rejected:
        prior = db.scalar(select(LearningNodeState).where(LearningNodeState.tenant_id == owner.tenant_id,
            LearningNodeState.workspace_id == owner.workspace_id, LearningNodeState.subject_user_id == owner.subject_user_id,
            LearningNodeState.knowledge_node_id == node))
        stats = prior.performance_json if prior else {}
        checkpoint = stats.get("_checkpoint", {})
        if (stats.get("group") and stats.get("recent") is not None and checkpoint.get("last_variant")
                and checkpoint.get("last_family") and normalize_utc(prior.last_assessed_at) < normalize_utc(message.created_at)):
            row.data = {**row.data, "pretest": {"node": node, "group": stats["group"],
                "family": checkpoint["last_family"], "variant": checkpoint["last_variant"],
                "prior": "high" if stats["recent"] >= .8 else "low" if stats["recent"] < .6 else "middle"}}
    guard.epoch += 1
    guard.checkpoint = {**guard.checkpoint, 'research_dirty': True}
    db.flush()
    return row


_FIRST = re.compile(r"^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:先(?:给|看|讲|用)?(?:一个)?)?(反例|例子|示例|举例|概念|理论|定义|图示|图解)(?:\*\*)?\s*[:：\n]")


def natural_effect(db, owner, node, choices, options, *, edges=None):
    """Pair actual delivered approaches with the first new independent variant. No follow-up actions."""
    actions = [c for c in choices if c.get("pretest", {}).get("node") == node]
    if len({c["chosen"] for c in actions}) != 2:
        return None
    parents = {c["message_id"]: c for c in actions}
    replies = db.scalars(select(Message).where(Message.workspace_id == owner.workspace_id,
        Message.parent_message_id.in_(parents), Message.role == "assistant", Message.status == "completed")
        .order_by(Message.created_at).limit(2*DEFAULT.choice_window+1)).all()
    if not replies or len(replies) > 2*DEFAULT.choice_window:
        return None
    from collections import Counter
    seen = Counter(m.parent_message_id for m in replies)
    exposures = []
    for reply in replies:
        choice = parents[reply.parent_message_id]
        match = _FIRST.match(reply.content[:80])
        if (seen[reply.parent_message_id] == 1 and reply.session_id == choice["session"] and match
                and not NO_STORE.search(reply.content) and (reply.provider_trace or {}).get("voice_final") is not False
                and ORDER_VALUES[match[1]] == choice["chosen"] and reply.version == 1):
            exposures.append((normalize_utc(reply.updated_at), {**choice, 'delivery': reply.id,
                                                               'delivery_version': reply.version}))
    if not exposures:
        return None
    exposures.sort(key=lambda item: item[0])
    grades = select(Evidence).where(Evidence.workspace_id == owner.workspace_id, Evidence.node_id == node,
        Evidence.metadata_json["subject_user_id"].as_string() == owner.subject_user_id,
        Evidence.source_type.in_(("exercise", "assessment", "exam")))
    # Limit outcome opportunities by delivery time, not their subsequent grade revisions.
    opportunity = Evidence.metadata_json["opportunity_id"].as_string()
    window = grades.with_only_columns(opportunity).where(Evidence.created_at > exposures[0][0],
        Evidence.created_at <= exposures[-1][0]+timedelta(days=7), opportunity.is_not(None)).limit(129)
    rows = db.scalars(grades.where(opportunity.in_(window)).order_by(Evidence.created_at, Evidence.id)
                      .limit(129).execution_options(populate_existing=True)).all()
    if len(rows) > 128:
        return None
    trials = [(when, row) for _, _, row, when, assisted in current_grades(rows)
              if not assisted and row.score is not None]
    trials.sort(key=lambda v: (v[0], v[1].id))
    events, recipients = [], {}
    for at, choice in exposures:
        pre = choice["pretest"]
        course, rubric, difficulty = pre["group"]
        obs = dict(root=choice["root"], action=choice["chosen"], subject=owner.key, node=node,
                   prior=pre["prior"], family=pre["family"], difficulty=difficulty, rubric=(course, rubric),
                   period=at.strftime("%Y-%m"), score=None, independent=False)
        for when, row in trials:
            meta = row.metadata_json
            if (not at < when <= at+timedelta(days=7) or meta.get("item_family") != pre["family"] or
                    not meta.get("variant_id") or meta["variant_id"] == pre["variant"] or rubric == "-" or
                    str(meta.get("rubric_rev")) != rubric or str(meta.get("course_rev", "-")) != course or
                    str(meta.get("difficulty_band", row.difficulty)) != difficulty):
                continue
            obs.update(independent=True, score=row.score, lag_hours=(when-at).total_seconds()/3600,
                       outcome=row.id, grade_version=str(meta.get('grade_version', 1)),
                       delivery=choice['delivery'], delivery_version=str(choice['delivery_version']))
            recipients.setdefault(row.id, []).append(obs)
            break
        events.append(obs)
    for group in recipients.values():
        if len(group) > 1:
            for obs in group:
                obs["mixed"] = True
    summary = compare_outcomes(events, *sorted(options))
    # A live join keeps both endpoint versions and automatically drops superseded grades.
    if edges is not None:
        edges.extend(dict(kind='OUTCOME_OF', source=e['outcome'], source_rev=e['grade_version'],
            target=e['delivery'], target_rev=e['delivery_version'], choice=e['root'])
            for e in events if e['independent'] and not e.get('mixed'))
    summary["unknown"] += len(actions)-len(events)
    summary["actions"] = sorted(options)
    summary["failures"] = sum(not e.get("mixed") and e["score"] == 0 for e in events)
    summary["observed"] = len(actions)
    summary["window"] = [exposures[0][0].isoformat(), exposures[-1][0].isoformat()]
    summary["outcome"] = "next_independent_variant_within_7d"
    return summary


def tendency(db, owner, *, node=None, project=None, binding=None, include_outcomes=True, edges=None):
    anchor = aliased(Message)
    rows = db.execute(select(MemoryChoice, Message, anchor).join(Message, Message.id == MemoryChoice.message_id)
        .join(ChatSession, ChatSession.id == MemoryChoice.session_id).outerjoin(anchor, anchor.id == MemoryChoice.anchor_id)
        .where(MemoryChoice.scope_key == owner.key, MemoryChoice.context_key == digest(project, node, binding),
               ChatSession.workspace_id == owner.workspace_id, ChatSession.memory_enabled.is_(True),
               ChatSession.status != "deleted", ChatSession.project_id.is_not_distinct_from(project),
               ChatSession.memory_recall_enabled.is_(True), ChatSession.parent_session_id.is_(None),
               ChatSession.context_capsule["im_binding_id"].as_string().is_not_distinct_from(binding),
               ChatSession.memory_learning_enabled.is_(True), ChatSession.writeback_policy != "manual_only",
               Message.workspace_id == owner.workspace_id, Message.session_id == ChatSession.id,
               Message.status == "completed", Message.role == "user")
        .order_by(MemoryChoice.observed_at.desc(), MemoryChoice.id.desc()).limit(DEFAULT.choice_window)
        .execution_options(populate_existing=True)).all()
    if not rows:
        return None
    from app.domain.models import Workspace
    from app.services.memory_history import HistoryAccess
    workspace = db.get(Workspace, owner.workspace_id)
    if not workspace or workspace.tenant_id != owner.tenant_id:
        return None
    access = HistoryAccess(db, workspace, owner.subject_user_id)
    readable = {m.id for m in access.readable([msg for _, reply, source in rows for msg in (reply, source) if msg])}
    sample = []
    for row, message, source in rows:
        data = row.data
        if message.id not in readable or message.version != data["message_version"] or digest(message.content) != data["source_digest"]:
            continue
        if data.get("rejected"):
            break
        if (not source or source.id not in readable or source.session_id != row.session_id or source.workspace_id != owner.workspace_id
                or digest(source.content) != data.get("anchor_digest")
                or source.version != data["anchor_version"] or source.status != "completed" or source.role != "assistant"):
            continue
        sample.append({**data, "message_id": message.id})
    if not sample:
        return None
    options = set(sample[0]["options"])
    sample = [s for s in reversed(sample) if set(s["options"]) == options]
    result = max((choice_tendency(sample, option) for option in sorted(options)), key=lambda x: x["mean"])
    if node and include_outcomes:
        result["comparison"] = natural_effect(db, owner, node, sample, options, edges=edges)
    return result


def learning_experience(db, owner, node):
    """Node detail only. An observational comparison cannot change a grade or prescribe a lesson."""
    policy = policy_for(db, owner.workspace_id)
    if not all(policy[k] for k in ("workspace_enabled", "workspace_recall_enabled", "workspace_learning_enabled", "auto_confirm_all")):
        return None
    estimate = tendency(db, owner, node=node)
    if not estimate:
        return None
    return {"kind": "hypothesis", "eligible_choices": estimate["n"], "preference": estimate["adaptation"],
            "comparison": estimate["comparison"], "causal_effect": None}


def _governed_order(db, owner, session, query, node):
    from sqlalchemy import or_
    from app.domain.memory_event_models import MemoryDecision, MemorySlot
    from app.domain.models import MemoryRecord, utc_now
    from app.services.memory_governance import infer_intent, stamp
    from app.services.memory_decisions import select_cell
    # A blocked explicit order also takes precedence over an inferred one.
    conditions = infer_intent(query)["condition"]
    if node:
        conditions["node"] = node
    now = stamp(utc_now())
    scopes = [MemoryRecord.scope_type == "workspace", (MemoryRecord.scope_type == "session") & (MemoryRecord.session_id == session.id)]
    if node:
        scopes.append((MemoryRecord.scope_type == "node") & (MemoryRecord.node_id == node))
    if session.goal_id:
        scopes.append((MemoryRecord.scope_type == "goal") & (MemoryRecord.goal_id == session.goal_id))
    slots = db.scalars(select(MemorySlot).join(MemoryDecision, MemoryDecision.slot_id == MemorySlot.id)
        .join(MemoryRecord, MemoryRecord.id == MemoryDecision.record_id).where(
            MemorySlot.workspace_id == owner.workspace_id, MemorySlot.tenant_id == owner.tenant_id,
            MemorySlot.subject_user_id.in_((owner.subject_user_id, "@workspace")),
            MemorySlot.slot_key == digest("teaching.order"), MemoryDecision.lifecycle == "active",
            MemoryRecord.revision == MemoryDecision.revision, or_(*scopes),
            MemoryRecord.project_id.is_(None) | (MemoryRecord.project_id == session.project_id))
        .execution_options(populate_existing=True)).unique()
    return any((cell := select_cell(slot.cells, now, conditions)) and cell["state"] != "empty" for slot in slots)


def turn_adaptation(db, owner, session_id, query, node=None, reply_to=None):
    if REJECT.search(query) or ORDER.search(query):
        return None
    if PICK.search(query):
        bound = bind_choice(db, owner.workspace_id, session_id, query, reply_to=reply_to)
        if bound:
            return {"order": bound["chosen"], "scope": "turn", "effect": "presentation"}
        return None
    if not TEACHING.search(query) or not policy_for(db, owner.workspace_id)["auto_confirm_all"]:
        return None
    session = db.get(ChatSession, session_id)
    if not session or session.workspace_id != owner.workspace_id or session.parent_session_id:
        return None
    from app.services.memory_governance import channel_permitted
    if not channel_permitted(db, session, owner.subject_user_id):
        return None
    estimate = tendency(db, owner, node=node, project=session.project_id, include_outcomes=False,
                        binding=(session.context_capsule or {}).get("im_binding_id"))
    if estimate and estimate["adaptation"] and not _governed_order(db, owner, session, query, node):
        return {"order": estimate["adaptation"], "scope": "hypothesis", "effect": "presentation"}
    if (not session.project_id and not (session.context_capsule or {}).get('im_channel')
            and not _governed_order(db, owner, session, query, node)):
        from app.services.memory_research import current_adaptation
        return current_adaptation(db, owner, query, node)
    return None
