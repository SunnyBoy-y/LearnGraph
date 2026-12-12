from unittest import TestCase
from unittest.mock import patch

from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.database import Base
from app.domain.im_models import (
    ChannelConversation, ChannelDeliveryRecord, ChannelMessage, ChannelMessagePart,
    IMBinding, IMInbound, IMMessageContext, IMOutbound,
)
from app.domain.migration_models import MaintenanceLock
from app.domain.models import ChatSession, DurableJob, Message, MessagePartRecord, MessageSubmission, MessageVersion, User, Workspace
from app.services import im_channels as im


class TestIMCompletedReply(TestCase):
    def test_completed_wechat_reply_queues_text_and_its_own_media(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        models = (User, Workspace, ChatSession, Message, MessageVersion, MessagePartRecord,
                  MessageSubmission, ChannelConversation, ChannelDeliveryRecord, ChannelMessage, ChannelMessagePart,
                  IMBinding, IMInbound, IMMessageContext, IMOutbound, DurableJob, MaintenanceLock)
        Base.metadata.create_all(engine, tables=[model.__table__ for model in models])
        with Session(engine) as db:
            binding = IMBinding(id="binding", workspace_id="workspace", user_id="user",
                                connection="wechat:bot", sender="sender", session_id="session")
            db.add_all([
                binding,
                IMInbound(id="question", workspace_id="workspace", connection=binding.connection,
                          message_id="incoming", binding_id=binding.id, text="你好"),
                Message(id="answer", workspace_id="workspace", session_id="session", role="assistant", content="你好！"),
                MessageSubmission(workspace_id="workspace", session_id="session",
                                  idempotency_key_hash=im.digest("im:question"), request_hash="test",
                                  user_message_id="user-message", assistant_message_id="answer",
                                  message_version_id="answer-version", status="completed"),
                MessagePartRecord(workspace_id="workspace", message_version_id="answer-version", ordinal=0,
                                  part_type="text", status="completed", content="你好！"),
                MessagePartRecord(workspace_id="workspace", message_version_id="other-version", ordinal=0,
                                  part_type="image", status="completed", data={"file_id": "unrelated"}),
            ])
            db.commit()
            with patch.object(im, "_target", return_value=(binding, None)), patch(
                "app.services.chat_service_factory.build_chat_service"
            ) as service:
                self.assertTrue(im.process(db, Settings(), "question"))
                service.return_value.create_stream.assert_not_called()

            outbound = db.get(IMOutbound, "question")
            self.assertEqual(db.get(IMInbound, "question").status, "processed")
            self.assertEqual(outbound.text, "你好！")
            self.assertFalse(outbound.media_json)
            self.assertEqual(db.scalar(select(DurableJob.kind)), "im.send")

            db.add(MessagePartRecord(workspace_id="workspace", message_version_id="answer-version", ordinal=1,
                                     part_type="image", status="completed", data={"file_id": "picture"}))
            db.commit()
            submission = db.scalar(select(MessageSubmission))
            self.assertEqual(im._collect_assistant_part_media(db, submission), [
                {"kind": "image", "file_id": "picture", "filename": "picture.png", "mime_type": "image/png"},
            ])
