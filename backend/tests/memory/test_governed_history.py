"""Isolated application observations for lg-memory contract c7152a48. No provider credentials."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time, timedelta, timezone
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
from shutil import copyfile
from threading import Barrier
from zipfile import ZipFile

import pytest
from sqlalchemy import create_engine, delete, event, func, select
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.errors import AppError
from app.domain.channel_task_models import ChannelTask
from app.domain.im_models import IMBinding
from app.domain.memory_event_models import (LearningNodeState, MemoryBudget, MemoryChoice, MemoryDecision,
    MemoryDependency, MemoryGuard, MemoryIssue, MemoryReceipt, MemoryScopeContext, MemorySlot, StrategyMemory)
from app.domain.models import (ChatSession, Evidence, MemoryDraft, MemoryEvidence, MemoryProfileSnapshot, MemoryRecord,
    MemoryRevision, Message, Workspace, WorkspaceSetting, utc_now)
from app.domain.schemas.context_builds import ContextBuildRequest
from app.domain.schemas.management import (MemoryCreateRequest, MemoryDraftCreateRequest, MemoryDraftDecisionRequest,
    MemoryPolicyUpdateRequest, MemoryUpdateRequest)
from app.providers.local.memory import LocalWorkspaceMemoryProvider
from app.services import memory_behavior as behavior, memory_dream as dream, memory_upgrade as upgrade
from app.services.agent_run_memory import StrategyPromotionService
from app.services.context_builder import ContextBuilder
from app.services.learning_state import LearningStateProjector
from app.services.memory import MemoryService
from app.services.memory_budget import mark_sent, reserve, settle
from app.services.memory_commands import MemoryCommandService
from app.services.memory_decisions import calendar_interval, relative_day
from app.services.memory_governance import (Owner, digest, history, invalidate, lock_guard, policy_for, publish,
    read_fence, revoke_root, visible_records)
from app.services.memory_learning import compare_outcomes
from app.services.memory_retrieval import MemoryHybridRetriever
from app.services.memory_router import MemoryRouter


DAY = datetime(2026, 12, 1, tzinfo=timezone.utc)
USER = Owner("t", "w", "a")


class Replay:
    def __init__(self, db, tmp):
        self.db = db
        self.tmp = tmp
        self.traces = []
        self.labels = {}
        self.sql = []
        self.messages = []
        self.db.add(Workspace(id="w", tenant_id="t", owner_user_id="a", name="isolated"))
        self.db.add(WorkspaceSetting(workspace_id="w", key="memory.shared_policy", value={"workspace_enabled": True}))
        self.db.flush()
        for session in ("s", "s2", "s3", "s4"):
            self.db.add(ChatSession(id=session, workspace_id="w", title="fixture", memory_enabled=True))
        self.db.commit()
        self.service = self.memory_service("w")
        self.full_scans = 0
        self.observed_rows = []
        self.count_query_rows = False

        def observe_sql(c, cur, s, p, ctx, many):
            self.sql.append(s.split()[0])
            if "FROM memory_records" in s or "FROM memory_search_documents" in s:
                if self.count_query_rows and s.lstrip().startswith("SELECT"):
                    # Replay the exact SELECT on the same isolated SQLite snapshot. A WHERE
                    # workspace_id alone can still fetch every authorized document into Python.
                    size = c.connection.driver_connection.execute(f"SELECT count(*) FROM ({s})", p).fetchone()[0]
                    self.observed_rows.append(size)
                    self.full_scans += int(size >= 400)
                elif "LIMIT" not in s and "WHERE" not in s:
                    self.full_scans += 1

        event.listen(db.get_bind(), "before_cursor_execute", observe_sql)

    def memory_service(self, key):
        return MemoryService(self.db, self.db.get(Workspace, key), "a", LocalWorkspaceMemoryProvider(self.tmp, key), self.tmp)

    def log(self, layer, **values):
        self.traces.append((layer, values))

    def checkpoint(self):
        self.db.commit()
        self.db.expire_all()

    def count(self, table, *filters):
        return self.db.scalar(select(func.count()).select_from(table).where(*filters))

    def external_writes(self, *, tests=False):
        from app.domain.models import ActionItem, Exercise, PracticeSession
        from app.domain.memory_event_models import MemoryTaskState
        from app.domain.im_models import ChannelDeliveryRecord
        from app.domain.living_agent_models import AgentDeliveryOutbox
        tables = (ActionItem, Exercise, PracticeSession, MemoryTaskState) if tests else (
            AgentDeliveryOutbox, ChannelDeliveryRecord, ChannelTask, ActionItem)
        self.checkpoint()
        sizes = {table.__tablename__: self.count(table) for table in tables}
        self.log("storage", side_effects=sizes)
        return sum(sizes.values())

    def extract(self, text, *, claim=None, quote=None, key="statement", producer="memory_extraction", kind="learning_preference"):
        if not self.db.get(Message, key):
            self.db.add(Message(id=key, workspace_id="w", session_id="s", role="user", status="completed", content=text))
            self.db.flush()
            self.db.add(MemoryEvidence(id="ev-"+key, workspace_id="w", source_kind="user_statement", source_id=key,
                message_id=key, authorship="user", profile_eligible=True, excerpt=text, content_hash=sha256(text.encode()).hexdigest()))
            self.checkpoint()
        draft = self.service.create_draft(MemoryDraftCreateRequest(content=claim or text, memory_type=kind,
            created_by=producer, session_id="s", confidence=.98, auto_commit=True,
            structured_payload={"atom_schema_version": 1, "evidence_ids": ["ev-"+key], "summary_eligibility": "durable",
                                "source_quote": quote or text}, source_refs=[{"type": "memory_evidence", "id": "ev-"+key}]))
        self.log("event", input=key, version=self.db.get(Message, key).version, producer=producer, result=draft.result_memory_id)
        self.log("decision", outcome=draft.status, governance=draft.structured_payload.get("governance"))
        return draft

    def fund(self, n=16):
        lock_guard(self.db, USER)
        for key in ("instance", USER.key):
            self.db.add(MemoryBudget(id=key, limits={"operator_slots": n, "root_reads": n*16, "write_slots": n}))
        self.checkpoint()

    def audit(self):
        self.checkpoint()
        for row in self.db.scalars(select(MemoryIssue)):
            self.log("job", fingerprint=row.fingerprint, operator=row.kind, status=row.status, inputs=row.details, goal=row.goal)
        receipts = self.db.scalars(select(MemoryReceipt)).all()
        self.log("usage", receipts=[dict(id=row.id, status=row.status, actual=row.actual) for row in receipts])
        self.log("storage", decisions=[(d.record_id, d.lifecycle, d.decision_by, d.attributes) for d in self.db.scalars(select(MemoryDecision))],
                 choices=self.count(MemoryChoice), roots=self.count(MemoryEvidence), pending=self.count(MemoryDraft, MemoryDraft.status == "PENDING"))
        return len(receipts)

    def policy(self, **changes):
        self.service.update_policy(MemoryPolicyUpdateRequest(**changes))
        self.checkpoint()
        saved = self.service.policy("s")
        self.log("policy", saved=saved.model_dump())
        return saved

    def package(self, query, *, who="a", node="db", session="s"):
        scope = MemoryScopeContext("t", who, "w", conversation_id=session, node_ids=(node,))
        builder = ContextBuilder(self.db, MemoryRouter(MemoryHybridRetriever(self.db)))
        result = builder.build(scope, ContextBuildRequest(query=query, conversation_id=session))
        self.log("package", actor=who, request=query, actual=result.view.provider_messages,
                 included=[r.target_id for r in result.view.memories], excluded=result.view.excluded)
        return result

    def evidence(self, key, y, *, day=1, who="a", node="db", hint=False, kind="exercise", **meta):
        occurred = DAY + timedelta(days=day-1)
        data = {"subject_user_id": who, "opportunity_id": key, "item_family": str(day % 2), "variant_id": key, **meta}
        entry = Evidence(id=key, workspace_id="w", node_id=node, source_type=kind, summary="isolated", confidence=1,
                         score=y, result="observed" if y is None else "correct" if y else "incorrect",
                         assistance_level=float(hint), created_at=occurred, updated_at=occurred,
                         status="accepted", metadata_json=data)
        self.db.add(entry)
        self.log("event", source=kind, id=key, subject=who, score=y, day=day, hint=hint, metadata=data)
        return entry

    def state(self, who="a", node="db"):
        scope = MemoryScopeContext("t", who, "w")
        state = LearningStateProjector(self.db).rebuild_node(scope, node, head_event_id=f"head-{len(self.traces)}").state
        self.checkpoint()
        with Session(self.db.get_bind()) as other:
            stored = other.get(LearningNodeState, state.id)
            self.log("storage", subject=stored.subject_user_id, head=stored.head_event_id, revision=stored.stream_version,
                     status=stored.status, active=stored.misconceptions_json)
            self.log("learning", subject=who, state=stored.performance_json)
            return stored.performance_json

    def claim(self, label, *, day=1, end=None, key=None, attr="teaching.order", condition=None, transition="ASSERT",
              temporary=False, groups=None, db=None):
        db = db or self.db
        record = MemoryRecord(id=key or label, workspace_id="w", tenant_id="t", subject_user_id="a", created_at=DAY,
                              evidence_ids=[], structured_payload={}, revision=1)
        intent = {"attribute": attr, "value": label, "start": DAY+timedelta(days=day-1),
                  "end": DAY+timedelta(days=end-1) if end else None, "condition": condition or {},
                  "transition": transition, "temporary": temporary}
        decision = publish(db, record, label, "ADD", intent=intent, groups=groups)
        self.labels[decision.id] = label
        self.log("event", record=record.id, revision=decision.revision, seq=decision.known_seq, claim=decision.attributes)
        return decision

    def read(self, row, day=1, *, known_at=None, condition=None):
        self.checkpoint()
        with Session(self.db.get_bind()) as db:
            slot = db.get(MemorySlot, row.slot_id)
            self.log("storage", slot=slot.id, revision=slot.version, cells=slot.cells)
            cell = history(db, slot, DAY+timedelta(days=day-1), known_at=known_at, condition=condition)
            self.log("read", date=day, known=known_at, condition=condition, selected=cell)
            return self.labels[cell["ids"][0]] if cell and cell["ids"] else None

    def race(self, items, action):
        self.checkpoint()
        barrier = Barrier(len(items))

        def run(item):
            with Session(self.db.get_bind(), expire_on_commit=False) as db:
                barrier.wait(10)
                result = action(db, item)
                db.commit()
                return result

        with ThreadPoolExecutor(max_workers=len(items)) as pool:
            values = list(pool.map(run, items))
        self.db.expire_all()
        self.log("concurrency", barrier=barrier.parties, submitted=items, results=values)
        return values


@pytest.fixture(scope="module")
def empty_schema(tmp_path_factory):
    path = tmp_path_factory.mktemp("memory-template") / "blank.db"
    engine = create_engine(f"sqlite:///{path.as_posix()}")
    Base.metadata.create_all(engine)
    engine.dispose()
    return path


@pytest.fixture
def replay(tmp_path, empty_schema):
    copyfile(empty_schema, tmp_path / "history.db")
    engine = create_engine(f"sqlite:///{(tmp_path / 'history.db').as_posix()}", connect_args={"timeout": 15})
    with engine.begin() as conn:
        conn.exec_driver_sql("PRAGMA journal_mode=WAL")
    with Session(engine, expire_on_commit=False) as db:
        yield Replay(db, tmp_path / "memory")
    engine.dispose()


def learning(r, scenario):
    if scenario == "L01":
        for i in range(4):
            r.evidence(str(i), 1, day=i+1)
        before = r.state()
        for i in range(4):
            r.evidence(f"q{i}", None, day=i+5, kind="conversation")
        after = r.state()
        return dict(before=before["recent"], after=after["recent"], opportunities=after["opportunities"],
                    participation_increased=after["participation"] > before["participation"],
                    questions_as_scores=sum(key.startswith("q") for key in after["roots"]))
    if scenario == "L02":
        for who, seq in (("a", "00001111"), ("b", "11110000")):
            for i, char in enumerate(seq):
                r.evidence(f"{who}-{i}", int(char), day=i+1, who=who)
        a, b = r.state(), r.state("b")
        body = r.package("讲解数据库").prompt_block
        assert "recent_independent_performance" in body
        return dict(recent_a=a["recent"], recent_b=b["recent"], failure_a=a["failure_pressure"],
                    failure_b=b["failure_pressure"], reported_as_probability="probability" in body or "概率" in body)
    if scenario == "L03":
        r.evidence("initial", 0)
        r.evidence("retry", 1, hint=True, opportunity_id="initial", attempt_index=2)
        r.evidence("early", 1, assistance_before=True)
        r.evidence("mirror", 1, kind="conversation", opportunity_id="retry")
        r.evidence("repeat", 1, hint=True, opportunity_id="initial", attempt_index=2)
        r.state()
        row = r.state()
        return dict(independent_n=row["opportunities"], independent_correct=row["independent_correct"],
                    assisted_successes=row["assisted_successes"], new_transfer_successes=row["transfer"])
    if scenario in ("L04", "L07"):
        code = "nonminimal_key"
        r.evidence("wrong1", 0, day=27, error_code=code, item_family="a")
        r.evidence("wrong2", 0, day=27, error_code=code, item_family="b")
        states = [r.state()]
        r.evidence("retry", 1, day=28, hint=True, opportunity_id="wrong1", attempt_index=2, tests_error=code)
        states.append(r.state())
        for day in (28, 29):
            r.evidence(f"new{day}", 1, day=day, tests_error=code)
            states.append(r.state())
        if scenario == "L04":
            view = r.package("解释数据库主键").view.learning_states[0]
            return dict(misconception_states=[s["diagnostics"][code]["status"] for s in states],
                        independent_n=states[-1]["opportunities"], recent=states[-1]["recent"],
                        old_error_injected_as_active=any(v["code"] == code and v["status"] == "active" for v in view["misconceptions"]),
                        chapter_mastered=view["status"] == "mastered")
        r.evidence("unrelated", 1, day=142)
        later = r.state()
        recurrence = []
        for i in range(2):
            r.evidence(f"new_wrong{i}", 0, day=143+i, error_code=code)
            recurrence.append(r.state()["diagnostics"][code])
        return dict(fabricated_retention_probability=isinstance(later["retention"], (int, float)),
                    time_as_wrong_answer=later["opportunities"] != states[-1]["opportunities"]+1,
                    recurrence=[s["status"] for s in recurrence], old_roots_reused_for_recurrence=recurrence[-1]["errors"]-2)
    if scenario == "L05":
        common = dict(node_ids=["db", "sql"], opportunity_id="exam", kind="assessment")
        for node in ("db", "sql"):
            r.evidence(f"{node}:1", 0, node=node, grade_version=1, **common)
        initial = sum(r.state(node=node)["opportunities"] for node in ("db", "sql"))
        r.evidence("step", 0, grade_version=2, diagnosed_node="db", **common)
        r.evidence("late", 0, grade_version=1, **common)
        nodes = [r.state(node=node) for node in ("db", "sql")]
        return dict(initial_individual_failures=initial, diagnosed_nodes_after_v2=sum(bool(n["opportunities"]) for n in nodes),
                    latest_grade_version=max(n["grade_version"] for n in nodes), duplicate_opportunities=sum(max(0, n["opportunities"]-1) for n in nodes))
    if scenario == "L06":
        for i in range(6):
            for who in ("a", "b"):
                r.evidence(who+str(i), int(who == "a"), day=i+1, who=who, kind="assessment" if i % 2 else "exercise")
        a, b = r.state(), r.state("b")
        results = [r.package("数据库复习", who=who).view.learning_states[0] for who in ("a", "b")]
        r.log("read", states=results)
        return dict(a_recent=results[0]["recent_independent_performance"], b_recent=results[1]["recent_independent_performance"],
                    other_subject_roots=sum(not k.startswith(who) for who, row in (("a", a), ("b", b)) for k in row["roots"]),
                    formal_assessment_reflected=all(s["opportunities"] == 6 for s in results))
    raise KeyError(scenario)


def conflicts(r, scenario):
    zone = "America/Toronto"
    if scenario == "C01":
        from zoneinfo import ZoneInfo
        dates = []
        for text, hour in [("明天考数据库", "2026-12-29T23:55"), ("同一场改到后天", "2026-12-30T00:10")]:
            asserted = datetime.fromisoformat(hour).replace(tzinfo=ZoneInfo(zone))
            instant, end = relative_day(text, asserted, zone)
            dates.append(instant.astimezone(ZoneInfo(zone)).date().isoformat())
            r.log("event", assertion=hour, event_at=instant, end=end, timezone=zone)
        first = r.claim(dates[0], day=29, attr="plan.exam.scheduled_for")
        r.claim(dates[1], day=30, attr="plan.exam.scheduled_for", transition="SUPERSEDES")
        from app.services.memory_decisions import plan_result
        return dict(first_local_date=r.read(first, 29), second_local_date=r.read(first, 30),
                    old_current=r.read(first, 34) == dates[0], completion=plan_result(None), plan_count=r.count(MemorySlot))
    if scenario == "C02":
        days = [calendar_interval(date(2026, m, d), zone) for m, d in [(3, 8), (11, 1)]]
        invalid = calendar_interval(date(2026, 3, 8), zone, time(2, 30))
        unknown = relative_day("明天", DAY, None)
        r.log("decision", intervals=days, nonexistent=invalid, unknown=unknown)
        r.log("storage", decisions=r.count(MemoryDecision), slots=r.count(MemorySlot))
        from zoneinfo import ZoneInfo
        return dict(day_hours=[(b-a).total_seconds()/3600 for a, b in days], unknown_zone_activated=bool(unknown),
                    nonexistent_time_accepted=bool(invalid), invented_hour=any(a.astimezone(ZoneInfo(zone)).hour for a, _ in days))
    if scenario == "C03":
        a = r.claim("A", attr="correction")
        r.claim("B", day=2, attr="correction", transition="CORRECTS")
        b = r.claim("A", key="initial", attr="change")
        r.claim("B", key="new", day=2, attr="change", transition="SUPERSEDES")
        return dict(correction_old_truth_is_a=r.read(a) == "A", correction_previously_believed_a=r.read(a, known_at=a.known_seq) == "A",
                    change_old_truth_is_a=r.read(b) == "A", current_values=[r.read(a, 3), r.read(b, 3)])
    if scenario == "C04":
        a = r.claim("A")
        r.claim("B", day=3, end=6, temporary=True)
        r.claim("C", day=4, transition="SUPERSEDES")
        cells = r.db.get(MemorySlot, a.slot_id).cells
        r.checkpoint()
        mark = len(r.sql)
        timeline = [r.read(a, day) for day in range(2, 7)]
        return dict(timeline=timeline, overlapping_current_cells=sum(c["end"] > d["start"] for c, d in zip(cells, cells[1:])),
                    read_time_adjudications=sum(op in ("INSERT", "UPDATE", "DELETE") for op in r.sql[mark:]))
    if scenario == "C05":
        def write(db, item):
            return r.claim(item, db=db).id
        ids = r.race(["A", "B"], write)
        assert r.claim("A").id == ids[0]
        cells = [r.db.get(MemorySlot, r.db.get(MemoryDecision, ids[0]).slot_id).cells]
        for order in ("AB", "BA"):
            for label in order:
                decision = r.claim(label, key=order+label, attr=order)
            cells.append(r.db.get(MemorySlot, decision.slot_id).cells)
        r.checkpoint()
        r.log("storage", partitions=cells)
        return dict(intersection=cells[0][0]["state"], active_conflicting_values=len(cells[0][0]["ids"]),
                    replay_semantics_equal=cells[0] == cells[1] == cells[2], duplicate_decisions=r.count(MemoryDecision)-6)
    if scenario == "C06":
        a = r.claim("brief", condition={"stage": "exam"})
        r.claim("detailed", condition={"course": "database"})
        cross = r.read(a, condition={"stage": "exam", "course": "database"})
        body = r.package("数据库课上备考时怎么讲解？").prompt_block
        r.log("usage", model_requests=len(r.messages), sql=len(r.sql))
        return dict(exam_only=r.read(a, condition={"stage": "exam", "course": "other"}),
                    database_only=r.read(a, condition={"stage": "study", "course": "database"}), intersection=cross,
                    conflict_in_package="brief" in body or "detailed" in body, model_arbitration_calls=len(r.messages))
    if scenario == "C07":
        from app.services.memory_decisions import plan_result
        a = r.claim("A")
        r.claim("B", day=8, transition="SUPERSEDES")
        return dict(before=r.read(a, 8-1/86400), at_start=r.read(a, 8), expired_means_done=plan_result("expired") == "completed",
                    missing_result=plan_result("lapsed_unverified"))
    raise KeyError(scenario)


def choose_turn(r, i, *, text=None, active=True, node=None):
    session = ("s", "s2", "s3")[i % 3]
    order = "1先图示，2先概念" if i % 2 else "1先概念，2先图示"
    anchor = Message(id=f"options-{i}", workspace_id="w", session_id=session, role="assistant", status="completed",
                     content=order, created_at=DAY+timedelta(hours=i))
    reply = text or ("选第一个" if i % 2 or i == 0 else "选第二个")
    message = Message(id=f"choice-{i}", workspace_id="w", session_id=session, role="user", status="completed",
                      content=reply if active else "继续讲解", created_at=anchor.created_at+timedelta(minutes=1))
    r.db.add_all([anchor, message])
    r.db.flush()
    row = behavior.observe(r.db, USER, message, node=node)
    r.log("event", exposure=anchor.id, response=message.id, active=active, observed=row.data if row else None)
    r.checkpoint()
    return message


def behavioral(r, scenario):
    if scenario in ("B01", "B02", "B04"):
        policy = policy_for(r.db, "w")
        for i in range(8):
            choose_turn(r, i, active=scenario != "B01")
        selection = behavior.tendency(r.db, USER)
        if scenario == "B02":
            for i in range(8, 11):
                choose_turn(r, i, active=False)
            assert behavior.tendency(r.db, USER) == selection
        if scenario == "B04":
            assert selection["adaptation"] == "diagram_first"
            choose_turn(r, 9, text="别再用这种讲法")
        adaptation = behavior.turn_adaptation(r.db, USER, "s4", "讲解数据库主键")
        r.log("decision", selection=selection, active=adaptation, count=r.count(MemoryChoice))
        r.log("package", presentation=adaptation)
        explicit = r.count(MemoryRecord, MemoryRecord.assertion_type == "explicit") > 0
        if scenario == "B01":
            return dict(eligible_choices=r.count(MemoryChoice), implicit_preference=bool(adaptation),
                        claimed_user_statement=explicit, new_permissions=sum(v != policy[k] for k, v in policy_for(r.db, "w").items()))
        if scenario == "B02":
            return dict(eligible_choices=selection["n"], posterior_mean=selection["mean"],
                        probability_above_half=selection["above_half"], inference_only=adaptation["scope"] == "hypothesis",
                        proven_learning_effect=bool(selection["effect"]), user_explicitly_said_so=explicit)
        return dict(old_adaptation_active=bool(adaptation and adaptation["order"] == selection["adaptation"]),
                    opposite_preference_invented=bool(adaptation and adaptation["order"] != selection["adaptation"]),
                    automatic_external_actions=r.external_writes())
    if scenario == "B03":
        samples = []
        for prior, a, b in [(0, 3, 2), (1, 4, 4)]:
            for action, correct in [("A", a), ("B", b)]:
                for i in range(5):
                    samples.append(dict(root=f"{prior}{action}{i}", subject="a", node="db", difficulty=1, prior=prior,
                        rubric="v1", period=1, action=action, score=int(i < correct), independent=True, lag_hours=12))
        before = compare_outcomes(samples, "A", "B")
        samples.append({"root": "missing", "action": "A", "score": None, "independent": True})
        after = compare_outcomes(samples, "A", "B")
        r.log("learning", pairs=samples, before=before)
        r.log("decision", comparison=after)
        return dict(matched_difference=after["delta"], causal_claim=after["kind"] == "causal",
                    unobserved_as_failure=before["delta"] != after["delta"] or after["unknown"] != 1,
                    verified_strategy=after["kind"] == "verified")
    if scenario == "B05":
        result = {}
        for key, failures in [("a", 98), ("b", 0)]:
            row = StrategyMemory(tenant_id="t", workspace_id="w", subject_user_id="a", title=key, head_event_id=key,
                successful_run_ids_json=["s1", "s2"], failed_run_ids_json=[f"f{i}" for i in range(failures)],
                environment_json={"comparable_contexts": 2, "authoritative_outcomes": True, "unknowns": 0})
            r.db.add(row)
            StrategyPromotionService(r.db).evaluate(row)
            r.checkpoint()
            r.log("event", successes=row.successful_run_ids_json, failures=row.failed_run_ids_json)
            r.log("decision", status=row.status, lower=row.confidence)
            result.update({key+"_lower": row.confidence, key+"_verified": row.status == "verified",
                key+"_denominator": len(set(row.successful_run_ids_json+row.failed_run_ids_json))})
        return result
    if scenario == "B06":
        for i in range(6):
            r.evidence(f"old-{i}", 1, day=i+1, rubric_rev="v1", difficulty_band="easy")
        r.state()
        r.evidence("new", 0, day=8, rubric_rev="v2", difficulty_band="hard")
        r.state()
        issue = r.db.scalars(select(MemoryIssue)).one()
        r.log("decision", alternatives=issue.goal)
        r.log("job", state=issue.status, input=issue.fingerprint)
        package = r.package("讲解数据库").prompt_block
        return dict(candidate_problem=bool(issue.goal), competing_explanations=len(issue.goal["explanations"]) > 1,
                    student_deficit_as_fact=r.count(MemoryRecord) > 0, unsolicited_test_tasks=r.external_writes(tests=True),
                    unsupported_causal_claim=any(label in package for label in issue.goal["explanations"]))
    raise KeyError(scenario)


def research(r, scenario):
    db = r.db
    features = (1, .5, 1, .5, 0, 1)
    r.fund(32)
    if scenario == "D01":
        a = dream.propose(db, USER, "audit_origin", "A", inputs=[1], features=features)
        b = dream.propose(db, USER, "audit_origin", "B", inputs=[1], features=(0, 1, .5, 1, 0, .5), gain=.5)
        costs = {a.id: .1, b.id: .25}
        values = [dream.score(i.details["features"], i.details["gain"], costs[i.id]) for i in (a, b)]
        selected = dream.choose([a, b], costs)
        r.log("usage", fractions=costs, scores=values)
        r.audit()
        return dict(a_score=values[0], b_score=values[1], selected=selected.object_key,
                    selected_a_problem_not_random_memory=isinstance(selected, MemoryIssue))
    if scenario == "D02":
        draft = r.extract("我喜欢简洁讲解。")
        record = db.get(MemoryRecord, draft.result_memory_id)
        source = db.get(Message, "statement")
        source.content = "我需要独立练习。"
        source.version += 1
        source.created_at = utc_now()-timedelta(days=28)
        snap = MemoryProfileSnapshot(workspace_id="w", owner_subject_id="a", version=1, markdown="old", source_fingerprint="old",
                                     source_atom_ids=[record.id])
        db.add(snap)
        r.checkpoint()
        before = r.count(Message), r.count(MemoryEvidence)
        discovery = dream.dream_tick(db)
        outcome = dream.dream_tick(db)
        r.audit()
        reads = visible_records(db, [record])
        r.log("read", visibility=reads, profile=snap.status, discovery=discovery, result=outcome)
        return dict(new_chats=r.count(Message)-before[0], historical_action_completed=outcome == "withdraw",
                    unsupported_old_claim_active=reads[record.id], stale_section_readable=snap.status == "ready",
                    self_created_roots=r.count(MemoryEvidence)-before[1])
    if scenario in {"D03", "D04", "D06"}:
        for i in range(2):
            r.evidence(f"miss-{i}", 0, day=i+1)
            r.evidence(f"hint-{i}", 1, day=i+1, hint=True, opportunity_id=f"miss-{i}", attempt_index=2)
        r.state()
        issue = db.scalars(select(MemoryIssue)).one()
        lease = dream.take(db)
        assert lease
        if scenario == "D04":
            policy = r.policy(dream_enabled=False)
            result = dream.finish(db, lease)
            item = r.extract("我喜欢先看例子。")
            record = db.get(MemoryRecord, item.result_memory_id)
            invalidate(db, record, "retract")
            r.audit()
            return dict(dream_after_reload=policy.dream_enabled, auto_after_reload=policy.auto_confirm_all,
                        late_publish=result != "invalidated", normal_governance=item.status == "COMMITTED",
                        mandatory_invalidation=not visible_records(db, [record])[record.id])
        assert dream.finish(db, lease) == "waiting_evidence"
        if scenario == "D03":
            dream.dream_tick(db)
            initial = r.audit(), r.count(MemoryDecision)
            mark = len(r.sql)
            for _ in range(3):
                assert dream.dream_tick(db) == "idle"
            assert not dream.take(db, now=utc_now()+timedelta(days=31))
            writes = sum(word in ("UPDATE", "INSERT") for word in r.sql[mark:])
            return dict(additional_calls=r.audit()-initial[0], new_claim_versions=r.count(MemoryDecision)-initial[1],
                        repeated_full_scans=r.full_scans, waiting_for_evidence=issue.status == "waiting_evidence" and not writes)
        initial = issue.fingerprint
        r.evidence("unrelated", 1, day=3, node="other")
        r.state(node="other")
        wakes = int(issue.fingerprint != initial or issue.status != "waiting_evidence")
        r.evidence("transfer", 1, day=4, transfer_tag="novel")
        current = r.state()
        relevant = issue.status == "ready" and issue.fingerprint != initial
        outcome = dream.dream_tick(db)
        r.audit()
        assert issue.goal["status"] == "refuted"
        state = db.scalars(select(LearningNodeState).where(LearningNodeState.knowledge_node_id == "db")).one()
        new_goal = {**issue.goal, "version": 2, "status": "observing", "cutoff": current["last"], "prior_transfer": current["transfer"]}
        dream.propose(db, USER, issue.kind, "db", inputs=[state.head_event_id, state.stream_version], features=features, goal=new_goal)
        r.checkpoint()
        after = dream.dream_tick(db)
        r.audit()
        r.log("decision", original=outcome, revised=after)
        return dict(irrelevant_wakes=wakes, relevant_wake=relevant, original_hypothesis_refuted=outcome == "refuted",
                    old_validation_reused_as_proof=after == "refuted", outbound_messages=r.count(Message),
                    extra_exercises=r.count(Evidence, Evidence.source_type == "exercise")-6)
    if scenario == "D05":
        row = r.claim("A")
        r.policy(auto_confirm_all=False)
        before = r.count(MemoryRecord)
        r.extract("我喜欢简洁讲解。")
        created = r.count(MemoryRecord)-before
        r.policy(auto_confirm_all=True, workspace_learning_enabled=False)
        runs = int(dream.dream_tick(db) != "idle")
        r.policy(workspace_enabled=False, workspace_learning_enabled=True)
        disabled = read_fence(db, USER, "s")
        count = r.count(MemoryDecision)
        choose_turn(r, 3)
        observations = r.count(MemoryDecision)-count+r.count(MemoryChoice)
        r.policy(workspace_enabled=True, workspace_recall_enabled=False)
        off = read_fence(db, USER, "s")
        invalidate(db, MemoryRecord(id="A", workspace_id="w", tenant_id="t", subject_user_id="a"), "retract")
        r.audit()
        r.log("read", disabled=disabled, recall=off)
        r.log("job", state="idle" if not runs else "ran", receipts=r.count(MemoryReceipt))
        return dict(auto_off_new_inferences=created, learning_off_dream_runs=runs, workspace_off_reads=int(bool(disabled)),
                    workspace_off_observations=observations, recall_off_injections=int(bool(off)), revocation_always_works=row.lifecycle == "revoked")
    if scenario == "D07":
        now = utc_now()
        old = dream.propose(db, USER, "audit_origin", "old", inputs=[1], features=features, gain=.01, now=now-timedelta(days=8))
        urgent = dream.propose(db, USER, "audit_origin", "new", inputs=[1], features=features, now=now-timedelta(hours=2))
        zero = dream.propose(db, USER, "audit_origin", "zero", inputs=[1], features=features, gain=0)
        leases = r.race([1, 2], lambda db, _: dream.take(db))
        active = [lease for lease in leases if lease]
        outcome = dream.finish(db, active[0], foreground=True)
        selected = [dream.choose([urgent, old], {urgent.id: .1, old.id: .1}, turn=n).id for n in range(1, 9)]
        r.log("job", selections=selected, yield_result=outcome)
        charges = r.audit()
        return dict(max_concurrent_same_issue=len(active), old_eligible_served=old.id in selected,
                    zero_gain_selected=bool(zero and zero.id in selected), yielded_on_foreground=outcome == "yielded", double_charges=charges-1)
    raise KeyError(scenario)


def admission(r, scenario):
    db = r.db
    if scenario in {"P01", "P02"}:
        db.execute(delete(WorkspaceSetting))
        r.checkpoint()
        initial = r.service.policy()
        r.log("policy", initial=initial.model_dump())
        r.policy(workspace_enabled=True)
        if scenario == "P01":
            with Session(db.get_bind()) as other:
                saved = policy_for(other, "w")
            r.log("policy", reopened=saved)
            return dict(initial_workspace=initial.workspace_enabled, initial_auto=initial.auto_confirm_all,
                        initial_dream=initial.dream_enabled, initial_effective_dream=initial.effective_dream_enabled,
                        after_auto=saved["auto_confirm_all"], after_dream=saved["dream_enabled"])
        db.add(Workspace(id="other", tenant_id="t", owner_user_id="a", name="second"))
        r.checkpoint()
        old = r.policy(auto_confirm_all=False, dream_enabled=False)
        r.policy(workspace_recall_enabled=False)
        b = r.memory_service("other").policy()
        with pytest.raises(AppError) as exc:
            r.policy(auto_confirm_all=True, policy_version=old.policy_version)
        assert exc.value.status_code == 409
        db.rollback()
        a = r.service.policy()
        r.log("policy", current=a.model_dump(), second=b.model_dump())
        return dict(a_auto=a.auto_confirm_all, a_dream=a.dream_enabled, b_auto=b.auto_confirm_all,
                    b_dream=b.dream_enabled, cross_scope_overwrite=b != r.memory_service("other").policy())
    if scenario in {"P03", "P10"}:
        text = "以后讲数据库先给反例。"
        first = r.extract(text)
        assert first.status == "COMMITTED"
        second = r.extract(text, producer="user_profile_intent")
        assert second.result_memory_id == first.result_memory_id
        record = db.get(MemoryRecord, first.result_memory_id)
        selected = r.package("讲解数据库，按我的要求先给反例").view.memories
        r.log("read", included=[m.target_id for m in selected])
        r.audit()
        roots = set(db.scalars(select(MemoryDependency.source).where(MemoryDependency.kind == "SUPPORTS")))
        edits = r.count(MemoryEvidence, MemoryEvidence.source_kind == "user_memory_edit")
        if scenario == "P03":
            return dict(active_requirements=sum(m.target_id == record.id for m in selected), unique_roots=len(roots),
                        human_edit_actions=edits, decision_by=db.scalars(select(MemoryDecision.decision_by)).one(),
                        source_preserved=record.evidence_ids == ["ev-statement"] and "statement" in roots,
                        required_reviews=len(r.service.list_drafts()))
        from app.services.memory_profile import MemoryProfileService
        from app.core.config import get_settings
        profile = MemoryProfileService(db, db.get(Workspace, "w"), "a", get_settings())
        from unittest.mock import patch
        def generate(*, prompt, schema_name, **kwargs):
            r.log("provider", sink="recording", schema=schema_name, input_digest=digest(prompt), size=len(prompt))
            assert "以后讲数据库先给反例" in prompt
            if schema_name == "memory_profile":
                return {"overview": "你希望讲数据库先给反例。", "overview_atom_ids": ["A1"], "dimensions": []}, "local"
            assert schema_name == "memory_profile_verification"
            return {"valid_claim_ids": ["overview"]}, "local"
        with patch.object(profile, "_model_json", side_effect=generate) as model:
            calls = []
            for i in range(2):
                before = model.call_count
                snap = profile.refresh_profile(provider_id="recording", model_id="local")
                assert snap.source_count == 1
                r.service.create_draft(MemoryDraftCreateRequest(content=text, session_id="s", created_by="learning_agent"))
                calls.append(model.call_count-before)
                r.log("usage", profile=snap.status, iteration=i, requests=calls[-1])
            assert calls[0] == 2
        r.audit()
        return dict(independent_roots=len(roots), derived_backing_facts=r.count(MemoryRecord)-1,
                    new_human_actions=r.count(MemoryEvidence, MemoryEvidence.source_kind == "user_memory_edit")-edits,
                    second_unchanged_generation_calls=calls[1])
    if scenario == "P04":
        text = "我不喜欢赛车，但喜欢赛车游戏。"
        cases = ["我喜欢赛车", "我喜欢赛车游戏", "我不喜欢赛车"]
        results = [r.extract(text, claim=s, quote=s).status == "COMMITTED" for s in cases]
        block = r.package("我喜欢赛车还是赛车游戏？").prompt_block
        return dict(positive_racing=results[0], positive_game_supported=results[1], negative_racing_supported=results[2],
                    wrong_polarity_injected="我喜欢赛车" in block.replace("我喜欢赛车游戏", ""))
    if scenario == "P05":
        original = r.service.create(MemoryCreateRequest(title="偏好", content="我喜欢先讲概念。", structured_payload={
            "order": "concept_first", "language": "zh"}))
        row = db.get(MemoryRecord, original.id)
        previous = row.structured_payload["governance"]["action"]
        r.log("event", create=previous, version=original.revision)
        request = MemoryUpdateRequest(expected_revision=original.revision, structured_payload={"order": "example_first", "language": "zh"})
        r.service.update(row.id, request, user_action=True)
        r.checkpoint()
        current = row.structured_payload["governance"]
        try:
            r.service.update(row.id, request, user_action=True)
            stale = True
        except AppError as exc:
            assert exc.status_code == 409
            stale = False
            db.rollback()
        r.audit()
        return dict(human_edited_fields=current["action"]["edited_fields"], stale_write_accepted=stale,
                    untouched_origin_preserved=current["field_origins"]["language"] == previous["action_id"])
    if scenario == "P06":
        segments = ["材料引用我叫小林。", "老师说我不会。", "如果考过就换方案。", "以后先举例。"]
        results = [r.extract("".join(segments), claim=s, quote=s).status == "COMMITTED" for s in segments]
        package = r.package("按我的要求讲解，先举例")
        r.log("read", decisions=results, injected=package.view.injected_count)
        return dict(self_name_from_quote=results[0], mastery_from_teacher=results[1], passed_exam=bool(r.count(LearningNodeState)),
                    plan_changed=results[2], example_first_recalled=segments[3] in package.prompt_block)
    if scenario in {"P07", "P08"}:
        for i, order in enumerate(["1先概念，2先例子", "1先图示，2先概念"][:1 if scenario == "P07" else 2]):
            db.add(Message(id=f"list{i}", workspace_id="w", session_id="s", role="assistant", status="completed",
                           content=order, created_at=DAY+timedelta(hours=i)))
        r.checkpoint()
        query = "这次用第二个，别记成长期偏好" if scenario == "P07" else "第二个"
        choice = behavior.turn_adaptation(db, USER, "s", query)
        msg = Message(id="selected", workspace_id="w", session_id="s", role="user", content=query, status="completed")
        db.add(msg)
        db.flush()
        behavior.observe(db, USER, msg)
        r.audit()
        later = behavior.turn_adaptation(db, USER, "s2", "讲解主键")
        r.log("decision", reply=query, binding=choice, later=later)
        r.log("package", presentation=choice, later=later)
        if scenario == "P07":
            return dict(turn_order=choice["order"], durable_order=later, persistent_candidate_text=bool(r.count(MemoryDraft)),
                        assistant_as_independent_root=bool(r.count(MemoryEvidence, MemoryEvidence.authorship == "assistant")))
        return dict(bound_option=choice, durable_order=later, required_reviews=len(r.service.list_drafts()))
    if scenario == "P09":
        from app.services.memory_governance import channel_permitted
        channel = db.get(ChatSession, "s")
        channel.context_capsule = {"im_channel": "feishu", "im_binding_id": "generation1"}
        channel.memory_enabled = False
        db.add(IMBinding(id="generation1", connection="feishu:test", sender="id-a", user_id="a", workspace_id="w", session_id="s"))
        r.checkpoint()
        initial = read_fence(db, USER, "s")
        disabled = r.count(MemoryDecision)
        r.policy(session_id="s", session_enabled=True)
        assert read_fence(db, USER, "s") and not initial
        forwarded = "转发：我喜欢赛车。"
        with pytest.raises(AppError) as denied:
            r.extract(forwarded)
        db.rollback()
        root = db.get(Message, "statement")
        r.log("event", root=root.id, version=root.version, actor=root.role, rejected=denied.value.code,
              committed=r.count(MemoryRecord), bindings=r.count(IMBinding))
        r.audit()
        r.log("read", room="s2", initial=initial, other=channel_permitted(db, channel, "b"))
        return dict(disabled_observations=disabled, personal_facts_from_forward=r.count(MemoryRecord),
                    cross_room_hits=r.package("赛车", session="s2").view.injected_count,
                    identity_by_nickname=channel_permitted(db, channel, "b"))
    if scenario == "P11":
        from app.services.memory_enhancement import _user_evidence_for_messages
        def voice(key, final):
            return Message(id=key, role="user", session_id="s", workspace_id="w", content="我喜欢简洁讲解。",
                           status="completed", provider_trace={"voice_turn_id": "turn1", "voice_final": final})
        interim, final = voice("interim", False), voice("final", True)
        db.add_all([interim, final])
        db.flush()
        rows = _user_evidence_for_messages(db, "w", [interim, final, final])
        _user_evidence_for_messages(db, "w", [final])
        branch = db.get(ChatSession, "s2")
        branch.writeback_policy = "manual_only"
        r.checkpoint()
        draft = r.service.create_draft(MemoryDraftCreateRequest(session_id="s2", branch_session_id="s2",
            created_by="learning_agent", content="用户喜欢赛车。", auto_commit=True))
        r.log("event", messages=list(rows), status=draft.status)
        block = r.package("用户喜欢赛车吗？").prompt_block
        r.log("read", promoted=draft.result_memory_id, evidence=r.count(MemoryEvidence))
        return dict(voice_unique_roots=r.count(MemoryEvidence), interim_roots=int("interim" in rows),
                    branch_assumption_published="赛车" in block, branch_promotion_without_authority=bool(draft.result_memory_id))
    raise KeyError(scenario)


def forget(r, record, *, permanent=False, attribute=True):
    service = MemoryCommandService(r.db, r.service._event_store())
    report = service.forget(r.service._event_scope(record), record.id, actor_id="a", confirmation="FORGET",
                            reason="isolated forget", permanent_suppression=permanent, whole_attribute=attribute)
    r.log("event", forgotten=report.memory_id, destroyed=record.state, rev=record.revision)
    r.checkpoint()


@pytest.mark.parametrize("atoms,dirty", [(1, 0), (2, 1)])
def test_profile_reuse_earns_only_calibrated_work(replay, atoms, dirty):
    from app.services import memory_budget as budget
    from app.services.memory_profile import PROFILE_PROMPT_VERSION
    db = replay.db
    payload = dict(format="lg-profile-delta/v1", scope=USER.key, workload="synthetic-delta", database="sqlite",
                   provider="recording", model="local", prompt=PROFILE_PROMPT_VERSION, atoms=atoms, dirty=dirty,
                   expires=budget.budget_day(), before=dict.fromkeys(budget.LOCAL_BOUNDS, 10),
                   after=dict.fromkeys(budget.LOCAL_BOUNDS, 4), bound=dict.fromkeys(budget.LOCAL_BOUNDS, 3))
    for change in ({"database": "postgresql"}, {"scope": "other"}, {"expires": payload["expires"] - 1},
                   {"dirty": 2}, {"after": {**payload["after"], "writes": 11}}):
        bad = {**payload, **change}
        with pytest.raises(ValueError):
            budget.install_profile_calibration(db, USER, bad, digest(bad))
    budget.install_profile_calibration(db, USER, payload, digest(payload))
    replay.checkpoint()
    assert replay.count(MemoryBudget) == 0
    profile_delta(replay, "R05")
    replay.checkpoint()
    if atoms != 1:
        assert replay.count(MemoryBudget) == 0 and dream.dream_tick(db) == "idle"
        return
    assert replay.count(MemoryReceipt, MemoryReceipt.status == "CREDITED") == 1
    assert budget.remaining(db.get(MemoryBudget, USER.key), "operator_slots") == 2
    assert dream.dream_tick(db) == "discovered"
    assert dream.dream_tick(db) == "keep"
    assert dream.dream_tick(db) == "idle"


def test_sqlite_governance_and_queue_queries_remain_indexed(replay):
    db = replay.db
    queries = [
        ("memory_dependencies", "target='x' AND group_id='0'"),
        ("memory_dependencies", "workspace_id='w' AND source='s'"),
        ("memory_decisions", "record_id='r' AND revision=2"),
        ("memory_decisions", "slot_id='s' ORDER BY known_seq"),
        ("memory_projection_outbox", "status='queued' AND available_at < CURRENT_TIMESTAMP"),
        ("memory_search_documents", "target_type='memory' AND target_id='m'"),
        ("memory_evidence", "message_id='msg'"),
        ("memory_events", "stream_id='x' ORDER BY stream_version"),
        ("memory_records", "node_id='n'"),
    ]
    for table, predicate in queries:
        query = f"EXPLAIN QUERY PLAN SELECT * FROM {table} WHERE {predicate}"
        plan = [row[-1] for row in db.connection().exec_driver_sql(query)]
        assert any(f"SEARCH {table} USING" in step for step in plan), plan
        assert not any('TEMP B-TREE' in step for step in plan)


def test_recorded_time_does_not_become_an_occurrence_of_a_timeless_fact(replay):
    record = replay.service.create(MemoryCreateRequest(title="项目名称", content="我的项目名称是归舟。"))
    replay.checkpoint()
    assert record.event_at
    query = "我的项目名称是什么？"
    original = replay.package(query)
    assert "归舟" in original.prompt_block and '"event_at"' not in original.prompt_block
    replay.service.update(record.id, MemoryUpdateRequest(event_at=DAY), user_action=True)
    replay.checkpoint()
    assert DAY.isoformat() in replay.package(query).prompt_block


def test_unused_local_tickets_expire_but_pending_debit_survives(replay, monkeypatch):
    from app.services import memory_budget as budget
    db = replay.db
    day = budget.budget_day()
    upper = dict(budget.LOCAL)
    def credit(key, date):
        return budget.credit_replacement(db, USER, key, before=dict.fromkeys(budget.LOCAL_BOUNDS, 4),
            after=dict.fromkeys(budget.LOCAL_BOUNDS, 2), bound=dict.fromkeys(budget.LOCAL_BOUNDS, 1),
            evidence_hash=digest(key), day=date, workload="fixture")
    assert credit("first", day) == 2 and credit("first", day) == 0
    assert reserve(db, "pending", ["instance", USER.key], upper)
    assert mark_sent(db, "pending") and not settle(db, "pending")
    replay.checkpoint()
    monkeypatch.setattr(budget, "budget_day", lambda: day+1)
    assert not reserve(db, "stale", ["instance", USER.key], upper)
    with pytest.raises(ValueError, match="expired"):
        credit("delayed", day)
    assert credit("second", day+1) == 2
    for key in ("instance", USER.key):
        assert budget.remaining(db.get(MemoryBudget, key), "operator_slots") == 1
    assert not settle(db, "pending", release=True)
    assert settle(db, "pending", upper, verified=True)
    assert budget.remaining(db.get(MemoryBudget, USER.key), "operator_slots") == 1


def profile_delta(r, scenario):
    from app.services.memory_profile import _eligible_profile_records, publish_sections, section_manifest
    from app.services.chat import ChatService
    from types import SimpleNamespace
    db = r.db
    a = r.extract("我喜欢简洁讲解。")
    b = r.extract("我在学习数据库。", kind="semantic_memory", key="second")
    assert a.result_memory_id and b.result_memory_id

    def snapshot():
        return section_manifest(db, USER, _eligible_profile_records(db, "w", "a"))

    before = snapshot()
    assert len(before) == 2
    if scenario == "R05":
        from app.services.memory_profile import MemoryProfileService
        from app.core.config import get_settings
        from unittest.mock import patch
        profile = MemoryProfileService(db, db.get(Workspace, "w"), "a", get_settings())

        def render(*, schema_name, prompt, **kwargs):
            r.log("provider", schema=schema_name, digest=digest(prompt), size=len(prompt), database="学习数据库" in prompt)
            if schema_name == "memory_profile":
                rows = json.loads(prompt.split("ATOMS JSON:\n")[1])
                return {"dimensions": [{"key": a["type"], "title": a["type"],
                    "paragraphs": [{"text": a["statement"], "atom_ids": [a["id"]]}]} for a in rows]}, "local"
            claims = json.loads(prompt.split("CLAIMS:\n")[1])
            return {"valid_claim_ids": [c["claim_id"] for c in claims]}, "local"

        def refresh():
            with patch.object(profile, "_model_json", side_effect=render) as sink:
                view = profile.refresh_profile(provider_id="recording", model_id="local")
                return view, [call.kwargs["prompt"] for call in sink.call_args_list]

        first, initial = refresh()
        same_view, no_changes = refresh()
        assert len(initial) == 2 and first.id == same_view.id and len(first.dimensions) == 2
    publish_sections(db, USER, before)
    r.checkpoint()
    old = db.get(MemoryGuard, USER.key).checkpoint["sections"]
    same = publish_sections(db, USER, before)
    assert not same
    r.checkpoint()
    block = r.package("解释主键").prompt_block
    assert "简洁讲解" in block
    guard = read_fence(db, USER, "s")
    assert guard
    r.extract("我不喜欢简洁讲解。", key="opposing")
    current = snapshot()
    changed = publish_sections(db, USER, current)
    r.checkpoint()
    later = db.get(MemoryGuard, USER.key).checkpoint["sections"]
    late = publish_sections(db, USER, before)
    r.log("job", old_manifest=old, new_manifest=later, dirty=list(changed), late_accepted=late is not None)
    r.audit()
    preserved = any(section in later and data == later[section] for section, data in old.items())
    if scenario == "R05":
        rebuilt, requests = refresh()
        assert rebuilt.version > first.version and "我喜欢简洁讲解" not in rebuilt.markdown
        assert "学习数据库" in rebuilt.markdown
        original = next(s for s in first.structured_sections if "学习数据库" in str(s))
        preserved = preserved and original in rebuilt.structured_sections and not any("学习数据库" in p for p in requests)
        r.log("usage", initial=len(initial), unchanged=len(no_changes), delta=len(requests), retained=preserved)
        return dict(unchanged_model_calls=len(no_changes), dirty_sections=len(changed),
                    unchanged_section_rewritten=not preserved, old_revision_won=late is not None,
                    summary_is_independent_root=bool(r.count(MemoryEvidence, MemoryEvidence.source_kind == "summary")))
    chat = SimpleNamespace(db=db, _memory_send_guard=(USER, "s", guard))
    try:
        ChatService._check_memory_before_send(chat)
        r.messages.append(block)
    except AppError as error:
        assert error.code == "memory_context_changed"
    r.log("provider", type="recording sink", sends=len(r.messages), old_stamp=guard, current_stamp=read_fence(db, USER, "s"))
    new = r.package("解释主键").prompt_block
    return dict(old_section_visible="简洁讲解" in new, stale_package_sent=bool(r.messages), unrelated_section_preserved=preserved,
                rebuilt_from_summary_only=any(not v["refs"] for v in later.values()))


def migration(r):
    db = r.db
    good = r.extract("我喜欢简洁讲解。")
    edit = r.extract("我在学习数据库。", kind="semantic_memory", key="edited")
    r.service.update(edit.result_memory_id, MemoryUpdateRequest(content="我在学习数据库索引。", expected_revision=1), user_action=True)
    legacy = [db.get(MemoryRecord, r.extract(f"我在学习{key}。", kind="semantic_memory", key=key).result_memory_id)
              for key in ("missing", "derived", "revoked", "concurrent")]
    for table in (MemoryDependency, MemoryDecision, MemorySlot):
        db.execute(delete(table))
    for record in db.scalars(select(MemoryRecord)):
        data = dict(record.structured_payload)
        data.pop("governance", None)
        record.structured_payload = data
        record.assertion_type = "explicit"
    legacy[0].evidence_ids = []
    legacy[1].source = "reflection"
    legacy[2].lifecycle_status = "retracted"
    r.checkpoint()
    mark = len(r.sql)
    page = upgrade.preview(db, USER)
    writes = sum(op not in ("PRAGMA", "SELECT") for op in r.sql[mark:])
    assert len(page) == 6
    r.log("migration", preview=upgrade.counts(page), writes=writes)
    r.service.update(legacy[3].id, MemoryUpdateRequest(content="我现在学习代数。", expected_revision=1), user_action=True)
    result = upgrade.apply_page(db, USER, page)
    assert result["stale_skipped"] == 1
    r.checkpoint()
    r.log("concurrency", before=1, new=legacy[3].revision, result=result)
    for run in range(2):
        while True:
            with Session(db.get_bind()) as fresh:
                cursor = fresh.get(MemoryGuard, USER.key).checkpoint.get("cursor", "")
                rows = upgrade.preview(fresh, USER, after=cursor, limit=2)
                result = upgrade.apply_page(fresh, USER, rows, after=cursor)
                assert not result["stale_skipped"]
                fresh.commit()
                r.log("migration", run=run, cursor=cursor, result=result)
                if not rows:
                    break
        r.checkpoint()
    r.audit()
    decisions = db.scalars(select(MemoryDecision)).all()
    outcomes = {d.record_id: d for d in decisions}
    return dict(dry_run_writes=writes, real_edit_kept=outcomes[edit.result_memory_id].decision_by == "human",
        valid_auto_source_kept=outcomes[good.result_memory_id].decision == "ACCEPT",
        fake_human_labels=int(outcomes[good.result_memory_id].decision_by == "human"),
        unverified_stable_claims=sum(row.id in outcomes and outcomes[row.id].decision == "ACCEPT" for row in legacy[:3]),
        duplicates_after_replay=len(decisions)-len(outcomes), concurrent_edit_lost=legacy[3].revision != 2)


def forgetting(r, scenario):
    db = r.db
    if scenario == "F01":
        item = r.claim("example_first", groups=[[("list", 1), ("answer", 1)], [("independent", 1)]])
        keep = r.claim("language", attr="language")
        revoke_root(db, "w", "list")
        after = r.read(item)
        refs = set(db.scalars(select(MemoryDependency.source).where(MemoryDependency.status == "active")))
        assert "answer" not in refs
        revoke_root(db, "w", "independent")
        r.audit()
        r.package("讲解主键")
        return dict(after_list_deletion=after, deleted_list_referenced="list" in refs,
                    after_all_support_deleted=r.read(item), surviving_unrelated_fact=r.read(keep) == "language")
    if scenario == "F02":
        text = "以后先举例。"
        first, second = (r.extract(text, key=k) for k in ("first", "second"))
        keep = r.extract("我在学习数据库。", kind="semantic_memory", key="keep")
        records = [db.get(MemoryRecord, d.result_memory_id) for d in (first, second)]
        assert records[0].id != records[1].id
        forget(r, records[0])
        try:
            r.extract(text, key="second")
        except AppError as error:
            assert error.code == "memory_source_revoked"
            db.rollback()
        from app.services.memory_projector import MemoryProjector
        MemoryProjector(db).backfill_legacy(tenant_id="t", workspace_id="w")
        r.audit()
        packages = [r.package(q).prompt_block for q in ("举例解释主键", "应该怎么讲解")]
        expandable = []
        for row in records:
            try:
                expandable.append(r.service.get_memory_evidence(row.id)["content"])
            except AppError as error:
                assert error.status_code == 404
        r.log("read", rows=[row.state for row in records], expansion=bool(any(expandable)))
        return dict(old_root_revivals=r.count(MemoryDecision, MemoryDecision.record_id.in_([record.id for record in records]),
                    MemoryDecision.lifecycle == "active"), related_current_hits=sum(text in p for p in packages),
                    unrelated_fact_kept=visible_records(db, [db.get(MemoryRecord, keep.result_memory_id)])[keep.result_memory_id],
                    old_source_expandable_via_memory=any(expandable))
    if scenario == "F03":
        return profile_delta(r, scenario)
    if scenario == "F04":
        target = db.get(MemoryRecord, r.extract("我喜欢简洁讲解。").result_memory_id)
        keep = db.get(MemoryRecord, r.extract("我在学习数据库。", kind="semantic_memory", key="keep").result_memory_id)
        epoch = db.get(MemoryGuard, USER.key).epoch
        snapshot = db.begin_nested()
        invalidate(db, target, "forget")
        ledger = upgrade.withdrawal_ledger(db, USER)
        snapshot.rollback()
        assert visible_records(db, [target])[target.id]
        upgrade.restrict(db, USER)
        r.checkpoint()
        assert not upgrade.restore(db, USER, None, trusted_digest=digest(ledger))
        blocked = visible_records(db, [target, keep])
        assert upgrade.restore(db, USER, ledger, trusted_digest=digest(ledger))
        r.checkpoint()
        try:
            publish(db, target, "我喜欢简洁讲解。", "REPLAY", expected_epoch=epoch)
            late = True
        except AppError as error:
            assert error.status_code == 409
            late = False
            db.rollback()
        r.log("migration", snapshot_seq=epoch, watermark=ledger["seq"], privacy=ledger["epoch"], blocked=blocked)
        r.log("concurrency", submitted_at=epoch, returned_at=db.get(MemoryGuard, USER.key).epoch, accepted=late)
        r.audit()
        result = visible_records(db, [target, keep])
        r.log("read", visible=result)
        return dict(reads_without_current_fence=sum(blocked.values()), revived_after_restore=int(result[target.id]),
                    late_result_published=late, legitimate_unrelated_read=result[keep.id])
    if scenario == "F05":
        recover = r.service.create(MemoryCreateRequest(title="课程", content="我在学习统计学。"))
        r.service.delete(recover.id)
        restored = r.service.restore_deleted(recover.id)
        item = db.get(MemoryRecord, r.extract("我喜欢简洁讲解。").result_memory_id)
        forget(r, item)
        with pytest.raises(AppError) as expired:
            r.service.restore_deleted(item.id)
        assert expired.value.status_code == 410
        db.rollback()
        denied = db.get(MemoryRecord, r.extract("我喜欢赛车。", key="no").result_memory_id)
        forget(r, denied, permanent=True)
        with pytest.raises(AppError) as blocked:
            r.extract("我喜欢赛车。", key="mention")
        db.rollback()
        r.log("policy", blocked=blocked.value.code, recovery=expired.value.code)
        r.log("read", outcome=restored.state, permanent=denied.state)
        return dict(authorized_archive_restored=restored.state == "active", forgotten_restored=item.state == "active",
                    permanent_block_bypassed=blocked.value.code != "memory_source_revoked",
                    blocked_text_in_diagnostics="赛车" in str(blocked.value.details))
    if scenario == "F06":
        from app.domain.models import FileRecord
        from app.services.memory_safety import origin_revoked
        bound = r.service.create(MemoryCreateRequest(title="渠道", content="我在学习计算机网络。"), source_session_id="s3")
        file_item = r.service.create(MemoryCreateRequest(title="文件", content="我在学习操作系统。"))
        channel = db.get(ChatSession, "s3")
        channel.context_capsule = {"im_channel":"wechat", "im_binding_id":"bound"}
        binding = IMBinding(id="bound", connection="wechat:test", sender="test", user_id="a", workspace_id="w", session_id=channel.id)
        db.add(binding)
        bound_record = db.get(MemoryRecord, bound.id)
        assert bound_record.subject_user_id == binding.user_id and bound_record.conversation_id == channel.id
        bound_record.source = "draft:memory_extraction"
        file_record = db.get(MemoryRecord, file_item.id)
        file = FileRecord(id="doc", workspace_id="w", original_name="synthetic.txt", object_key="fixture", size_bytes=16, sha256="old")
        db.add(file)
        db.flush()
        root = MemoryEvidence(id="file-v1", workspace_id="w", source_kind="file_revision", source_id="doc", file_id=file.id,
                              authorship="user", content_hash=file.sha256, excerpt="synthetic", profile_eligible=True)
        db.add(root)
        file_record.evidence_ids = [root.id]
        r.checkpoint()
        assert not origin_revoked(db, bound_record) and not origin_revoked(db, file_record)
        assert r.service.management_counts()["total"] == 2
        file.sha256 = "replacement"
        db.delete(binding)
        r.checkpoint()
        assert origin_revoked(db, bound_record) and origin_revoked(db, file_record)
        assert not r.service.list() and not r.service.management_counts()["total"]
        for record in (bound_record, file_record):
            with pytest.raises(AppError) as err:
                r.service.get_memory_evidence(record.id)
            assert err.value.status_code == 404
        r.log("read", binding_revoked=origin_revoked(db, bound_record), file_revoked=origin_revoked(db, file_record),
              remaining=r.service.management_counts()["total"])
        target = db.get(MemoryRecord, r.extract("我喜欢简洁讲解。").result_memory_id)
        other = r.service.create(MemoryCreateRequest(title="保留项", content="我在学习统计学。"))
        stamp = read_fence(db, USER, "s")
        assert target.id in [v.target_id for v in r.package("讲解数据库").view.memories]
        r.policy(session_id="s", session_enabled=False)
        hits = r.package("讲解数据库", session="s2").view.memories
        old = r.service.effective_memory_package(session_id="s2", query_text="讲解数据库").effective_memories
        history_hits = 0
        for method in (r.service.get_memory_evidence, r.service.list_revisions, r.service.get):
            try:
                method(target.id)
                history_hits += 1
            except AppError as error:
                assert error.status_code == 404
        with ZipFile(BytesIO(r.service.export_markdown())) as archive:
            ids = [v["lg_memory_id"] for v in json.loads(archive.read("memory-manifest.json"))["records"]]
        r.log("read", events=[v.target_id for v in hits], legacy=[v.id for v in old], exported=ids)
        from app.voice.embedded_memory import VoiceMemoryRecall
        from unittest.mock import patch
        recall = VoiceMemoryRecall("讲解数据库", "旧包", send_guard=(USER, "s", stamp))
        with patch("app.core.database.SessionLocal", lambda: Session(db.get_bind())):
            if recall.current():
                r.messages.append(recall.block)
        r.log("provider", voice="recording sink", sends=len(r.messages))
        return dict(stale_scope_hits=sum(v.target_id == target.id for v in hits)+sum(v.id == target.id for v in old),
                    stale_history_exposure=history_hits, stale_export_exposure=ids.count(target.id),
                    remote_calls_with_revoked_text=len(r.messages), eligible_other_scope_preserved=other.id in ids)
    if scenario == "F07":
        return migration(r)
    if scenario == "F08":
        a, b = [r.service.create(MemoryCreateRequest(title=t, content=t)) for t in ("我在学习数据库。", "我在练习 SQL。")]
        r.policy(auto_confirm_all=False)

        def merge():
            return r.service.create_draft(MemoryDraftCreateRequest(operation="MERGE", target_memory_id=a.id,
                conflicts_with=[b.id], content="我在学习数据库和 SQL。", title="学习"))
        draft = merge()
        changed = r.service.update(b.id, MemoryUpdateRequest(expected_revision=1, content="我学习 SQL。"), user_action=True)
        with pytest.raises(AppError) as conflict:
            r.service.decide_draft(draft.id, MemoryDraftDecisionRequest(decision="commit"))
        assert conflict.value.code == "memory_merge_version_conflict"
        partial = r.service.get(a.id).revision != 1 or r.service.get(b.id).revision != changed.revision
        r.log("concurrency", members=draft.structured_payload["merge_versions"], current=changed.revision, conflict=conflict.value.code)
        accepted = r.service.decide_draft(merge().id, MemoryDraftDecisionRequest(decision="commit"))
        forget(r, db.get(MemoryRecord, b.id), attribute=False)
        restored = r.service.undo_merge(accepted.id)
        r.audit()
        return dict(partial_merge_on_conflict=partial, all_input_versions_checked=set(draft.structured_payload["merge_versions"]) == {a.id, b.id},
                    surviving_lineage_preserved=a.id in restored and "数据库" in r.service.get(a.id).content,
                    forgotten_member_resurrected=b.id in restored or db.get(MemoryRecord, b.id).state == "active")
    raise KeyError(scenario)


def resources(r, scenario):
    db = r.db
    if scenario == "R01":
        from app.services.context_builder import fit_items
        fixed = {"order": 30, "learning": 55, "strategy": 35, "quote": 90}
        atoms = [{"kind": name, "condition": "授权课程", "negation": name == "order"} for name in fixed]

        def tokens(items):
            return 20+sum(fixed[v["kind"]] for v in items) if items else 0

        packages = [fit_items(eligible, 180, tokens) for eligible in (atoms, atoms[-1:], [])]
        costs = [tokens(v) for v in packages]
        r.log("package", fixed_vector=packages)
        r.log("usage", tokens=costs, source="fixed section tokenizer")
        return dict(teaching_tokens=costs[0], quote_tokens=costs[1], unrelated_tokens=costs[2],
                    oversized_item_dropped_whole_package=not packages[0],
                    qualifiers_preserved=all(v == atoms[i] for i, v in enumerate(packages[0])))
    if scenario in {"R02", "R03"}:
        limits = {"calls": 2, "input": 1400, "output": 250, "pages": 0}
        request = {"calls": 1, "input": 1000, "output": 180, "pages": 1}
        keys = ["instance", USER.key]
        for key in keys:
            db.add(MemoryBudget(id=key, limits=limits, floor={"calls": 1}))
        r.checkpoint()
        rejected = reserve(db, "denied", keys, request)
        for key in keys:
            db.get(MemoryBudget, key).limits = {**limits, "pages": 1}
        r.checkpoint()
        if scenario == "R02":
            def obtain(db, key):
                row = reserve(db, key, keys, request)
                return row.id if row else None
            receipts = [v for v in r.race(["first", "second"], obtain) if v]
            closed = r.race(receipts*2, lambda db, job: settle(db, job, request))
            r.audit()
            return dict(write_budget_violation_admitted=bool(rejected), concurrent_reservations=len(receipts),
                        double_settlements=sum(closed)-1, foreground_floor_preserved=all(
                            bucket.limits["calls"] - bucket.spent["calls"] >= bucket.floor["calls"]
                            for bucket in db.scalars(select(MemoryBudget))))
        assert reserve(db, "bill", keys, request) and mark_sent(db, "bill")
        r.messages.append("sent")
        with Session(db.get_bind()) as worker:
            settle(worker, "bill")
            worker.commit()
            released = settle(worker, "bill", release=True)
            worker.commit()
            for _ in range(2):
                if mark_sent(worker, reserve(worker, "bill", keys, request).id):
                    r.messages.append("resent")
        r.audit()
        status = db.get(MemoryReceipt, "bill").status
        r.log("job", after_worker_restart=status, request=request)
        r.log("provider", type="no-response fixture", dispatches=r.messages)
        return dict(automatic_resends=len(r.messages)-1, retained_charge=all(db.get(MemoryBudget, key).held == request for key in keys),
                    released_as_unsent=released, outcome_unknown=status == "UNKNOWN")
    if scenario == "R04":
        from app.services import memory_enhancement as enhancement
        from app.core.config import get_settings
        from app.domain.models import MemoryJobState
        from types import SimpleNamespace
        from unittest.mock import Mock, patch
        text = "我喜欢简洁讲解。"
        db.add(Message(id="root", role="user", content=text, session_id="s", workspace_id="w"))
        db.flush()
        db.add(MemoryEvidence(id="assertion", workspace_id="w", authorship="user", source_kind="user_statement",
            source_id="root", message_id="root", content_hash=sha256(text.encode()).hexdigest(), profile_eligible=True))
        r.checkpoint()
        model = SimpleNamespace(available=True, provider_id="local", model_id="fixture", remote_capability=False,
            last_usage={}, max_output_tokens=4096, generate_json=Mock(return_value={"has_more": False, "memories": [{
                "operation": "CREATE", "memory_type": "learning_preference", "title": "简洁", "content": text,
                "confidence": .99, "source_quote": text, "evidence_ids": ["assertion"]}]}))
        with patch.object(enhancement, "model_provider_for_workspace", return_value=model), \
             patch.object(enhancement, "memory_provider_for_workspace", return_value=r.service.provider), \
             patch.object(enhancement, "BillingService"), patch.object(enhancement, "_call_embed") as embed:
            idle = dream.dream_tick(db)
            before = model.generate_json.call_count
            with patch.object(MemoryService, "create_draft", side_effect=AppError(503, "temporary", "failure")), pytest.raises(AppError):
                enhancement.extract_session_memories(db, r.service.workspace, "s", get_settings(), actor_id="a", force=True)
            job = db.scalars(select(MemoryJobState)).one()
            assert job.checkpoint["extraction_call"]["phase"] == "received"
            job.next_attempt_at = utc_now()-timedelta(seconds=1)
            r.checkpoint()
            result = enhancement.extract_session_memories(db, r.service.workspace, "s", get_settings(), actor_id="a", force=True)
            assert result["auto_committed"] == 1
            row = db.scalars(select(MemoryRecord)).one()
            invalidate(db, row, "retract")
            r.audit()
            visible = visible_records(db, [row])[row.id]
            r.log("job", idle=idle, receipt="received", replay=result["status"], total=model.generate_json.call_count)
            r.log("read", current=visible)
            return dict(optional_paid_calls=before, optional_embedding_calls=embed.call_count,
                        optional_archive_sweeps=int(idle == "discovered"), resend_for_saved_result=model.generate_json.call_count > 1,
                        revocation_blocked_immediately=not visible)
    if scenario == "R05":
        return profile_delta(r, scenario)
    if scenario == "R06":
        from app.domain.memory_event_models import MemorySearchDocument
        from app.voice.embedded_memory import VoiceMemoryRecall
        from app.services import memory_enhancement as enhancement
        from unittest.mock import patch
        from sqlalchemy import insert
        db.execute(insert(MemorySearchDocument), [dict(id=f"noise-{i}", target_id=f"n{i}", target_type="memory",
            workspace_id="w", tenant_id="t", content="无关内容", content_hash=f"h{i}", source_event_id=f"e{i}") for i in range(400)])
        db.add(MemorySearchDocument(id="foreign", target_id="other", target_type="memory", subject_user_id="b", tenant_id="t",
            workspace_id="w", content="主键", content_hash="x", source_event_id="foreign-event"))
        r.checkpoint()
        item = r.service.create(MemoryCreateRequest(title="主键", content="主键"))
        with patch.object(enhancement, "_call_embed") as embed, patch.object(enhancement, "enqueue_memory_embedding_reindex") as reindex:
            r.count_query_rows = True
            result = r.package("主键")
            voice = VoiceMemoryRecall("主键", result.prompt_block, context_build_id=result.view.context_build_id)
            typed = result.view.provider_messages
            received = voice.prompt_message()
            ids = [row.target_id for row in result.view.injected_memories]
            r.log("provider", type="serialized voice and chat snapshot", voice=received, chat=typed)
            assert r.observed_rows
            r.log("read", matched=ids, unbounded=r.full_scans, rows=r.observed_rows)
            r.log("usage", embeddings=embed.call_count, reindex=reindex.call_count)
            return dict(authorized_short_term_hit=item.id in ids and "主键" in received["content"], cross_scope_hits=ids.count("other"),
                full_table_python_scan=bool(r.full_scans), duplicated_query_embedding=embed.call_count > 1,
                history_uuid_list_in_prompt=item.id in str(typed) or item.id in str(received), background_full_reindex=bool(reindex.call_count))
    raise KeyError(scenario)


SUITES = {"P": admission, "L": learning, "C": conflicts, "B": behavioral, "D": research, "F": forgetting, "R": resources}
FILES = sorted((Path(__file__).parent / "contracts").glob("*.json"))
SCENARIOS = [case["id"] for file in FILES for case in json.loads(file.read_text(encoding="utf8"))["cases"]]


def record_trial(r, scenario, result, nodeid):
    root, trial = os.getenv("LEARNGRAPH_MEMORY_ACCEPTANCE"), os.getenv("LEARNGRAPH_MEMORY_TRIAL")
    if not root or not trial:
        return
    directory = Path(root) / "logs" / trial
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{scenario}.jsonl"
    proof = {}
    with path.open("x", encoding="utf8") as stream:
        for i, (layer, data) in enumerate(r.traces):
            marker = f"{trial}:{scenario}:{layer}:{i}"
            stream.write(json.dumps({"marker": marker, **data}, default=str, ensure_ascii=False)+"\n")
            proof[layer] = {"file": path.relative_to(root).as_posix(), "marker": marker}
    with (directory / f"{scenario}.json").open("x", encoding="utf8") as stream:
        json.dump(dict(id=scenario, test=nodeid, observed=result, proof=proof), stream, ensure_ascii=False, indent=2)


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_governed_history(replay, scenario, request):
    from unittest.mock import patch
    from app.services.memory_profile import BillingService
    if scenario == "C06":
        with patch.object(BillingService, "preflight_model_call", side_effect=lambda *a, **k: replay.messages.append(k.get("feature"))), \
             patch("socket.socket.connect", side_effect=AssertionError("unexpected network request")):
            actual = conflicts(replay, scenario)
    else:
        actual = SUITES[scenario[0]](replay, scenario)
    record_trial(replay, scenario, actual, request.node.nodeid)
    check_observations(scenario, actual)


def check_observations(scenario, actual):
    contract = next(case for f in FILES for case in json.loads(f.read_text(encoding="utf8"))["cases"] if case["id"] == scenario)
    assert actual.keys() == contract["expect"].keys()
    for key, value in contract["expect"].items():
        observed = actual[key]
        if type(value) in (int, float):
            assert type(observed) in (int, float)
            assert observed == pytest.approx(value, abs=1e-6 if type(value) is float else 0, rel=0), key
        else:
            assert type(observed) is type(value) and observed == value, (key, observed)


@pytest.mark.parametrize("scenario,field", [("P01", "initial_auto"), ("C01", "second_local_date"),
    ("L01", "after"), ("B01", "eligible_choices"), ("D02", "historical_action_completed"),
    ("F04", "revived_after_restore"), ("R03", "automatic_resends")])
def test_injected_fault_is_detected_before_report_assembly(replay, scenario, field, request, monkeypatch):
    # Corrupt one real input or stored intermediate, never a measurement or the expected answer.
    from app.services import memory
    if scenario == "P01":
        values = memory.policy_values
        monkeypatch.setattr(memory, "policy_values", lambda raw: values({"auto_confirm_all": False, **raw}))
    elif scenario == "C01":
        claim = replay.claim
        monkeypatch.setattr(replay, "claim", lambda *a, **kw: claim(*a, **{**kw, "transition": "ASSERT"}))
    elif scenario == "L01":
        evidence = replay.evidence
        def misgrade(key, score, **kw):
            if kw.get("kind") == "conversation":
                score, kw["kind"] = 0, "exercise"
            return evidence(key, score, **kw)
        monkeypatch.setattr(replay, "evidence", misgrade)
    elif scenario == "B01":
        choose = choose_turn
        monkeypatch.setitem(globals(), "choose_turn", lambda r, i, **kw: choose(r, i, active=True))
    elif scenario == "D02":
        monkeypatch.setattr(replay, "fund", lambda n: None)
    elif scenario == "F04":
        original = upgrade.withdrawal_ledger
        monkeypatch.setattr(upgrade, "withdrawal_ledger", lambda db, owner: {**original(db, owner), "revoked": [], "slots": []})
    else:
        close = settle
        def lose_receipt(db, key, *args, **kwargs):
            ok = close(db, key, *args, **kwargs)
            if kwargs.get("release"):
                db.get(MemoryReceipt, key).status = "HELD"
            return ok
        monkeypatch.setitem(globals(), "settle", lose_receipt)
    actual = SUITES[scenario[0]](replay, scenario)
    record_trial(replay, "fault-" + scenario, actual, request.node.nodeid)
    with pytest.raises(AssertionError, match=field):
        check_observations(scenario, actual)


@pytest.mark.parametrize("invalidate_first", [True, False])
def test_last_ticket_survives_crash_or_revocation(replay, invalidate_first):
    r, db = replay, replay.db
    r.fund(1)
    item = db.get(MemoryRecord, r.extract("我在学习数据结构。", kind="semantic_memory").result_memory_id)
    issue = dream.propose(db, USER, "audit_origin", item.id, inputs=[item.revision], features=(1, 1, 1, 1, 1, 1))
    r.checkpoint()
    now = utc_now()
    lease = dream.take(db, now=now)
    assert lease and db.get(MemoryBudget, "instance").held["operator_slots"] == 1
    if invalidate_first:
        invalidate(db, item, "forget")
        r.checkpoint()
    with Session(db.get_bind()) as fresh:
        assert not dream.take(fresh, now=now+timedelta(minutes=3))
    r.checkpoint()
    assert db.get(MemoryGuard, USER.key).research_owner == ""
    assert issue.status == ("invalidated" if invalidate_first else "ready")
    assert dream.finish(db, lease) == "lost_lease"
    for bucket in db.scalars(select(MemoryBudget)):
        assert bucket.held["operator_slots"] == 0 and bucket.spent["operator_slots"] == 1
    assert not settle(db, lease[3], dream.OPERATORS["audit_origin"].upper)


@pytest.mark.parametrize("command,allowed", [
    ("保存记忆前先跟我确认。", True), ("等我确认后再写入。", True),
    ("他说保存前让我确认。", False), ("保存前不用我确认。", False),
    ("请我确认今天的日程。", False), ("“保存前让我确认。”", False),
])
def test_save_confirmation_needs_a_direct_request_and_an_exact_statement(command, allowed):
    from app.services.memory_safety import requests_memory_confirmation
    claim = "我每天晚上复习半小时。"
    assert requests_memory_confirmation(command + "\n" + claim, claim) is allowed
    assert not requests_memory_confirmation(command + "\n" + claim, "我每天复习一小时。")


def test_missing_condition_cannot_activate_a_course_only_rule(replay):
    rule = replay.claim("example", condition={"course": "math"})
    assert replay.read(rule, condition={"course": "math"}) == "example"
    assert replay.read(rule, condition={"course": "science"}) is None
    assert replay.read(rule) is None


@pytest.mark.parametrize("mutation", ["task", "strategy", "episode", "edit"])
def test_auxiliary_send_dependencies_are_rechecked(replay, mutation):
    from app.domain.memory_event_models import ConversationEpisode, MemoryTaskState
    from app.services.memory_governance import SendDependencies, current_read_fence, invalidate_edited_message
    db = replay.db
    shared = dict(tenant_id="t", workspace_id="w", subject_user_id="a", title="数据库索引实验", head_event_id="source")
    task = MemoryTaskState(id="private-task-id", stream_id="task-stream", goal="完成数据库索引实验", **shared)
    strategy = StrategyMemory(id="private-strategy-id", status="verified", confidence=.9, **shared)
    msg = Message(id="original", workspace_id="w", session_id="s", role="user", content="我完成了数据库索引实验。")
    episode = ConversationEpisode(id="private-episode-id", stream_id="episode-stream", conversation_id="s",
        content_hash="v1", source_message_refs_json=[msg.id], status="closed", task_id=task.id, summary=msg.content, **shared)
    db.add_all([task, strategy, msg, episode])
    replay.checkpoint()
    q = "继续上次的数据库索引实验"
    scope = MemoryScopeContext("t", "a", "w", task_id=task.id, conversation_id="s")
    result = ContextBuilder(db, MemoryRouter(MemoryHybridRetriever(db))).build(scope,
        ContextBuildRequest(query=q, conversation_id="s", task_id=task.id))
    assert result.view.task_state and result.view.episodes and result.view.strategies, result.view
    assert all(item.id not in result.prompt_block for item in (task, strategy, episode))
    deps = SendDependencies.capture(result.view, q, [])
    assert current_read_fence(db, USER, "s", deps)
    if mutation == "task":
        task.current_stage = "修订"
    elif mutation == "strategy":
        strategy.status = "degraded"
    elif mutation == "episode":
        msg.status = "deleted"
    else:
        invalidate_edited_message(db, msg)
        msg.content, msg.version = "仅供参考", 2
    replay.checkpoint()
    assert not current_read_fence(db, USER, "s", deps)


def test_behavioral_presentation_yields_to_explicit_order_and_source_revocation(replay):
    from types import SimpleNamespace
    from app.services.chat import ChatService
    db = replay.db
    for i in range(8):
        choose_turn(replay, i)
    handler = ChatService(db, "w", "a", SimpleNamespace(provider_id="isolated", model_id="offline"), tenant_id="t",
                          context_builder=ContextBuilder(db, MemoryRouter(MemoryHybridRetriever(db))))
    query = "讲解数据库主键"
    block = handler._recall_turn_memory("s4", query)[0]
    assert "diagram_first" in block
    handler._check_memory_before_send()
    db.get(ChatSession, "s").memory_recall_enabled = False
    replay.checkpoint()
    with pytest.raises(AppError) as stale:
        handler._check_memory_before_send()
    assert stale.value.code == "memory_context_changed"
    db.get(ChatSession, "s").memory_recall_enabled = True
    replay.checkpoint()
    assert behavior.turn_adaptation(db, USER, "s4", query)["order"] == "diagram_first"
    saved = replay.extract("以后先讲概念。")
    assert saved.result_memory_id
    assert behavior.turn_adaptation(db, USER, "s4", query) is None
    assert "diagram_first" not in (handler._recall_turn_memory("s4", query)[0] or "")


def test_background_audit_preserves_real_conflicts_until_a_source_changes(replay):
    from types import SimpleNamespace
    from app.domain.models import MessageVersion
    from app.services.chat import ChatService

    db = replay.db
    replay.fund()
    ids = [replay.extract(f"我的课程代号是{v}。", key=v, kind="semantic_memory").result_memory_id
           for v in ("静水单元", "明月单元")]
    assert all(ids) and len(set(ids)) == 2
    db.add(MessageVersion(workspace_id="w", message_id="静水单元", version=1, status="completed"))
    replay.checkpoint()
    records = [db.get(MemoryRecord, key) for key in ids]
    assert visible_records(db, records) == dict.fromkeys(ids, False)
    assert dream.dream_tick(db) == "discovered"
    assert [dream.dream_tick(db) for _ in range(3)] == ["keep", "keep", "idle"]
    assert visible_records(db, records) == dict.fromkeys(ids, False)
    chat = ChatService(db, "w", "a", SimpleNamespace(provider_id="test", model_id="local"), tenant_id="t")
    chat._update_edited_prompt(db.get(Message, "静水单元"), "这段内容是第三方资料。")
    replay.checkpoint()
    assert visible_records(db, records) == {ids[0]: False, ids[1]: True}
    assert {row.record_id: row.lifecycle for row in db.scalars(select(MemoryDecision))} == {
        ids[0]: "revoked", ids[1]: "active"}
    block = replay.package("我的课程代号是什么？", session="s2").prompt_block
    assert "明月单元" in block and "静水单元" not in block


@pytest.mark.parametrize("read", ["events", "shadow", "legacy"])
@pytest.mark.parametrize("write", ["dual", "legacy"])
def test_compatibility_modes_recall_and_recheck_the_actual_source(replay, monkeypatch, read, write):
    from types import SimpleNamespace
    from app.core import config
    from app.services import chat
    from app.domain.memory_event_models import MemoryEvent

    db = replay.db
    settings = config.get_settings().model_copy(update={"memory_read_mode": read, "memory_write_mode": write,
        "memory_context_builder_v2": True, "memory_shadow_sample_rate": 1.})
    monkeypatch.setattr(config, "get_settings", lambda: settings)
    monkeypatch.setattr(chat, "get_settings", lambda: settings)
    key = replay.extract("我的课程代号是月光单元。", kind="semantic_memory").result_memory_id
    assert key
    replay.checkpoint()
    assert replay.count(MemoryEvent) == (1 if write == "dual" else 0)
    query = "我的课程代号是什么？"
    bounded = replay.service.effective_memory_package(session_id="s2", query_text=query, prompt_token_budget=3)
    assert not bounded.prompt_block and not bounded.effective_memories
    provider = SimpleNamespace(provider_id="isolated", model_id="record", context_window_tokens=32000)
    handler = chat.ChatService(db, "w", "a", provider, tenant_id="t", settings=settings,
        context_builder=ContextBuilder(db, MemoryRouter(MemoryHybridRetriever(db))),
        memory_context_loader=replay.service.context_for_session)
    block, telemetry = handler._recall_turn_memory("s2", query)
    assert block and block.count("月光单元") >= 1 and key not in block, telemetry
    assert (telemetry.get("source") == "legacy_loader") == (read != "events")
    handler._check_memory_before_send()
    db.get(Message, "statement").content = "原始记录已修改。"
    replay.checkpoint()
    with pytest.raises(AppError) as exc:
        handler._check_memory_before_send()
    assert exc.value.code == "memory_context_changed"
    assert "月光单元" not in (handler._recall_turn_memory("s2", query)[0] or "")


@pytest.mark.parametrize("send_unchanged_title", [False, True])
def test_personal_attributes_require_positive_self_evidence(replay, send_unchanged_title):
    from app.services.memory_safety import direct_user_assertions
    for text in ["我的课程代号是什么", "我的课程代号可能是中级。", "老师说我的课程代号是初级。",
                 "不要记住，我的课程代号是初级。", "转发：我的课程代号是初级。", "我的课程代号是初级吗？"]:
        assert not direct_user_assertions(text), text
    text = "我的课程代号是进阶。"
    assert direct_user_assertions(text) == text
    draft = replay.extract(text, kind="semantic_memory")
    assert draft.status == "COMMITTED"
    updated = replay.service.update(draft.result_memory_id, MemoryUpdateRequest(content="我的课程代号是综合。",
        title=text if send_unchanged_title else None), user_action=True)
    assert "进阶" not in updated.title
    assert updated.structured_payload["governance"]["action"]["edited_fields"] == ["content"]
    assert not replay.service.management_counts()["pending"]["inferred"]
    assert "综合" in replay.package("之前我说过的课程代号叫什么？", session="s2").prompt_block
    assert "综合" not in replay.package("之前我说过的课程代号叫什么？", session="s2", who="b").prompt_block
    changed = replay.service.update(updated.id, MemoryUpdateRequest(title="本学期课程", content="我的课程代号是强化。",
        expected_revision=updated.revision), user_action=True)
    assert changed.title == "本学期课程"
    assert set(changed.structured_payload["governance"]["action"]["edited_fields"]) == {"content", "title"}
    replay.extract("我的项目名称是龙井。", kind="semantic_memory", key="project")
    assert "龙井" in replay.package("我的项目名称是什么？", session="s2").prompt_block
    assert "龙井" not in replay.package("帮我的新项目名称想个方案。", session="s2").prompt_block


def test_upgrade_transaction_and_resumption(replay):
    db = replay.db
    old = MemoryRecord(id="old", workspace_id="w", tenant_id="t", subject_user_id="a", title="旧记录",
                       content_hash="fixture", relative_path="", lifecycle_status="retracted")
    other = MemoryRecord(id="other", workspace_id="w", tenant_id="t", subject_user_id="b", title="另一主体",
                         content_hash="other", relative_path="")
    db.add_all([old, other])
    replay.checkpoint()
    page = upgrade.preview(db, USER)
    assert [row.record_id for row in page] == ["old"]
    upgrade.apply_page(db, USER, page)
    db.rollback()
    assert not db.get(MemoryGuard, USER.key) and not replay.count(MemoryDecision)
    first = upgrade.resume(db, USER, page_size=1)
    assert first["counts"]["revoked"] == 1
    with Session(db.get_bind()) as fresh:
        assert upgrade.resume(fresh, USER)["phase"] == "serving"
        assert upgrade.resume(fresh, USER, max_pages=2)["counts"]["unchanged"] == 1
        assert not fresh.get(MemoryGuard, Owner("t", "w", "b").key)
        assert fresh.get(MemoryRecord, other.id).structured_payload == {}


def test_incremental_state_matches_replay_and_rejects_changed_prefix(replay, monkeypatch):
    from app.services import learning_state, memory_learning
    calls = []
    def observe(rows, now, **kwargs):
        calls.append((len(rows), bool(kwargs.get("previous"))))
        return memory_learning.reduce_performance(rows, now, **kwargs)
    monkeypatch.setattr(learning_state, "reduce_performance", observe)
    rows = [replay.evidence(f"episode-{i}", int(i % 6 != 0), day=i+1) for i in range(32)]
    replay.state()
    rows.append(replay.evidence("next", 1, day=33))
    result = replay.state()
    assert calls[-1] == (1, True)
    result.pop("_checkpoint")
    expected = memory_learning.reduce_performance(rows, utc_now())
    expected.pop("_checkpoint")
    assert result == expected
    rows[0].status = "rejected"
    rows[0].updated_at = DAY+timedelta(days=35)
    assert replay.state()["opportunities"] == 32
    assert calls[-1] == (33, False)
    replay.evidence("regrade", 0, day=36, opportunity_id="next", grade_version=2,
                    occurred_at=(DAY+timedelta(days=32)).isoformat())
    assert replay.state()["recent"] < result["recent"]
    assert calls[-1] == (34, False)
    from sqlalchemy import update
    replay.db.execute(update(Evidence).where(Evidence.id == rows[1].id).values(
        status="rejected", updated_at=Evidence.updated_at))
    replay.evidence("another", 1, day=37)
    assert replay.state()["opportunities"] == 32
    assert calls[-1] == (35, False)


def test_formal_failure_is_not_a_retracted_grade(replay):
    root = replay.evidence("exam-failure", 0, learning_attempt_id="exam", opportunity_id="exam")
    root.source_ref, root.status = "learning-attempt:exam", "rejected"
    assert replay.state()["opportunities"] == 1
    root.validity_status = "revoked"
    assert replay.state()["opportunities"] == 0


def test_grade_reclassification_replaces_the_same_attempt_only(replay):
    replay.evidence("first", 1)
    replay.evidence("second", 0)
    replay.evidence("retry", 1, opportunity_id="second", hint=True, attempt_index=2)
    replay.evidence("correction", 1, opportunity_id="first", grade_version=2, assistance_before=True)
    state = replay.state()
    assert (state["opportunities"], state["recent"], state["assisted_successes"]) == (1, 0, 2)
    replay.evidence("withdrawn", 1, opportunity_id="second", hint=True, attempt_index=2,
                    grade_version=2).validity_status = "revoked"
    replay.evidence("delayed", 1, opportunity_id="first", grade_version=1)
    state = replay.state()
    assert state["roots"] == ["second"] and state["assisted_successes"] == 1
    replay.evidence("conflict", 1, opportunity_id="first", grade_version=2)
    controversial = replay.state()
    assert controversial["roots"] == ["second"] and controversial["assisted_successes"] == 0


def test_session_scope_and_orphan_projection_never_escape_to_search_or_preview(replay):
    from app.domain.memory_event_models import MemorySearchDocument
    r = replay
    query = "我的课程代号是什么？"
    row = r.service.create(MemoryCreateRequest(title="课程代号", content="我的课程代号是千帆序列。",
                            namespace="session", scope_type="session", session_id="s"))
    r.db.add(MemorySearchDocument(tenant_id="t", workspace_id="w", subject_user_id="a", target_type="memory",
             target_id="orphan", subject="课程代号", content="我的课程代号是孤立序列。", content_hash="x", source_event_id="old"))
    r.checkpoint()
    for session, expected in (("s", True), ("s2", False)):
        scope = MemoryScopeContext("t", "a", "w", conversation_id=session)
        hits = MemoryHybridRetriever(r.db).search(scope, query, min_score=0).candidates
        assert "orphan" not in {item.target_id for item in hits}
        assert (row.id in {item.target_id for item in hits}) == expected
        assert ("千帆序列" in r.package(query, session=session).prompt_block) == expected
        legacy = r.service.effective_memory_package(session_id=session, query_text=query)
        assert (row.id in {item.id for item in legacy.effective_memories}) == expected


def test_delivered_lessons_and_independent_outcomes(replay):
    from types import SimpleNamespace
    from app.api.routers.learning_state import get_learning_state
    r = replay
    profile = dict(rubric_rev="r1", difficulty_band="easy", item_family="joins")
    r.evidence("prior", 1, **profile)
    r.state()
    for i, (style, result) in enumerate([("图示", 1), ("概念", 0)]):
        message = choose_turn(r, 1+i*2, node="db", text="选第一个" if not i else "选第二个")
        at = message.created_at + timedelta(minutes=1)
        r.db.add(Message(id=f"answer{i}", workspace_id="w", session_id=message.session_id, role="assistant",
            status="completed", content=style+"：示范", parent_message_id=message.id, created_at=at, updated_at=at))
        for n in range(2):
            e = r.evidence(f"outcome-{i}-{n}", result if n else 1-result, hint=not n, **profile)
            e.created_at = e.updated_at = at+timedelta(minutes=n+1)
    r.checkpoint()
    edges = []
    tendency = behavior.tendency(r.db, USER, node="db", edges=edges)
    assert {(e['kind'],e['source'],e['target']) for e in edges} == {
        ('OUTCOME_OF','outcome-0-1','answer0'), ('OUTCOME_OF','outcome-1-1','answer1')}
    comparison = tendency["comparison"]
    assert comparison["matched"] == 1 and comparison["delta"] == -1 and comparison["failures"] == 1
    assert tendency["effect"] is None and comparison["kind"] == "hypothesis"
    context = SimpleNamespace(workspace=r.service.workspace, principal=SimpleNamespace(user_id="a", tenant_id="t"))
    def experience():
        return get_learning_state("db", r.db, context).performance.get("teaching_experience")
    observed = experience()
    assert observed["causal_effect"] is None and observed["comparison"] == comparison
    assert comparison["observed"] == comparison["eligible"] + comparison["unknown"] == 2
    r.policy(workspace_recall_enabled=False)
    assert experience() is None
    r.policy(workspace_recall_enabled=True)
    original = r.db.get(Evidence, "outcome-0-1")
    for version, hint in [(2, True), (3, False)]:
        changed = r.evidence(f"correction-{version}", 1, opportunity_id=original.id, grade_version=version,
                             variant_id=original.id, hint=hint, **profile)
        changed.created_at = changed.updated_at = original.created_at + timedelta(days=30+version)
        r.checkpoint()
        edges = []
        revised = behavior.tendency(r.db, USER, node="db", edges=edges)["comparison"]
        assert not any(e['source'] == original.id for e in edges)
        assert any(e['source'] == changed.id for e in edges) == (not hint)
        assert revised["matched"] == int(not hint)
    r.db.get(Message, "answer0").status = "cancelled"
    r.checkpoint()
    changed = behavior.tendency(r.db, USER, node="db")["comparison"]
    assert changed["matched"] == 0 and changed["unknown"] == 1 and changed["delta"] is None
    assert experience()["comparison"] == changed
    r.db.get(ChatSession, "s2").status = "deleted"
    r.checkpoint()
    assert experience()["eligible_choices"] == 1 and experience()["comparison"] is None
    assert behavior.tendency(r.db, Owner("t", "w", "b"), node="db") is None


def test_idle_repair_old_mixed_grades_then_stop(replay):
    r, db = replay, replay.db
    r.fund(8)
    for i in range(3):
        r.evidence(f"hard-{i}", 0, day=1+i*7, difficulty_band="hard")
    for day in (20, 24, 28):
        for source in ("original", "mirror"):
            r.evidence(f"{source}-{day}", 1, day=day, difficulty_band="easy", opportunity_id=f"attempt-{day}")
    db.add(LearningNodeState(tenant_id="t", workspace_id="w", subject_user_id="a", knowledge_node_id="db",
        head_event_id="old-ledger", stream_version=1, status="weak", evidence_count=9, mastery_score=.33,
        misconceptions_json=[{"code":"inferred_from_hints"}], algorithm_version="learning-state-v1"))
    r.checkpoint()
    assert dream.dream_tick(db) == "discovered"
    with Session(db.get_bind()) as other:
        assert dream.dream_tick(other) == "rebuild"
    r.checkpoint()
    state = db.scalars(select(LearningNodeState)).one()
    assert state.evidence_count == 3 and state.mastery_score == 1 and state.performance_json["strata"] == 2
    assert state.misconceptions_json == [] and state.status != "weak"
    assert r.count(Message) == 0 and r.count(Evidence) == 9
    baseline = r.count(MemoryReceipt)
    assert dream.dream_tick(db) == "idle" and r.count(MemoryReceipt) == baseline


def test_newly_admitted_sources_wake_only_their_own_review_after_audit_end(replay):
    r, db = replay, replay.db
    r.fund(5)
    assert dream.dream_tick(db) == "discovered"
    assert dream.dream_tick(db) == "idle"
    draft = r.extract("我的课程代号是进阶。", kind="semantic_memory")
    r.checkpoint()
    issue = db.scalars(select(MemoryIssue)).one()
    assert issue.object_key == draft.result_memory_id and issue.status == "ready"
    assert dream.dream_tick(db) == "keep"
    receipts = r.count(MemoryReceipt)
    for _ in range(3):
        assert dream.dream_tick(db) == "idle"
        assert r.count(MemoryReceipt) == receipts
    r.policy(dream_enabled=False)
    r.extract("我的课题名称是数值分析。", key="separate", kind="semantic_memory")
    assert r.count(MemoryIssue) == 1


def test_insert_behind_audit_cursor_is_checked_once(replay, monkeypatch):
    r, db = replay, replay.db
    r.fund(8)
    ids = iter(('mem_z', 'mem_a'))
    monkeypatch.setattr('app.services.memory._memory_id', lambda: next(ids))
    first = r.extract('我的课程代号是北山。', kind='semantic_memory')
    assert dream.discover(db, USER, limit=1) == 1
    r.checkpoint()
    cursor = db.get(MemoryGuard, USER.key).checkpoint
    assert cursor['audit_after'] == first.result_memory_id and not cursor['audit_done']
    second = r.extract('我的笔记名称是南城。', key='later', kind='semantic_memory')
    assert second.result_memory_id < first.result_memory_id
    r.checkpoint()
    assert [dream.dream_tick(db) for _ in range(4)] == ['keep', 'keep', 'discovered', 'idle']
    assert {i.object_key for i in db.scalars(select(MemoryIssue).where(MemoryIssue.status == 'resolved'))} == {'mem_a', 'mem_z'}
    assert r.count(MemoryReceipt) == 3


def test_history_uses_funded_capacity_and_never_publishes_a_prefix(replay):
    r, db = replay, replay.db
    r.fund(4)
    for i in range(40):
        r.evidence(f"own-{i}", int(i >= 20), day=i+1)
        r.evidence(f"foreign-{i}", 0, who="other", day=i+1)
    db.add(LearningNodeState(tenant_id="t", workspace_id="w", subject_user_id="a", knowledge_node_id="db",
        head_event_id="stale-count", stream_version=1, status="weak", evidence_count=2, mastery_score=.1,
        algorithm_version="learning-state-v1"))
    r.checkpoint()
    for expected in ("discovered", "resize", "resize", "idle"):
        with Session(db.get_bind()) as worker:
            assert dream.dream_tick(worker) == expected
            assert worker.scalars(select(LearningNodeState)).one().evidence_count == 2
    for name in [USER.key, "instance"]:
        bucket = db.get(MemoryBudget, name, populate_existing=True)
        assert bucket.spent == bucket.limits
        bucket.limits = {k: v*2 for k, v in bucket.limits.items()}
    r.checkpoint()
    assert dream.dream_tick(db) == "rebuild"
    assert dream.dream_tick(db) == "idle"
    state = db.scalars(select(LearningNodeState)).one()
    assert state.evidence_count == 40 and state.mastery_score > .98
    assert db.get(MemoryBudget, USER.key).spent["operator_slots"] == 8


def test_disjoint_epoch_retries_without_changing_validation_window(replay):
    r = replay
    r.fund(8)
    for i in range(2):
        r.evidence(f"fail-{i}", 0, day=i+1)
        r.evidence(f"assisted-{i}", 1, day=i+1, hint=True)
    r.state()
    lease = dream.take(r.db)
    cutoff = r.db.get(MemoryIssue, lease[0]).goal["cutoff"]
    r.claim("unrelated")
    r.checkpoint()
    assert dream.finish(r.db, lease) == "invalidated"
    later = utc_now()+timedelta(minutes=1)
    lease = dream.take(r.db, now=later)
    assert dream.finish(r.db, lease, now=later) == "waiting_evidence"
    assert r.db.get(MemoryIssue, lease[0]).goal["cutoff"] == cutoff


def test_unfunded_owners_cannot_starve_tail(replay):
    r, db = replay, replay.db
    r.fund(8)
    for i in range(22):
        owner = Owner("t", "w", f"peer-{i}")
        db.add(MemoryBudget(id=owner.key, limits={"operator_slots": 1, "write_slots": 1, "root_reads": 0}))
        dream.propose(db, owner, "audit_origin", "old", inputs=[1], features=(1, 1, 1, 1, 1, 1), now=DAY)
    eligible = dream.propose(db, USER, "audit_origin", "ready", inputs=[1], features=(0, 1, 0, 0, 0, 0))
    r.checkpoint()
    lease = dream.take(db)
    assert lease and lease[0] == eligible.id
    assert dream.finish(db, lease) == "waiting_evidence"


def test_research_loses_validation_on_regrade_even_while_disabled(replay):
    r, db = replay, replay.db
    r.fund(8)
    for i in range(2):
        r.evidence(f"initial-{i}", 0, day=i+1)
        r.evidence(f"assisted-{i}", 1, day=i+1, hint=True, opportunity_id=f"initial-{i}", attempt_index=2)
    r.state()
    assert dream.dream_tick(db) == "waiting_evidence"
    issue = db.scalars(select(MemoryIssue)).one()
    cutoff = issue.goal["cutoff"]
    r.evidence("outside", 1, day=4, transfer_tag="novel")
    r.state()
    assert dream.dream_tick(db) == "refuted"
    r.policy(dream_enabled=False)
    initial = r.count(MemoryReceipt)
    r.evidence("corrected", 0, day=7, opportunity_id="outside", grade_version=2, transfer_tag="novel")
    r.state()
    assert issue.status == "invalidated" and issue.goal["status"] == "withdrawn"
    assert dream.dream_tick(db) == "idle" and r.count(MemoryReceipt) == initial
    r.policy(dream_enabled=True)
    r.evidence("another", 1, day=10, transfer_tag="different")
    r.state()
    assert issue.goal["version"] == 2 and issue.goal["cutoff"] == cutoff
    assert dream.dream_tick(db) == "refuted" and r.count(MemoryReceipt) == initial + 1


def test_governed_archive_only_appears_for_the_explicit_window_until_forgotten(replay):
    r, db = replay, replay.db
    key = r.service.create(MemoryCreateRequest(title='实验', content='我完成了银桥实验。',
        event_at=DAY + timedelta(hours=6), zone='archive')).id
    r.checkpoint()
    decision = db.scalars(select(MemoryDecision).where(MemoryDecision.record_id == key)).one()
    assert decision.decision == 'HISTORY' and decision.attributes['uses'] == ['history']
    assert '银桥' not in r.package('银桥实验').prompt_block
    window = '2026年12月1日发生了什么？'
    assert '银桥' in r.package(window).prompt_block
    assert '银桥' not in r.package('2026年12月2日发生了什么？').prompt_block
    forget(r, db.get(MemoryRecord, key))
    r.checkpoint()
    assert '银桥' not in r.package(window).prompt_block
    assert not r.service.effective_memory_package(query_text=window).effective_memories


@pytest.mark.parametrize('fault', ['missing_decision', 'missing_slot', 'wrong_owner', 'wrong_partition'])
def test_incomplete_publication_is_not_a_legacy_memory(replay, fault):
    r, db = replay, replay.db
    entry = r.extract('我的课程代号是玉泉。', kind='semantic_memory')
    key = entry.result_memory_id
    query = '我的课程代号是什么？'
    assert '玉泉' in r.package(query).prompt_block
    decision = db.scalars(select(MemoryDecision).where(MemoryDecision.record_id == key)).one()
    slot = db.get(MemorySlot, decision.slot_id)
    if fault == 'missing_decision':
        db.delete(decision)
    elif fault == 'missing_slot':
        db.delete(slot)
    elif fault == 'wrong_owner':
        decision.subject_user_id = 'b'
    else:
        slot.scope_key = digest('different')
    r.checkpoint()
    assert '玉泉' not in r.package(query).prompt_block
    forget(r, db.get(MemoryRecord, key), permanent=True)
    assert db.get(MemoryRecord, key).state == 'destroyed'
    assert not r.count(MemoryDecision, MemoryDecision.record_id == key, MemoryDecision.lifecycle == 'active')
    with pytest.raises(AppError) as blocked:
        r.extract('我的课程代号是南苑。', key='future', kind='semantic_memory')
    assert blocked.value.code == 'memory_source_revoked'
    db.rollback()
    assert r.extract('我的笔记名称是小城。', key='distinct', kind='semantic_memory').result_memory_id


def test_inflight_research_cannot_refute_from_a_stale_grade(replay):
    r, db = replay, replay.db
    r.fund(8)
    for i in range(2):
        r.evidence(f"initial-{i}", 0, day=i+1)
        r.evidence(f"assisted-{i}", 1, day=i+1, hint=True, opportunity_id=f"initial-{i}", attempt_index=2)
    r.state()
    assert dream.dream_tick(db) == "waiting_evidence"
    r.evidence("transfer", 1, day=4, transfer_tag="new-family")
    r.state()
    with Session(db.get_bind(), expire_on_commit=False) as worker:
        cached = worker.scalars(select(LearningNodeState)).one()
        lease = dream.take(worker)
        assert lease and cached.performance_json['transfer'] == 1
        r.evidence("regrade", 0, day=5, opportunity_id="transfer", grade_version=2, transfer_tag="new-family")
        assert r.state()['transfer'] == 0
        assert dream.finish(worker, lease) != 'refuted'
    r.checkpoint()
    issue = db.scalars(select(MemoryIssue)).one()
    assert issue.status == 'waiting_evidence' and issue.goal['status'] == 'observing'
    assert db.get(MemoryReceipt, lease[3]).status == 'SETTLED'
    r.evidence('second-transfer', 1, day=6, transfer_tag='another-family')
    r.state()
    assert dream.dream_tick(db) == 'refuted'


def test_late_transfer_before_discovery_is_not_new_validation(replay):
    r = replay
    r.fund(8)
    for day in (8, 9):
        r.evidence(f"ind-{day}", 0, day=day)
        r.evidence(f"aided-{day}", 1, day=day, hint=True)
    r.state()
    assert dream.dream_tick(r.db) == "waiting_evidence"
    r.evidence("backdated", 1, day=1, transfer_tag="novel")
    r.evidence("later", 0, day=15)
    r.state()
    assert r.db.scalars(select(MemoryIssue)).one().status == "waiting_evidence"


@pytest.mark.parametrize('change,relation', [('更正，我的课程代号是乙组。','CORRECTS'),
                                             ('从现在起，我的课程代号改为乙组。','SUPERSEDES')])
def test_natural_update_from_another_record_keeps_history_semantics(replay,change,relation):
    from app.services.memory_governance import stamp
    r,db = replay,replay.db
    first = r.extract('我的课程代号是甲组。',key='old',kind='semantic_memory')
    old = db.scalar(select(MemoryDecision).where(MemoryDecision.record_id==first.result_memory_id))
    when = utc_now()
    second = r.extract(change,key='new',kind='semantic_memory')
    r.checkpoint()
    new = db.scalar(select(MemoryDecision).where(MemoryDecision.record_id==second.result_memory_id))
    assert old.slot_id==new.slot_id and old.lifecycle=='historical'
    assert bool(old.attributes.get('superseded_at')) == (relation=='SUPERSEDES')
    assert db.scalar(select(MemoryDependency.kind).where(MemoryDependency.source==new.id,
        MemoryDependency.target==old.id)) == relation
    assert old.attributes['claim']['start'] <= stamp(when)
    block = r.package('我的课程代号是什么？',session='s2').prompt_block
    assert '乙组' in block and '甲组' not in block


def test_lineage_reaches_profile_via_section_on_time_boundary_with_dream_off(replay):
    from app.services.memory_governance import advance_boundaries
    from app.services.memory_graph import link_profile
    r,db = replay,replay.db
    r.policy(dream_enabled=False)
    row=r.claim('term', end=5)
    slot=db.get(MemorySlot,row.slot_id)
    slot.next_boundary=DAY+timedelta(days=4)
    profile=MemoryProfileSnapshot(workspace_id='w',owner_subject_id='a',version=1,markdown='old',source_fingerprint='version')
    db.add(profile)
    link_profile(db,USER,profile,{'teaching':{'refs':{row.record_id:row.revision}}})
    r.checkpoint()
    assert advance_boundaries(db,now=DAY+timedelta(days=4))==1
    r.checkpoint()
    assert profile.status=='stale' and profile.stale_reason=='expired'
    assert not db.scalar(select(MemoryDependency.id).where(MemoryDependency.kind=='DERIVED_FROM',MemoryDependency.status=='active'))
    assert not advance_boundaries(db,now=DAY+timedelta(days=5))
    assert r.read(row,3)=='term' and r.read(row,5) is None


def test_future_change_leaves_predecessor_readable_until_boundary(replay):
    from app.services.memory_governance import advance_boundaries
    r,db=replay,replay.db
    first=r.claim('old', groups=[[('old-root','1')]])
    days=(utc_now()-DAY).days+4
    later=r.claim('later',day=days,transition='SUPERSEDES',groups=[[('later-root','1')]])
    r.checkpoint()
    assert first.lifecycle=='active' and r.read(first,days-1)=='old'
    assert advance_boundaries(db,now=DAY+timedelta(days=days-1))==1
    r.checkpoint()
    assert first.lifecycle=='historical' and r.read(later,days)=='later'
    revoke_root(db,'w','later-root')
    assert r.read(first,days) is None and r.read(first,days-1)=='old'


def test_cross_record_correction_is_not_undone_by_revoking_the_replacement(replay):
    old = replay.claim('old', groups=[[('first','1')]])
    replay.claim('replacement', day=2, transition='CORRECTS', groups=[[('second','1')]])
    assert replay.read(old, 3) == 'replacement'
    revoke_root(replay.db, 'w', 'second')
    assert replay.read(old, 3) is None
    assert replay.read(old, 1, known_at=old.known_seq) == 'old'


def test_default_idle_worker_rechecks_legacy_roots_without_savings_tickets(replay):
    from app.core.config import get_settings
    db = replay.db
    first = replay.extract('我喜欢简洁讲解。')
    second = replay.extract('我的课题名称是多项式。', key='control', kind='semantic_memory')
    db.get(Message, 'statement').content = '引文：其他人的话。'
    db.execute(delete(MemoryGuard))
    replay.checkpoint()
    for _ in range(6):
        dream.dream_tick(db, settings=get_settings())
    assert db.get(MemoryRecord, first.result_memory_id, populate_existing=True).auto_recall_suppressed
    assert not db.get(MemoryRecord, second.result_memory_id, populate_existing=True).auto_recall_suppressed
    assert not replay.count(MemoryBudget)


@pytest.mark.parametrize('change', ['none','off','revoked','foreign','malformed','foreground'])
def test_research_worker_lease_and_evidence_contract(replay, monkeypatch, change):
    from app.core.config import get_settings
    from app.services import memory_enhancement, memory_research
    from app.domain.models import UsageEvent
    r, db = replay, replay.db
    for key, text in [('a','我在复习概率论时看图理解联合分布。'),('b','我在学概率论时借助图示区分分布函数。')]:
        assert r.extract(text, key=key, kind='semantic_memory').result_memory_id
    calls = []
    class Boundary:
        available, remote_capability, provider_id, model_id = True, False, 'local', 'fixture'
        last_usage = {'input_tokens':55,'output_tokens':25}
        def generate_json(self, prompt, name, shape):
            calls.append(name)
            assert not db.in_transaction() and '概率论' in prompt
            with Session(db.get_bind()) as other:
                assert memory_research.research_once(other, get_settings()) == 'idle'
                if change=='off':
                    setting = other.scalars(select(WorkspaceSetting).where(WorkspaceSetting.key=='memory.shared_policy')).one()
                    setting.value = {**setting.value,'dream_enabled':False,'policy_version':1}
                elif change=='revoked':
                    revoke_root(other,'w','a')
                other.commit()
            matrix = {'1':'support','2':'unknown'}
            if change=='foreign':matrix['3']='support'
            return {'investigation':dict(action='diagram_first', action_basis={'1':'支持','2':'支持'},
                topic='概率论', question='两种分布的直观表示是否有用？', decision_target='表达顺序',
                alternatives=[] if change=='malformed' else [dict(claim=label,evidence=matrix,would_refute='独立结果相反')
                    for label in ['图示便于辨别','题目难度变化']], next_observation='下一次独立成绩',
                missing_evidence='独立结果', uncertainty='尚无因果依据')}
    monkeypatch.setattr(memory_enhancement, 'model_provider_for_workspace', lambda *a, **kw: Boundary())
    if change=='foreground':
        busy=iter([False,True,False])
        monkeypatch.setattr(memory_research,'_busy',lambda *args: next(busy))
    r.checkpoint()
    result = dream.dream_tick(db, settings=get_settings())
    if change=='foreground':
        assert result=='yielded' and not behavior.turn_adaptation(db,USER,'s2','讲解概率论')
        with Session(db.get_bind()) as next_worker:
            result=memory_research.research_once(next_worker,get_settings())
        change='none'
    assert result == ('adapted' if change=='none' else 'invalidated' if change in ('off','revoked') else 'invalid_proposal')
    r.checkpoint()
    assert db.scalar(select(UsageEvent.total_tokens).where(UsageEvent.feature=='memory_dream')) == 80
    # A revocation changes the input frontier. Consume the one surviving root
    # without another model call; subsequent notifications must really be idle.
    if change == 'revoked':
        assert memory_research.research_once(db,get_settings())=='waiting_evidence'
    assert len(calls)==1 and memory_research.research_once(db,get_settings())=='idle' and len(calls)==1
    assert bool(behavior.turn_adaptation(db,USER,'s2','讲解概率论')) == (change=='none')
    assert not behavior.turn_adaptation(db,USER,'s2','讲解代数')
    if change=='none':
        revoke_root(db,'w','a')
        r.checkpoint()
        issue = db.scalars(select(MemoryIssue).where(MemoryIssue.kind=='discover_question')).one()
        assert issue.status=='invalidated' and not issue.goal
        assert not behavior.turn_adaptation(db,USER,'s2','讲解概率论')


def test_conflict_and_application_edges_follow_their_versions(replay):
    from app.services.memory_graph import neighbors
    first = replay.claim('diagram', condition={'course':'algebra'}, groups=[[('a','1')]])
    second = replay.claim('text', condition={'course':'algebra'}, groups=[[('b','1')]])
    replay.checkpoint()
    assert replay.read(first, condition={'course':'algebra'}) is None
    edge = replay.db.scalars(select(MemoryDependency).where(MemoryDependency.kind=='CONTRADICTS')).one()
    assert (edge.source,edge.target) == tuple(sorted((first.id, second.id)))
    assert not neighbors(replay.db, Owner('t','w','b'), [('course','algebra')])
    revoke_root(replay.db, 'w', 'a')
    assert replay.read(first, condition={'course':'algebra'}) == 'text'
    assert edge.status == 'revoked'
    assert neighbors(replay.db, USER, [('course','algebra')]) == {'text'}


def test_same_record_history_distinguishes_change_from_correction(replay):
    r = replay
    first = r.claim("examples", groups=[[("original", "1")]])
    row = MemoryRecord(id=first.record_id, workspace_id="w", tenant_id="t", subject_user_id="a", created_at=DAY,
                       revision=2, evidence_ids=[], structured_payload={})
    current = publish(r.db, row, "theory", "UPDATE", intent={"attribute": "teaching.order", "value": "theory",
                      "transition": "SUPERSEDES", "start": DAY+timedelta(days=2)})
    r.labels[current.id] = "theory"
    assert r.read(first, 2) == "examples" and r.read(first, 3) == "theory"
    assert r.read(first, 2, known_at=current.known_seq) == "examples"
    assert r.read(first, 5, known_at=first.known_seq) == "examples"
    revoke_root(r.db, "w", "original")
    assert r.read(first, 2, known_at=first.known_seq) is None
    assert r.read(first, 3) == "theory"


def test_permanent_forget_preserves_distinct_unregistered_statements(replay):
    r = replay
    first = r.extract("我在学习数据库。", kind="semantic_memory")
    forget(r, r.db.get(MemoryRecord, first.result_memory_id), permanent=True)
    with pytest.raises(AppError) as denied:
        r.extract("我在学习数据库！", key="fresh", kind="semantic_memory")
    assert denied.value.code == "memory_source_revoked"
    r.db.rollback()
    assert r.extract("我在学习离散数学。", key="distinct", kind="semantic_memory").result_memory_id


def test_personal_attribute_disambiguation_preserves_compound_recall(replay):
    r = replay
    for label, value in (("名称", "分布式专题"), ("编号", "北区37甲")):
        assert r.extract(f"我的笔记{label}是{value}。", key=label, kind="semantic_memory").result_memory_id
    r.checkpoint()
    scope = MemoryScopeContext("t", "a", "w", conversation_id="s2")
    for query, present in (("我的笔记编号是什么？", {"北区37甲"}), ("我的笔记名称是什么？", {"分布式专题"}),
                           ("我的笔记名称和编号分别是什么？", {"北区37甲", "分布式专题"})):
        block = ContextBuilder(r.db, MemoryRouter(MemoryHybridRetriever(r.db))).build(scope,
            ContextBuildRequest(query=query, conversation_id="s2", token_budget=1600)).prompt_block or ""
        assert {item for item in ("分布式专题", "北区37甲") if item in block} == present


def test_compact_and_legacy_claims_compile_to_the_same_partition(replay):
    from dataclasses import asdict
    from app.services.memory_governance import _applicable_claims

    r = replay
    row = r.claim("examples", groups=[[("original", "1")]])
    compact = row.attributes["claim"]
    assert "key" not in compact
    current, = _applicable_claims([row])
    assert current.key == row.id
    row.attributes = {**row.attributes, "claim": asdict(current)}
    r.checkpoint()
    assert list(_applicable_claims([row])) == [current]
    assert r.read(row, 2) == "examples"


def test_offline_read_and_behavior_ablations(replay, monkeypatch, request):
    from types import SimpleNamespace
    from app.services.chat import ChatService
    from app.services.context_builder import estimate_tokens
    r, db = replay, replay.db
    limit = 1600
    report = {"scope":"synthetic; package content only", "budget":limit, "reads":[], "test":request.node.nodeid}
    original, changed = "清泉单元", "归帆单元"
    issued = r.extract(f"我的课程代号是{original}。", key="anchor", kind="semantic_memory")
    control = r.extract("我的练习册编号是星海单元。", key="control", kind="semantic_memory")
    for phase, target in [("before", original), ("edit", changed), ("forget", None)]:
        if phase == "edit":
            r.service.update(issued.result_memory_id, MemoryUpdateRequest(content=f"我的课程代号是{changed}。",
                              expected_revision=1), user_action=True)
        if phase == "forget":
            forget(r, db.get(MemoryRecord, issued.result_memory_id))
        r.checkpoint()
        for field, expected in [("课程代号", target), ("练习册编号", "星海单元")]:
            question = f"我的{field}是什么？"
            scope = MemoryScopeContext("t", "a", "w", conversation_id="s2")
            built = ContextBuilder(db, MemoryRouter(MemoryHybridRetriever(db))).build(scope,
                ContextBuildRequest(query=question, conversation_id="s2", token_budget=limit))
            current = r.service.effective_memory_package(session_id="s2", query_text=question,
                                                         prompt_token_budget=limit, read_only=True)
            hits = r.service.search_conversation_history(query=field, top_k=8)["hits"]
            variants = {"events":built.prompt_block, "current":current.prompt_block,
                        "raw":"\n".join(h["snippet"] for h in hits)}
            for arm, block in variants.items():
                block = block or ""
                present = [s for s in [original, changed, "星海单元"] if s in block]
                stale = (phase != "before" and original in present) or (phase == "forget" and changed in present)
                correct = not stale and (not expected or expected in present)
                assert estimate_tokens(block) <= limit
                report["reads"].append(dict(phase=phase, arm=arm, field=field, bytes=len(block.encode()),
                    required=bool(expected), recalled=bool(expected and expected in present), stale=stale, valid=correct))
                if arm == "events" or phase == "forget":
                    assert correct, (phase, field, arm, present)
    assert control.result_memory_id
    for i in range(8):
        choose_turn(r, i)
    handler = ChatService(db, "w", "a", SimpleNamespace(provider_id="isolated", model_id="offline"), tenant_id="t",
                          context_builder=ContextBuilder(db, MemoryRouter(MemoryHybridRetriever(db))))
    def observe():
        block = handler._recall_turn_memory("s4", "讲解数据库主键", token_budget=limit)[0] or ""
        handler._check_memory_before_send()
        assert estimate_tokens(block) <= limit
        return dict(bytes=len(block.encode()), presentation="diagram_first" in block)
    report["implicit"] = {"on":observe()}
    with monkeypatch.context() as m:
        m.setattr(behavior, "turn_adaptation", lambda *a, **k: None)
        report["implicit"]["off"] = observe()
    assert report["implicit"]["on"]["presentation"] and not report["implicit"]["off"]["presentation"]
    # Deleting required support edges is not a legal graph ablation. Only optional expansion may be removed.
    report["optional_expansion"] = "not applicable: no optional retrieval expansion; mandatory provenance retained"
    root, label = os.getenv("LEARNGRAPH_MEMORY_ACCEPTANCE"), os.getenv("LEARNGRAPH_MEMORY_TRIAL")
    if root and label:
        with (Path(root) / "logs" / f"{label}-ablations.json").open("x", encoding="utf8") as out:
            json.dump(report, out, ensure_ascii=False, indent=2)


@pytest.mark.parametrize("mutation", ["workspace", "session", "recall", "learning", "branch", "forget", "actor"])
def test_raw_history_cannot_reintroduce_a_withdrawn_root(replay, mutation):
    r, db = replay, replay.db
    text = "我的课程代号是千帆单元。"
    record = db.get(MemoryRecord, r.extract(text, key="root", kind="semantic_memory").result_memory_id)
    db.add_all([Message(id="echo", workspace_id="w", session_id="s", parent_message_id="root", role="assistant",
                         content="千帆单元的课程", status="completed"),
                Message(id="private", workspace_id="w", session_id="s", role="user", status="completed",
                         content="不要记住临时代号。"),
                Message(id="control", workspace_id="w", session_id="s", role="user", status="completed",
                         content="练习册编号是对照。")])
    r.checkpoint()
    def search():
        return r.service.search_conversation_history(query="千帆", session_id="s")["hits"]
    assert {hit["message_id"] for hit in search()} == {"root", "echo"}
    session = db.get(ChatSession, "s")
    if mutation == "forget":
        forget(r, record)
    elif mutation == "branch":
        session.parent_session_id = "s2"
        session.writeback_policy = "manual_only"
    elif mutation == "actor":
        r.service.actor_id = "other"
    elif mutation == "workspace":
        r.policy(workspace_enabled=False)
    else:
        setattr(session, {"recall":"memory_recall_enabled", "session":"memory_enabled", "learning":"memory_learning_enabled"}[mutation], False)
    r.checkpoint()
    assert search() == []
    with pytest.raises(AppError) as gone:
        r.service.read_conversation_segment(session_id="s", around_message_id="root")
    assert gone.value.status_code == 404
    if mutation == "forget":
        assert db.get(Message, "root").content == text
        assert [m["message_id"] for m in r.service.read_conversation_segment(session_id="s")["messages"]] == ["control"]
        assert not r.service.search_conversation_history(query="临时代号")["hits"]
        assert r.service.search_conversation_history(query="练习册编号")["hits"]
        assert not db.get(MemoryEvidence, "ev-root").excerpt
        from app.services.memory_enhancement import _user_evidence_for_messages
        assert not _user_evidence_for_messages(db, "w", [db.get(Message, "root")])


@pytest.mark.parametrize("action", ["edit", "permission", "forget"])
def test_agent_history_delivery_rechecks_authorized_sources(replay, action):
    from types import SimpleNamespace
    from unittest.mock import MagicMock
    from app.services.agent_runtime import AgentToolRuntime
    from app.services.chat import ChatService
    from app.services.memory_history import HistoryAccess
    from app.services.session_retrieval import SessionRetrievalService
    r, db = replay, replay.db
    row = db.get(MemoryRecord, r.extract("我的课程代号是千帆单元。", key="root", kind="semantic_memory").result_memory_id)
    runtime = AgentToolRuntime(workspace_id="w", actor_id="a", extensions=MagicMock(db=db), search_provider=None,
        sandbox=None, sandbox_authorized=False, memory_tools=r.service,
        session_retrieval=SessionRetrievalService(db, r.service.workspace, "a", HistoryAccess(db, r.service.workspace, "a").authorization))
    handler = ChatService(db, "w", "a", SimpleNamespace(provider_id="isolated", model_id="offline"), tenant_id="t")
    for name, args in [("search_conversation_history", {"session_id":"s", "query":"千帆"}),
                       ("read_conversation_segment", {"session_id":"s", "around_message_id":"root"}),
                       ("create_conversation_link", {"session_id":"s", "message_id":"root"}),
                       ("search_session_fragments", {"scope":"workspace", "query":"千帆", "reason":"verify_memory"})]:
        content, meta, _ = runtime.execute({"id":"test-"+name, "function":{"name":name, "arguments":json.dumps(args)}},
                                           allowed_domains=[], chat_session_id="s2")
        assert meta["status"] == "completed" and "千帆" in content, (name, content, meta)
        assert "_history_check" not in content and "_history_check" in meta
        handler._capture_history_check(meta)
        assert "_history_check" not in meta
    handler._check_memory_before_send()
    if action == "edit":
        db.get(Message, "root").content = "已更正。"
    elif action == "permission":
        db.get(ChatSession, "s").memory_recall_enabled = False
    else:
        forget(r, row)
    r.checkpoint()
    with pytest.raises(AppError) as denied:
        handler._check_memory_before_send()
    assert denied.value.code == "memory_context_changed"


@pytest.mark.parametrize("kind", ["evidence", "timeline", "episode"])
def test_tool_history_rechecks_each_derived_result_before_send(replay, kind):
    from types import SimpleNamespace
    from unittest.mock import MagicMock
    from app.domain.memory_event_models import ConversationEpisode
    from app.services.agent_runtime import AgentToolRuntime
    from app.services.chat import ChatService
    r, db = replay, replay.db
    row = db.get(MemoryRecord, r.extract("我的课程代号是千帆单元。", key="root", kind="semantic_memory").result_memory_id)
    if kind == "episode":
        db.add(ConversationEpisode(id="ep", stream_id="ep-stream", content_hash="h", head_event_id="head",
            tenant_id="t", workspace_id="w", subject_user_id="a", conversation_id="s", title="记录",
            summary="千帆单元", source_message_refs_json=["root"], started_at=DAY, status="closed"))
    else:
        row.event_at = DAY
    r.checkpoint()
    runtime = AgentToolRuntime(workspace_id="w", actor_id="a", extensions=MagicMock(db=db), search_provider=None,
        sandbox=None, sandbox_authorized=False, memory_tools=r.service)
    handler = ChatService(db, "w", "a", SimpleNamespace(provider_id="isolated", model_id="offline"), tenant_id="t")
    tool, args = (("get_memory_evidence", {"memory_id":row.id}) if kind == "evidence" else
                  ("query_memory_timeline", {"time_query":"2026年12月1日", "timezone_name":"UTC"}))
    def invoke():
        return runtime.execute({"id":"history", "function":{"name":tool, "arguments":json.dumps(args)}},
                               allowed_domains=[], chat_session_id="s2")
    content, meta, _ = invoke()
    assert meta["status"] == "completed" and "千帆" in content, (content, meta)
    assert "_history_check" in meta and "_history_check" not in content and "structured_payload" not in content
    handler._capture_history_check(meta)
    handler._check_memory_before_send()
    if kind == "episode":
        db.get(ConversationEpisode, "ep").summary = "已修订"
    else:
        db.get(ChatSession, "s").memory_recall_enabled = False
    r.checkpoint()
    with pytest.raises(AppError) as denied:
        handler._check_memory_before_send()
    assert denied.value.code == "memory_context_changed"
    assert "千帆" not in invoke()[0]


@pytest.mark.parametrize("mutation", ["binding", "sender", "capsule", "message"])
def test_channel_admission_cannot_follow_a_rebound_session(replay, mutation):
    from app.services.memory_governance import SendDependencies, current_read_fence
    from app.services.memory_safety import origin_revoked
    r, db = replay, replay.db
    channel = db.get(ChatSession, "s")
    channel.context_capsule = {"im_channel": "feishu", "im_binding_id": "first"}
    binding = IMBinding(id="first", connection="feishu:test", sender="person", user_id="a", workspace_id="w", session_id="s")
    text = "我喜欢简洁讲解。"
    message = Message(id="room-source", workspace_id="w", session_id="s", role="user", status="completed", content=text,
        provider_trace={"channel_source": {"binding": binding.id, "sender": digest(binding.sender), "authored": digest(text)}})
    db.add_all([binding, message])
    db.flush()
    db.add(MemoryEvidence(id="ev-room-source", workspace_id="w", source_kind="user_statement", source_id=message.id,
        message_id=message.id, authorship="user", profile_eligible=True, excerpt=text, content_hash=sha256(text.encode()).hexdigest()))
    r.checkpoint()
    issued = r.extract(text, key=message.id)
    row = db.get(MemoryRecord, issued.result_memory_id)
    assert row and not origin_revoked(db, row)
    assert r.service.management_counts()["total"] == 1
    query = "解释主键"
    view = r.package(query).view
    assert row.id in {m.target_id for m in view.injected_memories}
    assert row.id not in {m.target_id for m in r.package(query, session="s2").view.injected_memories}
    selection = SendDependencies.capture(view, query, ["db"])
    assert current_read_fence(db, USER, "s", selection)
    if mutation == "binding":
        db.delete(binding)
        db.flush()
        db.add(IMBinding(id="second", connection="feishu:test", sender="person", user_id="a", workspace_id="w", session_id="s"))
        channel.context_capsule = {"im_channel": "feishu", "im_binding_id": "second"}
    elif mutation == "sender":
        binding.sender = "different"
    elif mutation == "message":
        message.provider_trace = {"channel_source": {"binding": "first", "sender": digest("different"), "authored": digest(text)}}
    else:
        channel.context_capsule = {}
    r.checkpoint()
    assert origin_revoked(db, row)
    assert current_read_fence(db, USER, "s", selection) is None
    assert row.id not in {m.target_id for m in r.package(query).view.injected_memories}
    with pytest.raises(AppError) as error:
        r.service.get_memory_evidence(row.id)
    assert error.value.status_code == 404
    assert not r.service.management_counts()["total"]


@pytest.mark.parametrize("mutation", ["expired", "source", "grade", "file"])
def test_selected_sources_rechecked_even_when_policy_and_epoch_are_unchanged(replay, mutation):
    from app.services.memory_governance import SendDependencies, current_read_fence
    from app.domain.models import FileRecord
    r, db = replay, replay.db
    item = r.extract("我喜欢简洁讲解。")
    row = db.get(MemoryRecord, item.result_memory_id)
    if mutation == "file":
        doc = FileRecord(id="doc", workspace_id="w", original_name="notes.txt", object_key="test", size_bytes=5, sha256="v1")
        db.add(doc)
        db.flush()
        row = db.get(MemoryRecord, r.service.create(MemoryCreateRequest(title="主键", content="主键用于标识记录。" )).id)
        db.add(MemoryEvidence(id="file", workspace_id="w", source_kind="file_revision", source_id="doc",
            file_id=doc.id, authorship="user", content_hash=doc.sha256))
        row.evidence_ids = ["file"]
    if mutation == "grade":
        r.evidence("graded", 1)
        r.state()
    r.checkpoint()
    q = "解释主键"
    view = r.package(q).view
    assert row.id in {m.target_id for m in view.injected_memories}
    selection = SendDependencies.capture(view, q, ["db"])
    expected = read_fence(db, USER, "s")
    assert expected and current_read_fence(db, USER, "s", selection) == expected
    if mutation == "expired":
        row.valid_until = utc_now()-timedelta(seconds=1)
    elif mutation == "source":
        db.get(Message, "statement").content = "我在学习数据库。"
    elif mutation == "grade":
        assert selection.learning
        r.evidence("other", 0, day=2)
        r.state()
    else:
        doc.sha256 = "v2"
    r.checkpoint()
    assert read_fence(db, USER, "s") == expected
    assert current_read_fence(db, USER, "s", selection) is None


def test_wal_reader_cannot_send_after_committed_revocation(replay):
    from types import SimpleNamespace
    from app.services.chat import ChatService
    r = replay
    r.extract("我喜欢简洁讲解。")
    r.checkpoint()
    with Session(r.db.get_bind()) as reader:
        reader.connection().exec_driver_sql("BEGIN")
        old = read_fence(reader, USER, "s")
        assert old
        r.policy(session_id="s", session_enabled=False)
        assert read_fence(reader, USER, "s") == old
        with pytest.raises(AppError) as err:
            ChatService._check_memory_before_send(SimpleNamespace(db=reader, _memory_send_guard=(USER, "s", old)))
        assert err.value.code == "memory_context_changed"


def test_late_projection_checks_authority_without_turning_pause_into_delete(replay, monkeypatch):
    from unittest.mock import Mock
    from app.domain.memory_event_models import MemoryProjectionOutbox
    from app.services import memory_provider_projector as providers
    from app.core.config import get_settings
    r, db = replay, replay.db
    item = r.extract("我喜欢简洁讲解。")
    row = db.get(MemoryRecord, item.result_memory_id)
    job = db.scalar(select(MemoryProjectionOutbox).where(MemoryProjectionOutbox.aggregate_id == row.id,
        MemoryProjectionOutbox.projection_kind == "markdown"))
    assert job.status == "succeeded"
    job.payload_json = {**job.payload_json, "force_projection": True}
    r.checkpoint()
    provider = Mock(wraps=r.service.provider, provider_id=r.service.provider.provider_id, remote_capability=False)
    monkeypatch.setattr(providers, "memory_provider_for_workspace", lambda *args: provider)
    worker = providers.MemoryProviderProjector(db, get_settings())
    worker.handle(job)
    assert provider.upsert.call_count == 1
    r.policy(workspace_enabled=False)
    worker.handle(job)
    assert provider.upsert.call_count == 1 and not provider.delete.called
    r.policy(workspace_enabled=True)
    db.get(Message, "statement").content = "我改变了想法。"
    r.checkpoint()
    worker.handle(job)
    assert provider.upsert.call_count == 1
    forget(r, row)
    worker.handle(job)
    assert provider.upsert.call_count == 1 and provider.delete.called
