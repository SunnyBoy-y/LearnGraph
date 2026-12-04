from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
import tempfile
from unittest import TestCase

from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session
from unittest.mock import patch

from app.core.config import Settings
from app.core.database import Base
from app.core.errors import AppError
from app.api.deps import WorkspaceContext
from app.core.security import Principal
from app.domain.im_models import IMBinding, IMChannelConfig, IMChannelState
from app.domain.living_agent_models import (
    AgentActivityEvent,
    AgentActivityLog,
    AgentAutobiographicalMemory,
    AgentDeliveryOutbox,
    AgentIntention,
    AgentSelfState,
)
from app.domain.models import (
    Artifact,
    ArtifactShareToken,
    ArtifactVersion,
    ChatSession,
    FileRecord,
    Tenant,
    User,
    Workspace,
    WorkspaceSetting,
)
from app.domain.reflection_models import ReflectionReport
from app.domain.schemas.living_agent import (
    ActivityFeedbackRequest,
    HeartbeatTriggerRequest,
    LivingAgentSettingsPatch,
    CompanionOnboardingRequest,
    SocialReflectionRequest,
    SurpriseTriggerRequest,
)
from app.api.routers import living_agent as router
from app.services.living_agent_affect import (
    build_living_agent_prompt_block,
    format_channel_outreach_text,
    update_affect_for_trigger,
)
from app.services.experimental_features import LIVING_AGENT_EXPERIMENT_KEY
from app.services.living_agent_runtime import (
    clear_living_agent_memories,
    decide_pending_intention,
    evaluate_heartbeat_gate,
    flush_delivery_outbox,
    get_living_agent_diary,
    get_or_create_self_state,
    is_within_quiet_hours,
    record_living_agent_event,
    run_heartbeat_cycle,
    run_living_agent_heartbeat_sweep,
    submit_activity_feedback,
    trigger_surprise_gift,
    update_living_agent_settings,
)
from app.services.living_agent_motivation import (
    evolve_interest_after_exploration,
    format_wechat_social_bubbles,
)


class TestLivingAgent(TestCase):
    def test_experiment_gates_sweep_without_overwriting_internal_settings(self) -> None:
        setting = self.db.scalar(select(WorkspaceSetting).where(
            WorkspaceSetting.workspace_id == self.workspace_id,
            WorkspaceSetting.key == LIVING_AGENT_EXPERIMENT_KEY,
        ))
        assert setting is not None
        self.db.delete(setting)
        self.db.commit()
        with self.assertRaises(AppError):
            run_heartbeat_cycle(self.db, self.settings, workspace_id=self.workspace_id,
                                user_id=self.user_id, req=HeartbeatTriggerRequest(force=True))
        self.assertIsNone(self.db.scalar(select(AgentSelfState)))

        state = get_or_create_self_state(self.db, workspace_id=self.workspace_id, user_id=self.user_id)
        state.enabled = True
        self.db.commit()
        with patch("app.core.database.SessionLocal", side_effect=lambda: Session(self.engine)), \
                patch("app.services.living_agent_runtime._run_contextual_creativity") as run:
            self.assertEqual(run_living_agent_heartbeat_sweep(settings=self.settings), {"checked": 0, "woke": 0})
            run.assert_not_called()
            setting = WorkspaceSetting(workspace_id=self.workspace_id, key=LIVING_AGENT_EXPERIMENT_KEY, value=True)
            self.db.add(setting)
            state.enabled = False
            self.db.commit()
            self.assertEqual(run_living_agent_heartbeat_sweep(settings=self.settings), {"checked": 0, "woke": 0})
            run.assert_not_called()
            state.enabled = True
            self.db.commit()
            run.return_value.woke = False
            self.assertEqual(run_living_agent_heartbeat_sweep(settings=self.settings), {"checked": 1, "woke": 0})
            run.assert_called_once()
            setting.value = False
            self.db.commit()
            self.assertEqual(run_living_agent_heartbeat_sweep(settings=self.settings), {"checked": 0, "woke": 0})
            run.assert_called_once()
        self.assertTrue(state.enabled)

    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        root = Path(self.tmpdir.name)
        self.settings = Settings(
            database_url="sqlite://",
            storage_root=root / "storage",
            memory_root=root / "memory",
            living_agent_scheduler_enabled=False,
        )
        self.settings.storage_root.mkdir(parents=True, exist_ok=True)
        self.settings.memory_root.mkdir(parents=True, exist_ok=True)

        self.engine = create_engine("sqlite://")
        Base.metadata.create_all(self.engine)
        self.db = Session(self.engine)

        self.tenant_id = "tenant-1"
        self.user_id = "user-1"
        self.workspace_id = "ws-personal-1"
        self.db.add(Tenant(id=self.tenant_id, name="Test Tenant"))
        self.db.add(
            User(
                id=self.user_id,
                tenant_id=self.tenant_id,
                username="catlover",
                username_normalized="catlover",
                password_hash="hash",
                display_name="Cat Lover",
            )
        )
        self.db.add(
            Workspace(
                id=self.workspace_id,
                tenant_id=self.tenant_id,
                name="个人空间",
                workspace_kind="personal",
                owner_user_id=self.user_id,
            )
        )
        self.db.add(WorkspaceSetting(workspace_id=self.workspace_id, key=LIVING_AGENT_EXPERIMENT_KEY, value=True))
        self.db.commit()
        ws = self.db.get(Workspace, self.workspace_id)
        assert ws is not None
        self.ctx = WorkspaceContext(
            principal=Principal(self.user_id, "catlover", self.tenant_id, "tok-1"),
            workspace=ws,
            permissions=frozenset(),
        )

    def tearDown(self) -> None:
        self.db.close()
        self.engine.dispose()
        self.tmpdir.cleanup()

    def test_self_state_and_quiet_hours_gate(self) -> None:
        state = get_or_create_self_state(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id
        )
        self.assertTrue(state.enabled)
        self.assertEqual(state.quiet_hours_start, "23:00")
        self.assertEqual(state.quiet_hours_end, "08:00")

        # 23:30 Asia/Shanghai == 15:30 UTC -> inside quiet hours
        late_night = datetime(2026, 11, 29, 15, 30, tzinfo=timezone.utc)
        self.assertTrue(is_within_quiet_hours(state, now=late_night))
        ok, reason = evaluate_heartbeat_gate(self.db, state, force=False, now=late_night)
        self.assertFalse(ok)
        self.assertEqual(reason, "quiet_hours")

        # 14:00 Asia/Shanghai == 06:00 UTC -> allowed
        afternoon = datetime(2026, 11, 29, 6, 0, tzinfo=timezone.utc)
        self.assertFalse(is_within_quiet_hours(state, now=afternoon))
        ok2, reason2 = evaluate_heartbeat_gate(self.db, state, force=False, now=afternoon)
        self.assertTrue(ok2)
        self.assertEqual(reason2, "ready")

    def test_heartbeat_executes_exploration_and_gracefully_defers_wechat_without_context_token(self) -> None:
        record_living_agent_event(
            self.db,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            event_type="chat_completed",
            topic="图谱分层布局算法",
        )
        # Configure WeChat without context_token to verify graceful deferral
        cfg = IMChannelConfig(
            id="cfg-wx-1",
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            provider="wechat",
            app_id="wx-bot-1",
            secret_ciphertext="enc",
            secret_algorithm="aes-256-gcm",
            secret_key_provider="local",
            secret_key_version=1,
            enabled=True,
        )
        self.db.add(cfg)
        self.db.add(IMChannelState(config_id=cfg.id, context_token="", session_expired=False))
        self.db.add(
            IMBinding(
                workspace_id=self.workspace_id,
                user_id=self.user_id,
                connection="wechat:wx-bot-1",
                sender="wx-user-1",
            )
        )
        self.db.commit()

        update_living_agent_settings(
            self.db,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            patch=LivingAgentSettingsPatch(proactive_frequency="lively"),
        )

        noon = datetime(2026, 11, 29, 4, 0, tzinfo=timezone.utc)
        result = run_heartbeat_cycle(
            self.db,
            self.settings,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            req=HeartbeatTriggerRequest(force=True, deliver_proactive=True),
            now=noon,
        )
        self.assertTrue(result.woke)
        self.assertEqual(result.gate_reason, "executed")
        self.assertIsNotNone(result.activity)
        assert result.activity is not None
        self.assertEqual(result.activity.activity_type, "explore")
        self.assertEqual(result.activity.artifact_origin, "autonomous_exploration")
        self.assertIsNotNone(result.activity.artifact_id)
        self.assertTrue((result.activity.artifact_share_url or "").startswith("/api/v1/artifact-share/"))
        # WeChat has no context_token -> must defer gracefully rather than crash
        self.assertEqual(result.activity.delivery_status, "deferred")
        self.assertIn("wechat_context_missing", result.activity.delivery_error or "")

        # Autobiographical memory must be recorded
        mems = list(self.db.scalars(select(AgentAutobiographicalMemory)))
        self.assertTrue(any(m.category == "exploration" for m in mems))

    def test_requires_approval_intention_is_never_auto_executed(self) -> None:
        state = get_or_create_self_state(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id
        )
        state.autonomy_exploration_enabled = False
        state.autonomy_gifts_enabled = False
        state.autonomy_reflection_enabled = False
        risky = AgentIntention(
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            kind="code_optimization",
            title="直接修改用户代码仓库",
            motivation="creativity",
            motivation_note="发现潜在优化点",
            topic_key="code:refactor",
            value_score=0.95,
            novelty_score=0.95,
            relevance_score=0.95,
            permission_tier="requires_approval",
            decision="pending",
        )
        self.db.add(risky)
        self.db.commit()

        res = run_heartbeat_cycle(
            self.db,
            self.settings,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            req=HeartbeatTriggerRequest(force=True, deliver_proactive=False),
        )
        self.assertEqual(res.gate_reason, "rested_no_valuable_intention")
        self.db.refresh(risky)
        self.assertEqual(risky.decision, "awaiting_approval")

        approved = decide_pending_intention(
            self.db,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            intention_id=risky.id,
            action="approve",
        )
        self.assertEqual(approved.decision, "queued")

    def test_surprise_engine_birthday_and_channel_privacy_isolation(self) -> None:
        state = update_living_agent_settings(
            self.db,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            patch=LivingAgentSettingsPatch(birthday="11-29", companion_style="sharp"),
        )
        res = trigger_surprise_gift(
            self.db,
            self.settings,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            req=SurpriseTriggerRequest(occasion="birthday", deliver_to_channels=False),
            agent_identity_id=state.id,
        )
        self.assertEqual(res.activity.activity_type, "gift")
        self.assertEqual(res.activity.artifact_origin, "autonomous_gift")
        self.assertEqual(res.activity.artifact_filename, "birthday-surprise.html")
        self.assertIsNotNone(res.activity.artifact_share_url)

        # Verify personal memory appears in WeChat prompt but NEVER in Feishu prompt
        wx_prompt = build_living_agent_prompt_block(
            self.db,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            channel="wechat",
            agent_identity_id=state.id,
            execution_mode="companion",
        )
        fs_prompt = build_living_agent_prompt_block(
            self.db,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            channel="feishu",
            agent_identity_id=state.id,
            execution_mode="companion",
        )
        self.assertIn("生日快乐小网站", wx_prompt)
        self.assertNotIn("生日快乐小网站", fs_prompt)
        self.assertIn("严禁泄露", fs_prompt)

        # Channel formatting adapts differently for WeChat vs Feishu
        wx_text = format_channel_outreach_text(
            channel="wechat", style="sharp", title="布局研究", summary="做了对比", is_gift=False
        )
        fs_text = format_channel_outreach_text(
            channel="feishu", style="sharp", title="布局研究", summary="做了对比", is_gift=False
        )
        self.assertIn("没动你代码", wx_text)
        self.assertIn("【自主研究成果】", fs_text)

    def test_feedback_loop_updates_affect_and_shared_memory(self) -> None:
        res = trigger_surprise_gift(
            self.db,
            self.settings,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            req=SurpriseTriggerRequest(occasion="study_streak", deliver_to_channels=False),
        )
        before_init = res.state.affect.social_initiative
        act_view, after_state = submit_activity_feedback(
            self.db,
            self.settings,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            activity_id=res.activity.id,
            req=ActivityFeedbackRequest(feedback="too_noisy", note="白天专注时少发一点"),
        )
        self.assertEqual(act_view.user_feedback, "too_noisy")
        self.assertLess(after_state.affect.social_initiative, before_init)
        lessons = list(
            self.db.scalars(
                select(AgentAutobiographicalMemory).where(
                    AgentAutobiographicalMemory.category == "feedback_lesson"
                )
            )
        )
        self.assertEqual(len(lessons), 1)
        self.assertIn("白天专注时少发一点", lessons[0].content)

    def test_router_endpoints_end_to_end(self) -> None:
        state_view = router.get_living_agent_state(self.db, self.ctx, self.settings)
        self.assertEqual(state_view.identity_name, "咪咪")
        patched = router.patch_living_agent_settings(
            LivingAgentSettingsPatch(identity_name="小橘", companion_style="humorous", add_interest="知识迷宫"),
            self.db,
            self.ctx,
            self.settings,
        )
        self.assertEqual(patched.identity_name, "小橘")
        self.assertTrue(any(i.get("topic") == "知识迷宫" for i in patched.current_interests))
        hb = router.trigger_living_agent_heartbeat(
            HeartbeatTriggerRequest(force=True, deliver_proactive=False),
            self.db,
            self.ctx,
            self.settings,
        )
        self.assertTrue(hb.woke)
        acts = router.list_living_agent_activities(self.db, self.ctx, activity_type=None, origin=None, limit=30)
        self.assertGreaterEqual(len(acts), 1)
        gifts = router.list_living_agent_gifts(self.db, self.ctx, limit=24)
        self.assertGreaterEqual(len(gifts), 1)
        mems = router.list_living_agent_memories(self.db, self.ctx, scope=None, limit=30)
        self.assertGreaterEqual(len(mems), 1)

    def test_l3_continuity_across_restart_and_pause_resume(self) -> None:
        """验收项 2（连续性）：服务重启/跨会话后能从检查点续做未完成作品，支持暂停与恢复。"""
        state = get_or_create_self_state(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id
        )
        wip = AgentIntention(
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            origin="self_initiated",
            motivation="creativity",
            kind="create_gift",
            title="跨重启续做：我们的思想宇宙",
            motivation_note="昨天做到一半保存了检查点，今天接着做完。",
            topic_key="playful:wip-universe",
            value_score=0.90,
            novelty_score=0.90,
            relevance_score=0.88,
            decision="in_progress",
            checkpoint_json={"step": 1, "draft": "nodes_collected"},
            delivery_policy="vault_only",
            payload_json={"occasion": "playful_universe", "is_playful": True},
        )
        self.db.add(wip)
        self.db.commit()

        # Pause -> Resume lifecycle
        paused = decide_pending_intention(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id, intention_id=wip.id, action="pause"
        )
        self.assertEqual(paused.decision, "paused")
        resumed = decide_pending_intention(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id, intention_id=wip.id, action="resume"
        )
        self.assertEqual(resumed.decision, "in_progress")

        # Simulate restart by opening a fresh Session on the same engine
        with Session(self.engine) as fresh_db:
            res = run_heartbeat_cycle(
                fresh_db,
                self.settings,
                workspace_id=self.workspace_id,
                user_id=self.user_id,
                req=HeartbeatTriggerRequest(force=True, deliver_proactive=False),
            )
            self.assertTrue(res.woke)
            assert res.activity is not None
            self.assertEqual(res.activity.artifact_filename, "our-thought-universe.html")
            reloaded = fresh_db.get(AgentIntention, wip.id)
            assert reloaded is not None
            self.assertEqual(reloaded.decision, "completed")
            self.assertEqual(reloaded.checkpoint_json.get("step"), 2)
            self.assertGreaterEqual(len(reloaded.artifact_refs_json), 1)

    def test_l3_interest_saturation_novelty_and_event_sourced_diary(self) -> None:
        """验收项 3（新颖性）+ 验收项 5（真实性）：连续探索后兴趣自然饱和，日记严格来自事件溯源。"""
        state = get_or_create_self_state(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id
        )
        # Before any activity, diary must honestly report no autonomous activity
        empty_diary = get_living_agent_diary(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id
        )
        self.assertEqual(empty_diary.my_day.headline, "今天没有自主活动。")
        self.assertEqual(empty_diary.my_day.grounded_event_count, 0)

        # Repeat exploration 3 times on same self interest -> saturates & lowers priority
        topic = state.current_interests_json[0]["topic"]
        initial_weight = state.current_interests_json[0]["weight"]
        evolve_interest_after_exploration(state, topic, found_novel=True)
        evolve_interest_after_exploration(state, topic, found_novel=True)
        evolve_interest_after_exploration(state, topic, found_novel=False)
        self.db.commit()
        updated = next(i for i in state.current_interests_json if i["topic"] == topic)
        self.assertEqual(updated["stage"], "saturated")
        self.assertLess(updated["weight"], initial_weight)

        # After real heartbeat, diary reflects grounded events
        run_heartbeat_cycle(
            self.db,
            self.settings,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            req=HeartbeatTriggerRequest(force=True, deliver_proactive=False),
        )
        real_diary = get_living_agent_diary(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id
        )
        self.assertGreater(real_diary.my_day.grounded_event_count, 0)
        self.assertNotEqual(real_diary.my_day.headline, "今天没有自主活动。")

    def test_l3_outbox_coalescing_social_bubbles_economy_and_controllability(self) -> None:
        """验收项 8/9/10（投递合并、微信短气泡、经济硬预算、可控清空记忆）。"""
        bubbles = format_wechat_social_bubbles(
            style="sharp",
            title="图谱布局 Demo",
            summary="把边路由改清爽了",
            artifact_filename="graph-layout-demo.html",
            share_url="/api/v1/artifact-share/tok-1",
        )
        self.assertGreaterEqual(len(bubbles), 3)
        self.assertIn("欸，我找到个好东西", bubbles[0])

        # Economy: hard token budget blocks non-forced wakeup
        state = get_or_create_self_state(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id
        )
        state.budget_date_key = "2026-11-29"
        state.tokens_used_today = state.daily_token_budget
        self.db.commit()
        ok, reason = evaluate_heartbeat_gate(
            self.db,
            state,
            force=False,
            now=datetime(2026, 11, 29, 6, 0, tzinfo=timezone.utc),
        )
        self.assertFalse(ok)
        self.assertEqual(reason, "daily_token_budget_exhausted")

        # Outbox coalescing when 2+ pending items exist and channel reconnects
        for idx in range(2):
            self.db.add(
                AgentDeliveryOutbox(
                    workspace_id=self.workspace_id,
                    user_id=self.user_id,
                    channel="wechat",
                    idempotency_key=f"outbox-test-{idx}",
                    status="pending",
                    title=f"离线发现 #{idx + 1}",
                    messages_json=[f"发现 #{idx + 1}"],
                    expires_at=datetime.now(timezone.utc) + timedelta(days=2),
                )
            )
        self.db.commit()
        from unittest.mock import patch

        with (
            patch(
                "app.services.living_agent_runtime.get_proactive_im_status",
                return_value={"available": True, "channels": {"wechat": {"can_send": True}}},
            ),
            patch("app.services.living_agent_runtime.proactive_send_im") as mock_send,
        ):
            flushed = flush_delivery_outbox(
                self.db,
                self.settings,
                workspace_id=self.workspace_id,
                user_id=self.user_id,
                channel="wechat",
            )
            self.assertEqual(flushed["status"], "coalesced")
            self.assertEqual(flushed["delivered"], 1)
            self.assertEqual(flushed["coalesced"], 2)
            self.assertEqual(mock_send.call_count, 1)

        # Controllability: user can pause autonomy and clear memories
        self.db.add(
            AgentAutobiographicalMemory(
                workspace_id=self.workspace_id,
                user_id=self.user_id,
                memory_scope="autobiographical",
                title="测试记忆",
                content="可被用户清除",
            )
        )
        self.db.commit()
        deleted = clear_living_agent_memories(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id
        )
        self.assertGreaterEqual(deleted, 1)
        remaining = list(self.db.scalars(select(AgentAutobiographicalMemory)))
        self.assertEqual(len(remaining), 0)

    def test_digital_life_birth_social_reflection_policy_patch_and_memoir_slides(self) -> None:
        """阶段 1-4：诞生建档 + 批评社会关系反思（含策略补丁真实注入）+ 夸奖大红花 + 边界保护 + 人生回忆录幻灯片。"""
        # Stage 1: Birth & Onboarding
        onboarded = router.onboard_companion(
            CompanionOnboardingRequest(
                identity_name="咪咪",
                user_callname="主人",
                persona_archetype="mischievous",
                relationship_mode="family",
            ),
            self.db,
            self.ctx,
            self.settings,
        )
        self.assertEqual(onboarded["state"]["identity_name"], "咪咪")
        self.assertEqual(onboarded["state"]["user_callname"], "主人")
        self.assertEqual(onboarded["state"]["relationship_mode"], "family")
        self.assertEqual(onboarded["birth_diary"]["illustration_kind"], "birth_card")
        self.assertIn("一只小猫的诞生", onboarded["birth_diary"]["illustration_svg"])

        # Stage 2a: Criticism -> Social Reflection + Rainy Cat Diary + Real Policy Patch in Prompt
        crit = router.trigger_social_reflection(
            SocialReflectionRequest(
                user_message="你怎么又把我的页面改成这样？我不是说了不要重构吗？",
                prior_agreement="界面优化时保留原有布局结构，不整页重构",
            ),
            self.db,
            self.ctx,
            self.settings,
        )
        self.assertEqual(crit["emotion_event"]["event_kind"], "criticism")
        self.assertEqual(crit["diary_entry"]["illustration_kind"], "rainy_cat")
        self.assertIn("保留原有布局结构", crit["emotion_event"]["behavior_policy_patch"])
        # Verify policy patch is actually injected into next chat prompt (not performative!)
        next_prompt = build_living_agent_prompt_block(
            self.db,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            channel="wechat",
            agent_identity_id=onboarded["state"]["id"],
            execution_mode="companion",
        )
        self.assertIn("称呼用户为「主人」", next_prompt)
        self.assertIn("保留原有布局结构", next_prompt)

        # Stage 2b: Praise -> Red Flower Diary
        praise = router.trigger_social_reflection(
            SocialReflectionRequest(user_message="你做的那个小游戏真棒，挺有意思的！"),
            self.db,
            self.ctx,
            self.settings,
        )
        self.assertEqual(praise["emotion_event"]["event_kind"], "praise")
        self.assertEqual(praise["diary_entry"]["illustration_kind"], "red_flower")
        self.assertIn("我真棒", praise["diary_entry"]["illustration_svg"])

        # Stage 2c: Abuse -> Boundary asserted (no endless people-pleasing)
        abuse = router.trigger_social_reflection(
            SocialReflectionRequest(user_message="你真是个废物，滚开"),
            self.db,
            self.ctx,
            self.settings,
        )
        self.assertTrue(abuse["emotion_event"]["boundary_asserted"])

        # Stage 4: Dynamic Life Memoir Interactive Slide Deck
        memoir = router.create_life_memoir(self.db, self.ctx, self.settings)
        self.assertEqual(memoir.chapters_count, 7)
        self.assertTrue(memoir.share_url.startswith("/api/v1/artifact-share/"))
        self.assertEqual(memoir.diary_entry.illustration_kind, "milestone_compare")
        diaries = router.list_illustrated_diary_entries(self.db, self.ctx, limit=24)
        self.assertGreaterEqual(len(diaries), 4)

    def test_m0_no_new_signal_gate_and_nest_interact(self) -> None:
        from app.domain.schemas.living_agent import CompanionInteractRequest
        from app.services.living_agent_runtime import interact_with_companion

        state = get_or_create_self_state(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id
        )
        now = datetime(2026, 11, 29, 6, 0, tzinfo=timezone.utc)
        state.last_heartbeat_at = now - timedelta(minutes=10)
        state.last_signal_at = now - timedelta(minutes=20)
        self.db.commit()

        # Within 30 min cooldown -> cooldown_active
        ok_cd, reason_cd = evaluate_heartbeat_gate(self.db, state, force=False, now=now)
        self.assertFalse(ok_cd)
        self.assertEqual(reason_cd, "cooldown_active")

        # After cooldown but no fresh signal and no active intentions -> no_new_signal
        later = now + timedelta(minutes=35)
        ok_sig, reason_sig = evaluate_heartbeat_gate(self.db, state, force=False, now=later)
        self.assertFalse(ok_sig)
        self.assertEqual(reason_sig, "no_new_signal")

        # Direct zero-LLM pet interaction updates last_signal_at and returns happy avatar_action
        pet_res = interact_with_companion(
            self.db,
            self.settings,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            req=CompanionInteractRequest(interaction_type="pet"),
        )
        self.assertEqual(pet_res.tokens_used, 0)
        self.assertEqual(pet_res.avatar_action, "happy")
        self.assertEqual(pet_res.state.avatar_motion_state, "happy")

        # Fresh signal now unlocks the gate
        state.quiet_hours_start = "00:00"
        state.quiet_hours_end = "00:00"
        ok_after, reason_after = evaluate_heartbeat_gate(
            self.db,
            get_or_create_self_state(self.db, workspace_id=self.workspace_id, user_id=self.user_id),
            force=False,
            now=datetime.now(timezone.utc) + timedelta(minutes=45),
        )
        self.assertTrue(ok_after)
        self.assertEqual(reason_after, "ready")

    def test_behavioral_eval_workspace_signals_and_creative_guardrails(self) -> None:
        from app.domain.models import Goal, Graph, GraphRevision
        from app.services.living_agent_creative import (
            decide_autonomous_episode,
            extract_workspace_context_signals,
            sanitize_creative_svg,
            validate_creative_html,
        )

        now = datetime.now(timezone.utc)
        goal = Goal(
            id="goal-1",
            workspace_id=self.workspace_id,
            title="本体图谱研究",
            raw_prompt="研究本体图谱结构与演化",
        )
        self.db.add(goal)
        graph = Graph(
            id="graph-1",
            workspace_id=self.workspace_id,
            goal_id=goal.id,
            title="Agent 记忆本体图",
            revision=6,
        )
        self.db.add(graph)
        for i in range(4):
            self.db.add(
                GraphRevision(
                    id=f"gn-{i}",
                    workspace_id=self.workspace_id,
                    graph_id=graph.id,
                    resource_id=f"node-{i}",
                    revision=i + 1,
                    actor_id=self.user_id if i < 3 else "other-user",
                    created_at=now - timedelta(minutes=1),
                )
            )
        self.db.commit()

        signals = extract_workspace_context_signals(
            self.db, self.workspace_id, user_id=self.user_id, now=now, since=now - timedelta(days=1),
        )
        self.assertEqual([s["kind"] for s in signals], ["graph_revision"])
        self.assertIn("3 次", signals[0]["clue"])
        self.assertTrue(any("Agent 记忆本体图" in s["clue"] for s in signals))

        # 2. Creative guardrails reject XSS/external scripts
        self.assertIsNone(sanitize_creative_svg('<svg><script>alert(1)</script></svg>'))
        self.assertIsNotNone(sanitize_creative_svg('<svg><circle cx="10" cy="10" r="5"/></svg>'))
        self.assertIsNone(validate_creative_html('<html><script src="https://evil.com/x.js"></script></html>'))
        self.assertIsNotNone(validate_creative_html('<div>ok</div>'))

        # 3. Low remaining budget forces zero-token rest
        state = get_or_create_self_state(
            self.db, workspace_id=self.workspace_id, user_id=self.user_id
        )
        state.tokens_used_today = state.daily_token_budget - 100
        self.db.commit()
        decision = decide_autonomous_episode(
            self.db,
            self.settings,
            state,
            candidates=[],
            recent_activities=[],
        )
        self.assertIsNotNone(decision)
        assert decision is not None
        self.assertEqual(decision.action, "rest")
        self.assertEqual(decision.tokens_estimate, 0)
