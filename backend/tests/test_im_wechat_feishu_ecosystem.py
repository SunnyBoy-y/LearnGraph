from __future__ import annotations

from datetime import timedelta, timezone
import json
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.database import Base
from app.domain.models import (
    ChatSession,
    DurableJob,
    ProviderConfig,
    User,
    Workspace,
    utc_now,
)
from app.domain.im_models import (
    ChannelConversation,
    ChannelDeliveryRecord,
    ChannelMessage,
    ChannelMessagePart,
    FeishuUserOAuthToken,
    IMBinding,
    IMChannelConfig,
    IMCommandAudit,
    IMInbound,
    IMMessageContext,
    IMOutbound,
    IMQuoteCache,
)
from app.services import durable_queue, feishu_ecosystem, feishu_oauth, im_channels, im_commands, im_feishu, im_wechat
from app.services.durable_queue import DurableJobAttempt


def _setup_db():
    engine = create_engine("sqlite://")
    models = (
        User,
        Workspace,
        ProviderConfig,
        ChatSession,
        DurableJob,
        DurableJobAttempt,
        IMChannelConfig,
        IMBinding,
        IMInbound,
        IMOutbound,
        IMMessageContext,
        IMQuoteCache,
        IMCommandAudit,
        FeishuUserOAuthToken,
        ChannelConversation,
        ChannelMessage,
        ChannelMessagePart,
        ChannelDeliveryRecord,
    )
    Base.metadata.create_all(engine, tables=[m.__table__ for m in models])
    return engine


class TestWeChatAndFeishuEnhancements(unittest.TestCase):
    def test_wechat_parse_ref_message_id_and_links(self):
        msg = {
            "message_type": 1,
            "from_user_id": "wx_user_1",
            "message_id": "wx_msg_2",
            "context_token": "ctx_abc",
            "ref_msg": {"message_id": "wx_msg_1", "title": "旧消息标题"},
            "item_list": [
                {"type": 1, "text_item": {"text": "帮我总结 https://example.com/article"}},
            ],
        }
        parsed = im_wechat.parse_message_rich(msg)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["ref_message_id"], "wx_msg_1")
        self.assertIn("https://example.com/article", parsed["links"])
        self.assertIn("[引用消息: 旧消息标题]", parsed["text"])

    def test_feishu_group_mention_cleaning_and_quote_metadata(self):
        event = SimpleNamespace(
            message=SimpleNamespace(
                chat_type="group",
                chat_id="oc_group_1",
                message_id="om_new",
                parent_id="om_parent",
                root_id="om_root",
                message_type="text",
                content=json.dumps({"text": "@_user_1 #状态"}),
                mentions=[
                    SimpleNamespace(
                        key="@_user_1",
                        name="LearnGraph",
                        id=SimpleNamespace(open_id="ou_bot_1"),
                    )
                ],
            ),
            sender=SimpleNamespace(
                sender_type="user",
                sender_id=SimpleNamespace(open_id="ou_user_1"),
            ),
        )
        parsed = im_feishu.parse_event_rich(SimpleNamespace(event=event), bot_open_id="ou_bot_1")
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["chat_type"], "group")
        self.assertEqual(parsed["chat_id"], "oc_group_1")
        self.assertEqual(parsed["parent_id"], "om_parent")
        self.assertEqual(parsed["text"], "#状态")
        self.assertTrue(parsed["bot_mentioned"])

        # Non-bot mention in group without reply should be ignored
        event.message.parent_id = ""
        event.message.mentions[0].id.open_id = "ou_other"
        ignored = im_feishu.parse_event_rich(SimpleNamespace(event=event), bot_open_id="ou_bot_1")
        self.assertIsNone(ignored)

    def test_deterministic_hash_commands_and_audit(self):
        engine = _setup_db()
        self.addCleanup(engine.dispose)
        with Session(engine) as db:
            db.add(User(id="u1", tenant_id="t1", username="u1", username_normalized="u1", email="u1@example.com", password_hash="x", display_name="U1"))
            db.add(Workspace(id="w1", name="Personal", owner_user_id="u1", workspace_kind="personal"))
            db.add(
                ProviderConfig(
                    id="p1",
                    workspace_id="w1",
                    display_name="OpenAI",
                    provider_type="openai_compatible_chat",
                    base_url="https://api.example.com",
                    enabled=True,
                    capabilities={"default_model": "gpt-5-mini", "discovered_model_ids": ["gpt-5-mini"]},
                )
            )
            binding = IMBinding(id="b1", workspace_id="w1", user_id="u1", connection="wechat:bot1", sender="wx_u1")
            db.add(binding)
            db.commit()

            res_status = im_commands.dispatch_im_command(db, binding, "#状态")
            self.assertIsNotNone(res_status)
            self.assertEqual(res_status.name, "status")
            self.assertIn("LearnGraph 通道运行状态", res_status.reply)
            for debug_phrase in ("规则直出", "未经过 AI", "不调用 AI", "不消耗 AI", "操作回执"):
                self.assertNotIn(debug_phrase, res_status.reply)
                self.assertNotIn(debug_phrase, im_commands.COMMAND_HELP_TEXT)
                self.assertNotIn(debug_phrase, im_commands.GROUP_COMMAND_HELP)

            res_switch = im_commands.dispatch_im_command(db, binding, "#切换模型 gpt-5-mini")
            self.assertIsNotNone(res_switch)
            self.assertEqual(binding.preferred_model_id, "gpt-5-mini")

            audits = list(db.scalars(select(IMCommandAudit).where(IMCommandAudit.binding_id == "b1")))
            self.assertEqual(len(audits), 2)
            self.assertEqual({a.command_name for a in audits}, {"status", "model_switch"})

    def test_quote_cache_restore_and_multi_message_coalesce(self):
        engine = _setup_db()
        self.addCleanup(engine.dispose)
        with Session(engine) as db:
            db.add(User(id="u1", tenant_id="t1", username="u1", username_normalized="u1", email="u1@example.com", password_hash="x", display_name="U1"))
            db.add(Workspace(id="w1", name="Personal", owner_user_id="u1", workspace_kind="personal"))
            binding = IMBinding(id="b1", workspace_id="w1", user_id="u1", connection="wechat:bot1", sender="wx_u1")
            db.add(binding)
            db.commit()

            im_channels.intake(
                db,
                "wechat:bot1",
                "wx_u1",
                "m1",
                "这是第一张图",
                media=[{"kind": "image", "source": "wechat", "filename": "a.png", "encrypt_query_param": "k1"}],
            )
            im_channels.intake(
                db,
                "wechat:bot1",
                "wx_u1",
                "m2",
                "请结合刚才那张图回答",
                ref_message_id="m1",
            )
            row2 = db.scalar(select(IMInbound).where(IMInbound.message_id == "m2"))
            self.assertIsNotNone(row2)
            self.assertIn("[引用历史消息:", row2.text)
            self.assertIn("a.png", row2.media_json)

    def test_worker_batches_messages_until_the_maximum_window(self):
        engine = _setup_db()
        self.addCleanup(engine.dispose)
        for connection in ("wechat:bot1", "feishu:bot1"):
            with self.subTest(connection=connection), Session(engine) as db:
                db.add(User(id=connection, tenant_id="t1", username=connection, username_normalized=connection, email=f"{connection}@example.com", password_hash="x", display_name="U1"))
                db.add(Workspace(id=connection, name="Personal", owner_user_id=connection, workspace_kind="personal"))
                binding = IMBinding(id=connection, workspace_id=connection, user_id=connection, connection=connection, sender="sender")
                db.add(binding)
                db.commit()

                im_channels.intake(db, connection, "sender", "m1", "first")
                first = db.scalar(select(IMInbound).where(IMInbound.binding_id == connection))
                first_id = first.id
                start = first.created_at
                queue = durable_queue.DurableQueue(db, worker_id="test-worker")
                self.assertIsNone(queue.claim_next(now=start + timedelta(seconds=7), kind="im.process"))
                for offset in (7, 14):
                    db.add(IMInbound(workspace_id=connection, connection=connection, binding_id=connection,
                                     message_id=f"m{offset}", text=f"part {offset}", created_at=start + timedelta(seconds=offset)))
                db.commit()

                answered = []
                with patch.object(im_channels, "_target", return_value=(binding, None)), patch.object(
                    im_channels, "_answer", side_effect=lambda db, settings, row, binding, ctx: answered.append(row.text) or "reply"
                ):
                    for offset, expected in ((19, "queued"), (20, "completed")):
                        now = start.replace(tzinfo=timezone.utc) + timedelta(seconds=offset)
                        with patch.object(im_channels, "utc_now", return_value=now), patch.object(durable_queue, "utc_now", return_value=now):
                            job = queue.claim_next(kind="im.process")
                            self.assertIsNotNone(job)
                            durable_queue._execute_claimed_job(queue, job, Settings(), None)
                        self.assertEqual(db.get(DurableJob, job.id).status, expected)
                        if offset == 19:
                            self.assertEqual(answered, [])
                    self.assertEqual(db.get(IMInbound, first_id).status, "processed")
                    self.assertEqual(answered, ["first\npart 7\npart 14"])
                    self.assertEqual(list(db.scalars(select(IMInbound.status).where(IMInbound.binding_id == connection))), ["processed"] * 3)

    def test_coalesce_stops_at_deterministic_command(self):
        engine = _setup_db()
        self.addCleanup(engine.dispose)
        with Session(engine) as db:
            db.add(User(id="u1", tenant_id="t1", username="u1", username_normalized="u1", email="u1@example.com", password_hash="x", display_name="U1"))
            db.add(Workspace(id="w1", name="Personal", owner_user_id="u1", workspace_kind="personal"))
            binding = IMBinding(id="b1", workspace_id="w1", user_id="u1", connection="wechat:bot1", sender="wx_u1")
            db.add(binding)
            now = utc_now()
            r1 = IMInbound(id="r1", workspace_id="w1", connection="wechat:bot1", message_id="m1", binding_id="b1", text="图1", media_json='[{"kind":"image","filename":"1.png"}]', created_at=now)
            r2 = IMInbound(id="r2", workspace_id="w1", connection="wechat:bot1", message_id="m2", binding_id="b1", text="补充问题", media_json="", created_at=now + timedelta(seconds=1))
            r3 = IMInbound(id="r3", workspace_id="w1", connection="wechat:bot1", message_id="m3", binding_id="b1", text="#状态", media_json="", created_at=now + timedelta(seconds=2))
            db.add_all([r1, r2, r3])
            db.commit()

            with patch.object(im_channels, "_target", return_value=(binding, None)), patch.object(
                im_channels, "_prepare_inbound_media", return_value=("图1\n补充问题", [])
            ), patch.object(im_channels, "_answer", return_value="AI 回答"):
                ok = im_channels.process(db, Settings(), "r1")
                self.assertTrue(ok)
            self.assertEqual(db.get(IMInbound, "r2").status, "processed")
            self.assertEqual(db.get(IMInbound, "r3").status, "queued")

    def test_feishu_docx_block_markdown_roundtrip(self):
        md = "# 架构方案\n\n- 模块 A\n- [x] 已完成\n> 引用说明\n```\nprint(1)\n```"
        blocks = feishu_ecosystem.markdown_to_docx_blocks(md)
        self.assertGreaterEqual(len(blocks), 5)
        self.assertEqual(blocks[0]["block_type"], 3)
        roundtrip = feishu_ecosystem.blocks_to_markdown(blocks)
        self.assertIn("# 架构方案", roundtrip)
        self.assertIn("- 模块 A", roundtrip)
        self.assertIn("- [x] 已完成", roundtrip)
        self.assertIn("> 引用说明", roundtrip)

    def test_feishu_ecosystem_tool_execution_with_mock_api(self):
        engine = _setup_db()
        self.addCleanup(engine.dispose)
        with Session(engine) as db:
            runtime = SimpleNamespace(
                extensions=SimpleNamespace(db=db),
                settings=Settings(),
                workspace_id="w1",
                actor_id="u1",
            )
            with patch.object(
                feishu_ecosystem,
                "_feishu_request",
                return_value={"data": {"event": {"event_id": "ev_1"}}, "identity": "user", "domain": "feishu"},
            ) as req_mock:
                res = feishu_ecosystem.execute(
                    runtime,
                    "feishu_calendar_manage",
                    {
                        "action": "create_event",
                        "summary": "周会",
                        "start_time": "1796000000",
                        "end_time": "1796003600",
                    },
                )
                self.assertEqual(res["data"]["event"]["event_id"], "ev_1")
                req_mock.assert_called_once()


if __name__ == "__main__":
    unittest.main()
