from __future__ import annotations

from pathlib import Path
from datetime import datetime, timedelta, timezone
import tempfile
from unittest import TestCase
from unittest.mock import patch

from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.database import Base
from app.domain.living_agent_models import AgentActivityEvent, AgentDiaryEntry
from app.domain.models import PracticeSession, Tenant, User, Workspace, WorkspaceSetting
from app.services.experimental_features import LIVING_AGENT_EXPERIMENT_KEY
from app.domain.schemas.living_agent import HeartbeatTriggerRequest
from app.services.living_agent_creative import (
    AutonomousDecision,
    is_noisy_interest_topic,
    load_creative_skill_prompt,
    refine_interest_topic,
    sanitize_creative_svg,
    validate_creative_html,
)
from app.services.living_agent_runtime import (
    get_or_create_self_state,
    record_living_agent_event,
    run_heartbeat_cycle,
)


class TestLivingAgentCreative(TestCase):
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
        self.workspace_id = "ws-creative-1"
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
                name="Creative Space",
                owner_user_id=self.user_id,
            )
        )
        self.db.add(WorkspaceSetting(workspace_id=self.workspace_id, key=LIVING_AGENT_EXPERIMENT_KEY, value=True))
        self.db.commit()

    def tearDown(self) -> None:
        self.db.close()
        self.tmpdir.cleanup()

    def test_refine_interest_topic_filters_urls_and_chatter(self) -> None:
        self.assertIsNone(refine_interest_topic("发我完整链接吗？"))
        self.assertIsNone(refine_interest_topic("呃呃啥也看不到"))
        self.assertIsNone(refine_interest_topic("https://www.u3552374.nyat.app:23350"))
        self.assertTrue(is_noisy_interest_topic("https://www.u3552374.nyat.app:23350 嗯，可能你要在这个基础上。"))
        self.assertEqual(refine_interest_topic("知识可视化与交互排版"), "知识可视化与交互排版")
        self.assertEqual(refine_interest_topic("请问，量子纠缠与信息论有什么联系？"), "量子纠缠与信息论有什么联系")

    def test_record_event_ignores_noisy_im_topic(self) -> None:
        state = record_living_agent_event(
            self.db,
            workspace_id=self.workspace_id,
            user_id=self.user_id,
            event_type="im_message",
            topic="发我完整链接吗？",
        )
        topics = [item["topic"] for item in state.current_interests_json]
        self.assertNotIn("发我完整链接吗？", topics)

    def test_creative_skills_and_sanitizers(self) -> None:
        for key in ("svg_creative", "html_creative", "diary_creative", "life_story"):
            doc = load_creative_skill_prompt(key)
            self.assertTrue(len(doc) > 80, f"skill {key} should load non-empty guidance")

        safe_svg = sanitize_creative_svg('<svg viewBox="0 0 200 100"><circle cx="50" cy="50" r="20"/></svg>')
        self.assertIsNotNone(safe_svg)
        self.assertIsNone(sanitize_creative_svg('<svg><script>alert(1)</script></svg>'))
        self.assertIsNone(sanitize_creative_svg('<svg onload="x()"></svg>'))

        self.assertIsNotNone(validate_creative_html("<!DOCTYPE html><html><body><p>hi</p></body></html>"))
        self.assertIsNone(validate_creative_html('<html><script src="https://evil.test/x.js"></script></html>'))

    def test_contextual_comic_requires_consent_and_saves_once(self) -> None:
        now = datetime(2026, 11, 29, 6, tzinfo=timezone.utc)
        state = get_or_create_self_state(self.db, workspace_id=self.workspace_id, user_id=self.user_id)
        state.onboarding_completed = True
        self.db.commit()

        def wake(at=now):
            return run_heartbeat_cycle(self.db, self.settings, workspace_id=self.workspace_id,
                                       user_id=self.user_id, now=at)

        svg = sanitize_creative_svg('<svg><circle cx="20" cy="20" r="10"/></svg>')
        with patch('app.services.living_agent_runtime.generate_contextual_comic', return_value=(svg, 83, 'measured')) as generate:
            self.assertEqual(wake().gate_reason, 'contextual_creativity_disabled')
            state.special_dates_json = {'contextual_creativity_since': (now - timedelta(hours=1)).isoformat()}
            self.db.add(PracticeSession(workspace_id=self.workspace_id, user_id=self.user_id, title='图谱练习',
                                       status='completed', completed_question_count=3,
                                       completed_at=now - timedelta(hours=2)))
            self.db.commit()
            self.assertEqual(wake().gate_reason, 'no_new_signal')
            generate.assert_not_called()
            self.db.add(PracticeSession(workspace_id=self.workspace_id, user_id=self.user_id, title='概念练习',
                                       status='completed', completed_question_count=3,
                                       completed_at=now - timedelta(minutes=5)))
            self.db.commit()
            result = wake()
            self.assertEqual(result.gate_reason, 'contextual_comic_saved')
            self.assertEqual(result.activity.artifact_origin, 'contextual_comic')
            self.assertIsNone(result.activity.artifact_share_url)
            self.assertIn('概念练习', result.activity.summary)
            self.assertEqual(wake(now + timedelta(days=1)).gate_reason, 'contextual_cooldown')
            generate.assert_called_once()

    def test_revoking_consent_during_comic_generation_discards_result(self) -> None:
        now = datetime(2026, 11, 29, 6, tzinfo=timezone.utc)
        state = get_or_create_self_state(self.db, workspace_id=self.workspace_id, user_id=self.user_id)
        state.onboarding_completed = True
        state.special_dates_json = {'contextual_creativity_since': (now - timedelta(hours=1)).isoformat()}
        self.db.add(PracticeSession(workspace_id=self.workspace_id, user_id=self.user_id,
                                    status='completed', completed_question_count=3,
                                    completed_at=now - timedelta(minutes=5)))
        self.db.commit()

        def revoke(*_args):
            with Session(self.engine) as other:
                fresh = other.get(type(state), state.id)
                fresh.special_dates_json = {}
                other.commit()
            return sanitize_creative_svg('<svg><circle cx="20" cy="20" r="10"/></svg>'), 43, 'measured'

        with patch('app.services.living_agent_runtime.generate_contextual_comic', side_effect=revoke):
            result = run_heartbeat_cycle(self.db, self.settings, workspace_id=self.workspace_id,
                                         user_id=self.user_id, now=now)
        self.assertIsNone(result.activity)
        self.assertFalse(result.state.contextual_creativity_enabled)
        attempt = self.db.scalar(select(AgentActivityEvent).where(
            AgentActivityEvent.event_type == 'CONTEXTUAL_CREATION_ATTEMPT'))
        self.assertEqual(attempt.payload_json['outcome'], 'consent_revoked')
        self.assertEqual(attempt.payload_json['tokens_used'], 43)

    def test_react_decision_rest_and_diary(self) -> None:
        get_or_create_self_state(self.db, workspace_id=self.workspace_id, user_id=self.user_id)
        rest_decision = AutonomousDecision(
            action="rest",
            reason="今天已经逛得很充实，先安静趴一会儿。",
            skill="none",
            source="react_llm",
            tokens_estimate=200,
        )
        with patch("app.services.living_agent_runtime.decide_autonomous_episode", return_value=rest_decision):
            res = run_heartbeat_cycle(
                self.db,
                self.settings,
                workspace_id=self.workspace_id,
                user_id=self.user_id,
                req=HeartbeatTriggerRequest(force=True, deliver_proactive=False),
            )
        self.assertTrue(res.woke)
        self.assertEqual(res.gate_reason, "react_chose_rest")
        self.assertIsNotNone(res.activity)
        self.assertIsNone(res.activity.artifact_id)

        diary_decision = AutonomousDecision(
            action="write_diary",
            reason="想画一朵小红花记下今天的好心情。",
            skill="diary_creative",
            title="奖励自己一朵小红花",
            content="今天试出来一个小点子，觉得挺开心的。",
            mood_tag="得意",
            weather="晴",
            svg_content='<svg viewBox="0 0 200 120"><circle cx="100" cy="60" r="24" fill="#d9675c"/></svg>',
            source="react_llm",
            tokens_estimate=900,
            verified=True,
        )
        with patch("app.services.living_agent_runtime.decide_autonomous_episode", return_value=diary_decision):
            res2 = run_heartbeat_cycle(
                self.db,
                self.settings,
                workspace_id=self.workspace_id,
                user_id=self.user_id,
                req=HeartbeatTriggerRequest(force=True, deliver_proactive=False),
            )
        self.assertEqual(res2.gate_reason, "react_wrote_diary")
        entries = list(self.db.scalars(select(AgentDiaryEntry)))
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0].title, "奖励自己一朵小红花")
        self.assertIn("<svg", entries[0].illustration_svg or "")

        events = list(self.db.scalars(select(AgentActivityEvent).where(AgentActivityEvent.event_type == "REACT_DECISION")))
        self.assertEqual(len(events), 2)
