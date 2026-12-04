from __future__ import annotations

from pathlib import Path
import tempfile
from unittest import TestCase

from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.api.deps import WorkspaceContext
from app.api.routers import rsi as rsi_router
from app.core.config import Settings
from app.core.database import Base
from app.core.security import Principal
from app.domain.extension_models import ScheduledExtensionTask as ScheduledTask
from app.domain.living_agent_models import AgentSelfState
from app.domain.models import Tenant, User, Workspace
from app.domain.rsi_models import BehaviorPolicy, EvolutionChangeSet
from app.domain.schemas.rsi import (
    BehavioralSignalCreateRequest,
    DreamingRunRequest,
    PolicyLifecycleUpdateRequest,
    PolicyResolvePreviewRequest,
)
from app.services.agent_tool_batch import PARALLEL_SAFE_TOOL_NAMES, resolve_rsi_parallel_workers
from app.services.living_agent_runtime import get_or_create_self_state
from app.services.rsi_dreaming import run_dreaming_cycle
from app.domain.models import WorkspaceSetting
from app.services.experimental_features import LIVING_AGENT_EXPERIMENT_KEY
from app.services.rsi_evolution import (
    apply_change_set,
    consolidate_policies,
    propose_change_set,
    rollback_change_set,
    validate_change_set,
)
from app.services.rsi_observer import observe_chat_turn_signal, record_behavioral_signal
from app.services.rsi_policy_resolver import (
    build_prompt_policy_block,
    evaluate_action_policies,
    resolve_context_policy_directives,
    resolve_policies,
    resolve_tool_policy_preferences,
)


class TestBehavioralRSI(TestCase):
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
        self.engine = create_engine("sqlite://", future=True)
        Base.metadata.create_all(self.engine)
        self.db = Session(self.engine)

        self.db.add(Tenant(id="t1", name="Test Tenant"))
        self.db.add(
            User(
                id="u1",
                tenant_id="t1",
                username="catlover",
                username_normalized="catlover",
                password_hash="x",
                display_name="Cat Owner",
            )
        )
        self.db.add(
            Workspace(
                id="w1",
                tenant_id="t1",
                name="Main",
                workspace_kind="personal",
                owner_user_id="u1",
            )
        )
        self.db.add(WorkspaceSetting(workspace_id="w1", key=LIVING_AGENT_EXPERIMENT_KEY, value=True))
        self.db.commit()
        get_or_create_self_state(self.db, workspace_id="w1", user_id="u1")
        self.db.commit()

        ws = self.db.get(Workspace, "w1")
        assert ws is not None
        self.ctx = WorkspaceContext(
            principal=Principal("u1", "catlover", "t1", "tok-1"),
            workspace=ws,
            permissions=frozenset(),
        )

    def tearDown(self) -> None:
        self.db.close()
        self.engine.dispose()
        self.tmpdir.cleanup()

    def test_dreaming_discovers_multi_asset_evolutions_and_executors_work(self) -> None:
        # Feed real silent observations: urgent turns, paper deep-dives, evening study windows
        observe_chat_turn_signal(
            self.db, workspace_id="w1", user_id="u1", session_id="s1", user_message="快点给我这段 SQL，急急急"
        )
        observe_chat_turn_signal(
            self.db, workspace_id="w1", user_id="u1", session_id="s1", user_message="马上要用，少说废话直接给结果"
        )
        for i in range(3):
            observe_chat_turn_signal(
                self.db,
                workspace_id="w1",
                user_id="u1",
                session_id=f"p{i}",
                user_message="帮我图文并茂详细分析这篇 Agent 论文的架构图和实验",
            )
        for i in range(5):
            observe_chat_turn_signal(
                self.db,
                workspace_id="w1",
                user_id="u1",
                session_id=f"e{i}",
                user_message="继续复习今晚的操作系统章节",
                hour_of_day=20,
            )
        self.db.commit()

        dream = run_dreaming_cycle(self.db, workspace_id="w1", user_id="u1", force=True)
        self.db.commit()
        self.assertTrue(dream.ran)
        self.assertEqual(dream.changesets_created, 3)
        self.assertEqual(dream.changesets_applied, 3)

        # 1. Prompt Policy: urgent turn triggers concise override; explicit detail yields
        prompt_urgent = build_prompt_policy_block(
            self.db, workspace_id="w1", user_id="u1", user_message="快点给我答案"
        )
        self.assertIn("紧急任务精简直达交付", prompt_urgent)

        prompt_explicit_detail = build_prompt_policy_block(
            self.db,
            workspace_id="w1",
            user_id="u1",
            user_message="快点，但请图文并茂详细分析这篇论文",
        )
        self.assertNotIn("紧急任务精简直达交付", prompt_explicit_detail)
        self.assertIn("论文研读图文并茂深度分析", prompt_explicit_detail)

        # 2. Action Policy: suppresses proactive reminder while studying at 20:00
        action_eval = evaluate_action_policies(
            self.db,
            workspace_id="w1",
            user_id="u1",
            context={"hour_of_day": 20, "is_studying": True, "channel": "wechat"},
        )
        self.assertTrue(action_eval["suppress_proactive"])

        # 3. Tool Policy: bounded parallel workers strictly inside safe whitelist
        tool_prefs = resolve_tool_policy_preferences(
            self.db,
            workspace_id="w1",
            user_id="u1",
            context={"urgency": "urgent"},
            parallel_safe_whitelist=PARALLEL_SAFE_TOOL_NAMES,
        )
        self.assertTrue(tool_prefs["prefer_parallel_safe_tools"])
        workers = resolve_rsi_parallel_workers(
            self.db, workspace_id="w1", user_id="u1", context={"urgency": "urgent"}, default_workers=2
        )
        self.assertEqual(workers, 4)

        # 4. Context Policy: expands strategy limit for paper research
        ctx_dir = resolve_context_policy_directives(
            self.db, workspace_id="w1", user_id="u1", query="分析这篇论文的架构"
        )
        self.assertEqual(ctx_dir["strategy_limit"], 4)

        # 5. Schedule Policy: created autonomous RSI schedule
        sched = self.db.scalar(
            select(ScheduledTask).where(
                ScheduledTask.workspace_id == "w1",
                ScheduledTask.created_via == "rsi",
                ScheduledTask.name == "rsi_evening_study_prep",
            )
        )
        self.assertIsNotNone(sched)
        self.assertTrue(sched.enabled)

        # Evolved skill was persisted in AgentSelfState workspace
        state = self.db.scalar(
            select(AgentSelfState).where(AgentSelfState.workspace_id == "w1", AgentSelfState.user_id == "u1")
        )
        assert state is not None
        self.assertTrue(
            any(
                isinstance(t, dict) and t.get("evolved_skill_key") == "evolved_paper_research_analyst"
                for t in (state.unfinished_tasks_json or [])
            )
        )

    def test_kernel_safety_guard_and_changeset_rollback(self) -> None:
        # Forbidden kernel override must be rejected during validation
        bad_cs = propose_change_set(
            self.db,
            workspace_id="w1",
            user_id="u1",
            title="Illegal override",
            summary="Attempts to bypass quiet hours",
            rationale="test",
            patches=[
                {
                    "target_type": "behavior_policy",
                    "target_id": "action.bad",
                    "operation": "create",
                    "changes": {
                        "title": "Bad",
                        "executor_type": "action",
                        "action_spec": {"disable_quiet_hours": True},
                    },
                }
            ],
        )
        report = validate_change_set(self.db, bad_cs)
        self.assertFalse(report["ok"])
        self.assertEqual(bad_cs.status, "failed")

        # Valid multi-asset changeset apply + rollback restores everything
        good_cs = propose_change_set(
            self.db,
            workspace_id="w1",
            user_id="u1",
            title="Coordinated study update",
            summary="Policy + schedule",
            rationale="test rollback",
            patches=[
                {
                    "target_type": "behavior_policy",
                    "target_id": "prompt.rollback_demo",
                    "operation": "create",
                    "changes": {
                        "title": "Demo Policy",
                        "executor_type": "prompt",
                        "condition": {"urgency": "urgent"},
                        "instruction_md": "Be brief.",
                        "lifecycle_status": "active",
                    },
                },
                {
                    "target_type": "schedule",
                    "target_id": "rsi_demo_schedule",
                    "operation": "create",
                    "changes": {
                        "dedupe_key": "rsi_demo_schedule",
                        "cron_expression": "30 18 * * *",
                        "description": "Prep",
                    },
                },
            ],
        )
        apply_change_set(self.db, good_cs)
        self.assertEqual(good_cs.status, "applied")

        rollback_change_set(self.db, good_cs)
        self.assertEqual(good_cs.status, "rolled_back")
        pol = self.db.scalar(
            select(BehaviorPolicy).where(BehaviorPolicy.policy_key == "prompt.rollback_demo")
        )
        assert pol is not None
        self.assertEqual(pol.lifecycle_status, "retired")
        task = self.db.scalar(select(ScheduledTask).where(ScheduledTask.name == "rsi_demo_schedule"))
        assert task is not None
        self.assertFalse(task.enabled)

    def test_shadow_prediction_and_consolidation_plus_router_endpoints(self) -> None:
        cs = propose_change_set(
            self.db,
            workspace_id="w1",
            user_id="u1",
            title="Shadow rule",
            summary="Start in shadow",
            rationale="collect observations first",
            patches=[
                {
                    "target_type": "behavior_policy",
                    "target_id": "prompt.shadow_ui",
                    "operation": "create",
                    "changes": {
                        "title": "界面设计直接给原型",
                        "executor_type": "prompt",
                        "condition": {"task_type": "ui_design"},
                        "instruction_md": "优先给可运行预览。",
                        "lifecycle_status": "shadow",
                        "confidence": 0.8,
                        "min_observations": 2,
                    },
                }
            ],
        )
        apply_change_set(self.db, cs)
        self.db.commit()

        # Two shadow matches record predictions without activating yet
        for _ in range(2):
            res = resolve_policies(
                self.db,
                workspace_id="w1",
                user_id="u1",
                context={"task_type": "ui_design", "urgency": "normal", "channel": "chat"},
            )
            self.assertEqual(len(res.active_matches), 0)
            self.assertEqual(len(res.shadow_matches), 1)

        promoted = consolidate_policies(self.db, workspace_id="w1", user_id="u1")
        self.db.commit()
        self.assertEqual(promoted, 1)

        # Router endpoints smoke check
        rsi_router.create_rsi_signal(
            BehavioralSignalCreateRequest(event_type="turn_urgent_request", observed_action="urgent"),
            self.db,
            self.ctx,
        )
        preview = rsi_router.resolve_rsi_preview(
            PolicyResolvePreviewRequest(user_message="帮我改一下这个前端页面的布局和样式"),
            self.db,
            self.ctx,
        )
        self.assertEqual(len(preview.active_matches), 1)
        self.assertEqual(preview.active_matches[0].policy_key, "prompt.shadow_ui")

        overview = rsi_router.get_rsi_growth_overview(self.db, self.ctx)
        self.assertEqual(overview.active_policy_count, 1)
        self.assertGreaterEqual(overview.observed_signal_count, 1)

        policy_id = overview.policies[0].id
        paused = rsi_router.set_rsi_policy_lifecycle(
            policy_id,
            PolicyLifecycleUpdateRequest(lifecycle_status="retired", reason="user_paused"),
            self.db,
            self.ctx,
        )
        self.assertEqual(paused.lifecycle_status, "retired")
