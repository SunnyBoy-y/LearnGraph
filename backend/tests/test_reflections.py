from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session

from app.api.routers import reflections as reflections_router
from app.core.database import Base
from app.domain.memory_event_models import ConversationEpisode
from app.domain.models import (
    ChatSession,
    Goal,
    Graph,
    GraphNode,
    MemoryRecord,
    Message,
    Project,
    Tenant,
    User,
    Workspace,
    WorkspaceSetting,
)
from app.domain.reflection_models import ReflectionMemoryCandidate, ReflectionReport
from app.domain.schemas.reflections import (
    ReflectionGenerateRequest,
    ReflectionNotesUpdateRequest,
    ReflectionPreferenceUpdateRequest,
)
from app.services.reflections import ReflectionService, run_due_auto_reflections
from app.services.experimental_features import LIVING_AGENT_EXPERIMENT_KEY


@pytest.fixture
def reflection_db():
    engine = create_engine("sqlite:///:memory:")

    @event.listens_for(engine, "connect")
    def _fk(connection, _):
        connection.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine)
    with Session(engine) as db:
        tenant = Tenant(id="t1", name="Test Tenant")
        user = User(
            id="u1",
            tenant_id="t1",
            username="alice",
            username_normalized="alice",
            password_hash="x",
            display_name="Alice",
        )
        ws = Workspace(id="ws1", tenant_id="t1", owner_user_id="u1", name="LearnGraph WS")
        db.add_all([tenant, user, ws])
        db.commit()
        yield db


def _seed_day_activity(db: Session, day_utc: datetime) -> dict[str, str]:
    project = Project(id="proj1", workspace_id="ws1", title="LearnGraph 界面优化")
    goal = Goal(
        id="goal1",
        workspace_id="ws1",
        title="LearnGraph 界面优化与架构收敛",
        raw_prompt="优化界面与大文件上下文管理",
        status="active",
    )
    graph = Graph(id="graph1", workspace_id="ws1", goal_id="goal1", title="Agent 架构设计", status="published")
    node = GraphNode(
        id="node1",
        workspace_id="ws1",
        graph_id="graph1",
        label="上下文预算管理",
        description="按需读取与工具结果卸载",
        mastery_stars=4,
        retrieval_state="verified",
        created_at=day_utc,
        updated_at=day_utc,
    )
    s1 = ChatSession(
        id="sess1",
        workspace_id="ws1",
        project_id="proj1",
        goal_id="goal1",
        title="LearnGraph 界面优化讨论",
        activity_summary="收敛学习图谱为高效率树形结构",
        created_at=day_utc,
        updated_at=day_utc,
    )
    s2 = ChatSession(
        id="sess2",
        workspace_id="ws1",
        graph_id="graph1",
        title="大文件上下文预算管理",
        activity_summary="按需读取与工具结果卸载思路",
        created_at=day_utc + timedelta(hours=1),
        updated_at=day_utc + timedelta(hours=1),
    )
    m1 = Message(
        id="msg1",
        workspace_id="ws1",
        session_id="sess1",
        role="user",
        content="我决定减少无意义的视图切换，回归高效率的树形结构，但这个交互还要待验证。",
        created_at=day_utc,
        updated_at=day_utc,
    )
    m2 = Message(
        id="msg2",
        workspace_id="ws1",
        session_id="sess1",
        role="assistant",
        content="同意，单一高效率树形视图能显著降低切换成本。",
        created_at=day_utc + timedelta(minutes=2),
        updated_at=day_utc + timedelta(minutes=2),
    )
    m3 = Message(
        id="msg3",
        workspace_id="ws1",
        session_id="sess2",
        role="user",
        content="大文件处理采用按需读取、上下文预算管理和工具结果卸载方案。",
        created_at=day_utc + timedelta(hours=1),
        updated_at=day_utc + timedelta(hours=1),
    )
    ep1 = ConversationEpisode(
        id="ep1",
        stream_id="stream-ep1",
        tenant_id="t1",
        subject_user_id="u1",
        workspace_id="ws1",
        conversation_id="sess1",
        title="学习图谱视图收敛",
        summary="明确采用单一高效率树形结构，减少冗余入口。",
        decisions_json=[{"decision": "学习图谱回归单一高效率树形结构"}],
        open_questions_json=[{"question": "移动端侧边栏折叠交互是否流畅？"}],
        content_hash="hash1",
        head_event_id="evt1",
        created_at=day_utc,
        updated_at=day_utc,
    )
    db.add_all([project, goal, graph, node, s1, s2, m1, m2, m3, ep1])
    db.commit()
    return {"s1": s1.id, "s2": s2.id, "node1": node.id}


def test_daily_reflection_insufficient_activity_does_not_fabricate(reflection_db: Session):
    svc = ReflectionService(reflection_db, "ws1", "u1")
    report = svc.generate(ReflectionGenerateRequest(period_type="daily", period_key="2026-11-20"))
    assert report.status == "insufficient_activity"
    assert report.activity_level == "empty"
    assert report.stats.session_count == 0
    assert report.candidates == []
    assert report.roast_text == ""


def test_daily_weekly_monthly_and_memory_feedback_loop(reflection_db: Session):
    day_utc = datetime(2026, 11, 29, 6, 0, tzinfo=timezone.utc)
    ids = _seed_day_activity(reflection_db, day_utc)
    svc = ReflectionService(reflection_db, "ws1", "u1")

    # 1. Daily reflection with programmatic stats, evidence, quote, knowledge footprint, and candidates
    daily = svc.generate(
        ReflectionGenerateRequest(period_type="daily", period_key="2026-11-29", style="humorous_friend")
    )
    assert daily.status == "ready"
    assert daily.stats.session_count == 2
    assert daily.stats.knowledge_nodes_touched == 1
    assert sum(area.percentage for area in daily.focus_areas) == 100
    assert len(daily.takeaways) >= 2
    assert daily.daily_quote is not None
    assert daily.memorable_moment is not None
    assert len(daily.knowledge_footprint) == 1
    assert len(daily.evidence_refs) >= 2
    assert len(daily.candidates) >= 1
    # Candidate must carry real evidence and not contain AI roast text
    assert all(len(c.evidence_refs) >= 1 for c in daily.candidates)
    assert all(daily.roast_text not in c.content for c in daily.candidates)

    # 2. Confirm candidate memory -> writes real MemoryRecord in workspace
    candidate_id = daily.candidates[0].id
    confirmed = svc.confirm_candidates(daily.id, [candidate_id])
    assert candidate_id in confirmed.confirmed_ids
    assert len(confirmed.created_memory_ids) == 1
    mem_row = reflection_db.scalar(
        select(MemoryRecord).where(MemoryRecord.id == confirmed.created_memory_ids[0])
    )
    assert mem_row is not None
    assert mem_row.source == "user_reflection_confirmed"

    # 3. Manual notes + regenerate bumps revision and incorporates note
    updated = svc.update_notes(
        daily.id,
        ReflectionNotesUpdateRequest(manual_notes="晚上线下读完了分布式系统论文第三章。", regenerate=True),
    )
    assert updated.revision == 2
    assert "分布式系统论文" in updated.manual_notes_text

    # 4. Excluded session preference removes that session from reflection stats
    svc.update_preferences(
        ReflectionPreferenceUpdateRequest(
            default_style="sharp",
            excluded_session_ids=[ids["s2"]],
        )
    )
    regenerated = svc.generate(
        ReflectionGenerateRequest(period_type="daily", period_key="2026-11-29", force=True)
    )
    assert regenerated.style == "sharp"
    assert regenerated.stats.session_count == 1
    assert ids["s2"] not in regenerated.source_session_ids

    # 5. Weekly & Monthly reflections
    weekly = svc.generate(ReflectionGenerateRequest(period_type="weekly", period_key="2026-W48"))
    assert weekly.status == "ready"
    assert weekly.period_type == "weekly"
    assert len(weekly.weekly_loops) >= 1

    monthly = svc.generate(ReflectionGenerateRequest(period_type="monthly", period_key="2026-11"))
    assert monthly.status == "ready"
    assert monthly.period_type == "monthly"
    assert len(monthly.letter_text) > 20
    assert len(monthly.goal_drift) >= 1

    # 6. Calendar & Timeline & Follow-up chat session
    cal = svc.get_calendar(year=2026, month=11)
    day29 = next(d for d in cal.days if d.date == "2026-11-29")
    assert day29.has_report is True
    assert day29.report_id == daily.id

    timeline = svc.get_timeline(limit=10)
    assert len(timeline.items) >= 3

    followup = svc.create_followup_session(daily.id, "你为什么会对我做出这个评价？")
    created_sess = reflection_db.scalar(select(ChatSession).where(ChatSession.id == followup.session_id))
    assert created_sess is not None
    assert created_sess.context_capsule.get("reflection_report_id") == daily.id


def test_auto_reflection_scheduler_respects_opt_in_and_dedup(reflection_db: Session):
    day_utc = datetime(2026, 11, 29, 6, 0, tzinfo=timezone.utc)
    _seed_day_activity(reflection_db, day_utc)
    svc = ReflectionService(reflection_db, "ws1", "u1")

    # Default is auto_enabled=False -> should generate 0
    assert run_due_auto_reflections(reflection_db, now=datetime(2026, 11, 29, 14, 30, tzinfo=timezone.utc)) == 0

    # Opt-in at 22:00 Asia/Shanghai (14:00 UTC)
    svc.update_preferences(
        ReflectionPreferenceUpdateRequest(auto_enabled=True, generation_time="22:00", timezone_name="Asia/Shanghai")
    )
    # Before 22:00 local (13:30 UTC = 21:30 CST) -> 0
    assert run_due_auto_reflections(reflection_db, now=datetime(2026, 11, 29, 13, 30, tzinfo=timezone.utc)) == 0
    # After 22:00 local on Sunday 2026-11-29 (14:30 UTC = 22:30 CST) -> daily + weekly = 2
    count = run_due_auto_reflections(reflection_db, now=datetime(2026, 11, 29, 14, 30, tzinfo=timezone.utc))
    assert count == 2
    # Running again same day does not duplicate
    assert run_due_auto_reflections(reflection_db, now=datetime(2026, 11, 29, 14, 45, tzinfo=timezone.utc)) == 0


def test_reflection_routes_are_mounted_on_fastapi_app():
    test_app = FastAPI()
    test_app.include_router(reflections_router.router, prefix="/api/v1")
    paths = set(test_app.openapi()["paths"].keys())
    expected = {
        "/api/v1/reflections/preferences",
        "/api/v1/reflections/calendar",
        "/api/v1/reflections/timeline",
        "/api/v1/reflections/generate",
        "/api/v1/reflections/{report_id}",
        "/api/v1/reflections/{report_id}/notes",
        "/api/v1/reflections/{report_id}/candidates/confirm",
        "/api/v1/reflections/{report_id}/candidates/{candidate_id}/dismiss",
        "/api/v1/reflections/{report_id}/follow-up",
        "/api/v1/reflections/{report_id}/share",
        "/api/v1/reflections/{report_id}/strategies/{changeset_id}/apply",
        "/api/v1/reflections/{report_id}/strategies/{changeset_id}/rollback",
    }
    assert expected.issubset(paths)


def test_autonomous_diary_blocks_agent_only_day_and_generic_loop_filter(reflection_db: Session):
    reflection_db.add(WorkspaceSetting(workspace_id="ws1", key=LIVING_AGENT_EXPERIMENT_KEY, value=True))
    reflection_db.commit()
    from app.domain.living_agent_models import AgentActivityLog, AgentIntention

    day_utc = datetime(2026, 11, 28, 6, 0, tzinfo=timezone.utc)
    # Agent had a real autonomous exploration while user was offline
    reflection_db.add(
        AgentActivityLog(
            id="act-1",
            workspace_id="ws1",
            user_id="u1",
            activity_type="exploration",
            title="研究 Three.js 沙箱离线加载方案",
            summary="测试了本地 vendor bundle 的打包体积与加载耗时。",
            delivery_status="not_sent",
            created_at=day_utc,
            updated_at=day_utc,
        )
    )
    reflection_db.commit()

    svc = ReflectionService(reflection_db, "ws1", "u1")
    solo_day = svc.generate(ReflectionGenerateRequest(period_type="daily", period_key="2026-11-28"))
    assert solo_day.status == "ready"
    assert solo_day.perspectives_used == ["me"]
    assert solo_day.author_name.endswith("的观察日记")
    assert len(solo_day.blocks) >= 1
    assert any(ref.ref_type == "agent_activity" for ref in solo_day.continuity_refs)

    # Next day with generic titles like 侧边对话 / 学习助手 should NOT trigger mechanical loops
    day2 = datetime(2026, 11, 29, 6, 0, tzinfo=timezone.utc)
    reflection_db.add_all(
        [
            ChatSession(id="g1", workspace_id="ws1", title="侧边对话", created_at=day2, updated_at=day2),
            ChatSession(id="g2", workspace_id="ws1", title="侧边对话", created_at=day2 + timedelta(minutes=5), updated_at=day2 + timedelta(minutes=5)),
            ChatSession(id="g3", workspace_id="ws1", title="学习助手", created_at=day2 + timedelta(minutes=10), updated_at=day2 + timedelta(minutes=10)),
            ChatSession(id="g4", workspace_id="ws1", title="学习助手", created_at=day2 + timedelta(minutes=15), updated_at=day2 + timedelta(minutes=15)),
            Message(id="gm1", workspace_id="ws1", session_id="g1", role="user", content="帮我看看流式 HTML 怎么渲染", created_at=day2, updated_at=day2),
        ]
    )
    reflection_db.commit()

    day2_report = svc.generate(ReflectionGenerateRequest(period_type="daily", period_key="2026-11-29"))
    assert day2_report.status == "ready"
    loop_topics = {lp.topic for lp in day2_report.weekly_loops}
    assert "侧边对话" not in loop_topics
    assert "学习助手" not in loop_topics
    assert any(ref.ref_type == "prior_diary" and ref.ref_id == solo_day.id for ref in day2_report.continuity_refs)

    # Share gracefully reports channel_not_ready with ready-to-send snippet when IM is unbound
    share_res = svc.share_report(day2_report.id, channel="wechat")
    assert share_res.status == "channel_not_ready"
    assert len(share_res.delivered_text) > 10

    # Autonomous intention persistence + RSI strategy apply & rollback
    intentions = svc._persist_autonomous_intentions(
        report=reflection_db.get(ReflectionReport, day2_report.id),
        raw_intentions=[
            {
                "title": "研究沙箱中的 Three.js 预置依赖与离线加载方案",
                "motivation_note": "让交互式作品在不依赖外部 CDN 时也能稳定运行",
                "kind": "explore_topic",
                "topic_key": "threejs_offline_sandbox",
                "estimated_tokens": 3500,
            }
        ],
        self_state=svc._collect_activity(
            period_type="daily",
            period_key="2026-11-29",
            period_start=day2 - timedelta(hours=6),
            period_end=day2 + timedelta(hours=18),
            excluded_session_ids=set(),
            manual_notes="",
        )["self_state"],
        activity={"source_session_ids": ["g1"]},
    )
    assert len(intentions) == 1
    assert intentions[0]["decision"] == "pending"
    assert intentions[0]["status_label"] == "待执行"
    saved_intent = reflection_db.get(AgentIntention, intentions[0]["id"])
    assert saved_intent is not None and saved_intent.origin == "reflection_diary"

    strategies = svc._persist_strategy_proposals(
        report=reflection_db.get(ReflectionReport, day2_report.id),
        raw_proposals=[
            {
                "policy_key": "prefer_interactive_demo",
                "title": "讲解抽象技术时优先提供可交互 Demo",
                "summary": "用户在流式 HTML 讨论中直接要求交互模拟器来理解渲染节奏。",
                "executor_type": "prompt",
                "instruction_md": "讲解抽象前端或系统原理时，优先给出可操作的最小交互示例再补充概念定义。",
                "confidence": 0.82,
            }
        ],
    )
    reflection_db.commit()
    assert len(strategies) == 1
    cs_id = strategies[0]["changeset_id"]
    assert cs_id is not None
    assert strategies[0]["status"] == "validated"

    applied = svc.apply_strategy_proposal(day2_report.id, cs_id)
    assert applied.status == "applied"
    rolled = svc.rollback_strategy_proposal(day2_report.id, cs_id)
    assert rolled.status == "rolled_back"


def test_generative_journal_document_normalization_and_varied_days(reflection_db: Session):
    svc = ReflectionService(reflection_db, "ws1", "u1")

    # 1. Quiet light day (1 session, 1 message) -> minimal quiet_note without forced stats wall
    quiet_day = datetime(2026, 12, 3, 6, 0, tzinfo=timezone.utc)
    reflection_db.add_all(
        [
            ChatSession(id="q1", workspace_id="ws1", title="随手聊聊", created_at=quiet_day, updated_at=quiet_day),
            Message(id="qm1", workspace_id="ws1", session_id="q1", role="user", content="今天看了一会儿书", created_at=quiet_day, updated_at=quiet_day),
        ]
    )
    reflection_db.commit()

    quiet_report = svc.generate(ReflectionGenerateRequest(period_type="daily", period_key="2026-12-03"))
    assert quiet_report.journal_document is not None
    assert quiet_report.journal_document.layout == "quiet_note"
    assert quiet_report.journal_document.theme == "minimal"
    assert all(b.kind != "metrics_strip" for b in quiet_report.journal_document.content_blocks)

    # 2. Rich exploration day (3 sessions) -> editorial_split magazine layout
    rich_day = datetime(2026, 12, 4, 6, 0, tzinfo=timezone.utc)
    for idx, title in enumerate(["流式 HTML 渲染原理", "ITSM 服务管理笔记", "Three.js 第一人称沙盒"]):
        sid = f"r-{idx}"
        reflection_db.add(ChatSession(id=sid, workspace_id="ws1", title=title, created_at=rich_day + timedelta(hours=idx), updated_at=rich_day + timedelta(hours=idx)))
        reflection_db.add(Message(id=f"rm-{idx}-u", workspace_id="ws1", session_id=sid, role="user", content=f"我们来深入拆解 {title}", created_at=rich_day + timedelta(hours=idx), updated_at=rich_day + timedelta(hours=idx)))
        reflection_db.add(Message(id=f"rm-{idx}-a", workspace_id="ws1", session_id=sid, role="assistant", content=f"好的，这里有一个 {title} 的交互示例。", created_at=rich_day + timedelta(hours=idx, minutes=1), updated_at=rich_day + timedelta(hours=idx, minutes=1)))
    reflection_db.commit()

    rich_report = svc.generate(ReflectionGenerateRequest(period_type="daily", period_key="2026-12-04"))
    assert rich_report.journal_document is not None
    assert rich_report.journal_document.layout == "editorial_split"
    assert rich_report.journal_document.theme == "paper"
    assert rich_report.journal_document.layout != quiet_report.journal_document.layout

    # 3. AI-authored journal_document normalization sanitizes SVG/HTML and preserves nested two_column
    activity = svc._collect_activity(
        period_type="daily",
        period_key="2026-12-04",
        period_start=rich_day - timedelta(hours=6),
        period_end=rich_day + timedelta(hours=18),
        excluded_session_ids=set(),
        manual_notes="",
    )
    normalized = svc._normalize_synthesized_output(
        parsed={
            "headline": "本来只想学点东西，结果造了一个世界。",
            "summary": "从流式 HTML 到 Three.js。",
            "narrative_form": "magazine",
            "journal_document": {
                "title": "本来只想学点东西，结果造了一个世界。",
                "theme": "paper",
                "layout": "editorial_split",
                "issue_label": "个人回顾 / 029",
                "reading_note": "来自今天的学习与探索记录",
                "content_blocks": [
                    {
                        "kind": "two_column",
                        "data": {
                            "ratio": "wide_left",
                            "left": [{"kind": "prose", "markdown": "今天的探索路线多少有点离谱。"}],
                            "right": [
                                {
                                    "kind": "illustration",
                                    "svg": '<svg viewBox="0 0 100 100" onload="alert(1)"><script>alert(2)</script><rect width="100" height="100"/></svg>',
                                }
                            ],
                        },
                    },
                    {
                        "kind": "html_canvas",
                        "html": "<div><script>evil()</script><p>safe note</p></div>",
                    },
                    {
                        "kind": "timeline",
                        "data": {"items": [{"time": "10:00", "title": "流式 HTML", "detail": "做了对比模拟器"}]},
                    },
                ],
            },
        },
        period_type="daily",
        period_key="2026-12-04",
        activity=activity,
        memory_feedback_enabled=True,
    )
    jdoc = normalized["payload"]["journal_document"]
    assert jdoc["issue_label"] == "个人回顾 / 029"
    assert len(jdoc["content_blocks"]) == 3
    right_svg = jdoc["content_blocks"][0]["data"]["right"][0]["svg"]
    assert "<script" not in right_svg.lower()
    assert "onload" not in right_svg.lower()
    assert "<script" not in jdoc["content_blocks"][1]["html"].lower()


def test_seven_consecutive_days_generate_distinct_matching_expressions(reflection_db: Session):
    """Acceptance check: 7 consecutive days produce varied forms/layouts matching actual activity."""
    svc = ReflectionService(reflection_db, "ws1", "u1")
    base = datetime(2026, 12, 10, 4, 0, tzinfo=timezone.utc)
    scenarios = [
        # Day 1: light quiet day
        ("2026-12-10", [("随便聊聊", ["今天散了会儿步"])], "", []),
        # Day 2: rich exploration day (3 topics -> magazine / editorial_split)
        (
            "2026-12-11",
            [
                ("流式 HTML 渲染", ["做一个流式渲染模拟器"]),
                ("ITSM 服务台", ["整理事件与变更流程"]),
                ("Three.js 沙盒", ["做一个第一人称方块世界"]),
            ],
            "",
            [],
        ),
        # Day 3: heavy multi-session day right after magazine (4 topics -> timeline_story)
        (
            "2026-12-12",
            [
                ("早上排查缓存", ["查看缓存命中率"]),
                ("中午讨论路由", ["简化页面切换路径"]),
                ("下午压测并发", ["记录响应延迟分布"]),
                ("晚上复盘日志", ["汇总错误码归因"]),
            ],
            "",
            [],
        ),
        # Day 4: reflective day with manual offline notes (-> essay / letter)
        (
            "2026-12-13",
            [("阅读方法论", ["如何定义足够好的验收标准"])],
            "线下整理了半小时读书笔记，决定下周只收敛两个核心模块。",
            [],
        ),
        # Day 5: loop/busy day with repeated topic (-> sharp_review + cycle diagram)
        (
            "2026-12-14",
            [
                ("侧边栏信息密度优化", ["先改一版导航间距"]),
                ("侧边栏信息密度优化", ["再调一下折叠态表现"]),
                ("侧边栏信息密度优化", ["又觉得图标层级还能再改"]),
            ],
            "",
            [],
        ),
        # Day 6: standard observation day (2 full sessions)
        (
            "2026-12-15",
            [
                ("向量检索调优", ["测试召回率", "对比重排阈值", "记录评估结果"]),
                ("提示词结构梳理", ["去掉冗余约束", "保留核心原则"]),
            ],
            "",
            [],
        ),
        # Day 7: another quiet light day
        ("2026-12-16", [("午间随笔", ["今天只翻了两页资料"])], "", []),
    ]

    generated_forms: list[str] = []
    generated_layouts: list[str] = []
    generated_block_signatures: list[tuple[str, ...]] = []

    for day_offset, (day_key, sessions_spec, manual_notes, _extra) in enumerate(scenarios):
        day_dt = base + timedelta(days=day_offset)
        for s_idx, (title, msgs) in enumerate(sessions_spec):
            sid = f"d7-{day_offset}-{s_idx}"
            s_dt = day_dt + timedelta(hours=s_idx)
            reflection_db.add(
                ChatSession(
                    id=sid,
                    workspace_id="ws1",
                    title=title,
                    activity_summary=msgs[0],
                    created_at=s_dt,
                    updated_at=s_dt,
                )
            )
            for m_idx, text in enumerate(msgs):
                reflection_db.add(
                    Message(
                        id=f"m7-{day_offset}-{s_idx}-{m_idx}",
                        workspace_id="ws1",
                        session_id=sid,
                        role="user",
                        content=text,
                        created_at=s_dt + timedelta(minutes=m_idx),
                        updated_at=s_dt + timedelta(minutes=m_idx),
                    )
                )
        reflection_db.commit()

        rep = svc.generate(
            ReflectionGenerateRequest(
                period_type="daily",
                period_key=day_key,
                manual_notes=manual_notes or None,
            )
        )
        assert rep.status == "ready"
        assert rep.journal_document is not None
        generated_forms.append(rep.narrative_form)
        generated_layouts.append(rep.journal_document.layout)
        generated_block_signatures.append(
            tuple(b.kind for b in rep.journal_document.content_blocks)
        )

    # Should produce at least 4 distinct narrative forms and 4 distinct block compositions across 7 days
    assert len(set(generated_forms)) >= 4
    assert len(set(generated_layouts)) >= 4
    assert len(set(generated_block_signatures)) >= 4
