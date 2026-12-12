import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.api.deps import WorkspaceContext
from app.api.routers.im import (
    ImProactiveAttachmentRequest,
    ImProactiveSendRequest,
    proactive_send,
    proactive_status,
)
from app.core.config import Settings
from app.core.errors import AppError
from app.core.security import Principal
from app.domain.im_models import IMBinding, IMChannelConfig, IMChannelState
from app.domain.models import Base, User, Workspace
from app.services.agent_runtime import AgentToolRuntime
from app.services.im_channels import (
    encode_feishu_secret_payload,
    encode_wechat_secret_payload,
    get_proactive_im_status,
    proactive_send_im,
)
from app.services.im_media import infer_im_media_kind, store_im_bytes
from app.services.im_tools import SEND_TOOL_NAME, STATUS_TOOL_NAME, execute as execute_im_tool, tool_definitions
from app.services.provider_secrets import encrypt_provider_secret


class TestImProactiveTools(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        db_path = Path(self.tmp.name) / "test.db"
        self.engine = create_engine("sqlite:///:memory:", future=True)
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, future=True)
        self.db = self.Session()
        self.settings = Settings(
            database_url="sqlite:///:memory:",
            storage_root=Path(self.tmp.name) / "storage",
            secret_key="test-secret-key-for-im-proactive-tools",
            durable_queue_enabled=True,
        )
        self.user = User(id="u-1", tenant_id="t-1", username="u1", username_normalized="u1", password_hash="x")
        self.ws = Workspace(id="ws-1", tenant_id="t-1", name="Personal", workspace_kind="personal", owner_user_id="u-1")
        self.team_ws = Workspace(id="ws-team", tenant_id="t-1", name="Team", workspace_kind="team", owner_user_id="u-1")
        self.db.add_all([self.user, self.ws, self.team_ws])
        self.db.commit()
        self.ctx = WorkspaceContext(
            principal=Principal("u-1", "u1", "t-1", "test"),
            workspace=self.ws,
            permissions=frozenset(),
        )

    def tearDown(self):
        self.db.close()
        self.engine.dispose()
        self.tmp.cleanup()

    def _setup_wechat(self, *, context_token: str = "ctx-wx-1", expired: bool = False):
        enc = encrypt_provider_secret(
            self.settings,
            encode_wechat_secret_payload(
                bot_token="wx-bot-token",
                base_url="https://ilinkai.weixin.qq.com",
                ilink_user_id="wx-user-1@im.wechat",
            ),
        )
        cfg = IMChannelConfig(
            provider="wechat",
            user_id="u-1",
            workspace_id="ws-1",
            app_id="bot-wx-1",
            secret_ciphertext=enc.ciphertext,
            secret_algorithm=enc.algorithm,
            secret_key_provider=enc.key_provider,
            secret_key_version=enc.key_version,
            enabled=True,
        )
        self.db.add(cfg)
        self.db.flush()
        state = IMChannelState(config_id=cfg.id, context_token=context_token, session_expired=expired)
        binding = IMBinding(
            workspace_id="ws-1",
            user_id="u-1",
            connection="wechat:bot-wx-1",
            sender="wx-user-1@im.wechat",
        )
        self.db.add_all([state, binding])
        self.db.commit()
        return cfg, state, binding

    def _setup_feishu(self):
        enc = encrypt_provider_secret(
            self.settings,
            encode_feishu_secret_payload("fs-secret", domain="feishu"),
        )
        cfg = IMChannelConfig(
            provider="feishu",
            user_id="u-1",
            workspace_id="ws-1",
            app_id="cli_fs_1",
            secret_ciphertext=enc.ciphertext,
            secret_algorithm=enc.algorithm,
            secret_key_provider=enc.key_provider,
            secret_key_version=enc.key_version,
            enabled=True,
        )
        self.db.add(cfg)
        self.db.flush()
        binding = IMBinding(
            workspace_id="ws-1",
            user_id="u-1",
            connection="feishu:cli_fs_1",
            sender="ou_feishu_1",
        )
        self.db.add(binding)
        self.db.commit()
        return cfg, binding

    def _store_file(self, filename: str, content: bytes, mime_type: str):
        return store_im_bytes(
            self.db,
            self.ctx,
            self.settings,
            filename=filename,
            content=content,
            mime_type=mime_type,
            source="test",
        )

    def test_infer_im_media_kind(self):
        self.assertEqual(infer_im_media_kind("a.png", "image/png"), "image")
        self.assertEqual(infer_im_media_kind("b.mp3", "audio/mpeg"), "audio")
        self.assertEqual(infer_im_media_kind("c.mp4", "video/mp4"), "video")
        self.assertEqual(infer_im_media_kind("d.pdf", "application/pdf"), "file")
        self.assertEqual(infer_im_media_kind("clip.mov", "application/octet-stream"), "video")

    def test_proactive_status_reflects_wechat_context_and_feishu_binding(self):
        status0 = get_proactive_im_status(self.db, self.settings, workspace_id="ws-1", user_id="u-1")
        self.assertTrue(status0["available"])
        self.assertFalse(status0["channels"]["wechat"]["can_send"])
        self.assertEqual(status0["channels"]["wechat"]["reason"], "not_configured")

        self._setup_wechat(context_token="")
        status1 = get_proactive_im_status(self.db, self.settings, workspace_id="ws-1", user_id="u-1")
        self.assertFalse(status1["channels"]["wechat"]["can_send"])
        self.assertEqual(status1["channels"]["wechat"]["reason"], "wechat_context_missing")
        self.assertTrue(status1["channels"]["wechat"]["voice_delivery"]["file_fallback"])
        self.assertTrue(status1["channels"]["wechat"]["voice_delivery"]["share_link_fallback"])
        self.assertEqual(status1["channels"]["wechat"]["voice_delivery"]["confirmation"], "api_acceptance_only")

        self._setup_feishu()
        status2 = get_proactive_im_status(self.db, self.settings, workspace_id="ws-1", user_id="u-1")
        self.assertTrue(status2["channels"]["feishu"]["can_send"])
        self.assertIn("video", status2["supported_types"])

        team_status = get_proactive_im_status(self.db, self.settings, workspace_id="ws-team", user_id="u-1")
        self.assertFalse(team_status["available"])
        self.assertEqual(team_status["reason"], "personal_workspace_required")

    def test_proactive_send_to_wechat_all_media_types(self):
        self._setup_wechat(context_token="ctx-ready")
        img = self._store_file("chart.png", b"\x89PNG\r\n\x1a\n1234", "image/png")
        doc = self._store_file("report.pdf", b"%PDF-1.4\nbody", "application/pdf")
        aud = self._store_file("note.wav", b"RIFF1234WAVE", "audio/wav")
        vid = self._store_file("demo.mp4", b"\x00\x00\x00\x18ftypmp42", "video/mp4")

        with (
            patch("app.services.im_wechat.send_text", return_value="rcpt-txt") as send_txt,
            patch("app.services.im_wechat.send_image", return_value="rcpt-img") as send_img,
            patch("app.services.im_wechat.send_file", return_value="rcpt-file") as send_file,
            patch("app.services.im_wechat.send_audio", return_value="rcpt-aud") as send_aud,
            patch("app.services.im_wechat.send_video", return_value="rcpt-vid") as send_vid,
            patch("app.services.im_media.synthesize_tts_audio", return_value=(b"RIFFtts", "tts.wav", "audio/wav", 2100)),
            patch("app.services.im_media.render_html_to_png", return_value=b"\x89PNGhtml"),
        ):
            res = proactive_send_im(
                self.db,
                self.settings,
                self.ctx,
                channel="wechat",
                text="主动推送测试",
                attachments=[
                    {"file_id": img.id, "kind": "auto"},
                    {"file_id": doc.id, "kind": "auto"},
                    {"file_id": aud.id, "kind": "auto"},
                    {"file_id": vid.id, "kind": "auto"},
                ],
                voice_text="这是一条语音播报",
                html_content="<div>Hello</div>",
                idempotency_key="k-1",
            )

        self.assertTrue(res["ok"])
        self.assertTrue(res["channels"]["wechat"]["sent"])
        send_txt.assert_called_once()
        self.assertEqual(send_img.call_count, 2)  # chart.png + html_content png
        self.assertEqual(send_file.call_count, 3)  # document + two audio backups
        self.assertEqual(send_aud.call_count, 2)  # note.wav + tts.wav
        send_vid.assert_called_once()
        self.assertEqual(send_vid.call_args.kwargs["context_token"], "ctx-ready")

    def test_proactive_send_all_handles_partial_wechat_missing_context_while_feishu_succeeds(self):
        self._setup_wechat(context_token="")
        self._setup_feishu()
        vid = self._store_file("clip.mp4", b"\x00\x00\x00\x18ftypmp42", "video/mp4")

        with (
            patch("app.services.im_feishu.send_text", return_value="fs-txt") as fs_txt,
            patch("app.services.im_feishu.send_video", return_value="fs-vid") as fs_vid,
        ):
            res = proactive_send_im(
                self.db,
                self.settings,
                self.ctx,
                channel="all",
                text="同步推送",
                attachments=[{"file_id": vid.id, "kind": "auto"}],
            )

        self.assertFalse(res["ok"])
        self.assertTrue(res["partial"])
        self.assertFalse(res["channels"]["wechat"]["sent"])
        self.assertEqual(res["channels"]["wechat"]["error_code"], "wechat_context_missing")
        self.assertTrue(res["channels"]["feishu"]["sent"])
        fs_txt.assert_called_once()
        fs_vid.assert_called_once()

    def test_proactive_send_marks_wechat_session_expired(self):
        _cfg, state, _binding = self._setup_wechat(context_token="ctx-1")
        with patch(
            "app.services.im_wechat.send_text",
            side_effect=AppError(422, "wechat_session_expired", "expired"),
        ):
            with self.assertRaises(AppError) as err:
                proactive_send_im(self.db, self.settings, self.ctx, channel="wechat", text="hi")
        self.assertEqual(err.exception.code, "wechat_session_expired")
        self.db.refresh(state)
        self.assertTrue(state.session_expired)

    def test_proactive_tts_failure_cannot_succeed_by_sending_text_only(self):
        self._setup_wechat(context_token="ctx-ready")
        with patch("app.services.im_media.synthesize_tts_audio", return_value=None), patch("app.services.im_wechat.send_text") as send:
            with self.assertRaises(AppError) as error:
                proactive_send_im(self.db, self.settings, self.ctx, channel="wechat", text="caption", voice_text="hello")
        self.assertEqual(error.exception.code, "tts_unavailable")
        send.assert_not_called()

    def test_voice_api_acceptance_still_sends_a_receivable_audio_file(self):
        self._setup_wechat()
        audio = self._store_file("voice.wav", b"RIFFtestWAVE", "audio/wav")
        with (
            patch("app.services.im_wechat.send_audio", return_value="voice-id") as voice,
            patch("app.services.im_wechat.send_file", return_value="file-id") as backup,
        ):
            result = proactive_send_im(self.db, self.settings, self.ctx, channel="wechat",
                                       attachments=[{"file_id": audio.id}])
        self.assertTrue(result["ok"])
        self.assertEqual(result["channels"]["wechat"]["receipt"], "file-id")
        self.assertEqual(result["channels"]["wechat"]["media_sent"][0]["delivery_method"], "audio_file_backup")
        voice.assert_called_once()
        self.assertEqual(backup.call_args.args[1], b"RIFFtestWAVE")

    def test_existing_silk_audio_gets_a_playable_wav_backup(self):
        self._setup_wechat()
        audio = self._store_file("voice.silk", b"\x02#!SILK_V3data", "audio/silk")
        with (
            patch("app.services.im_wechat.send_audio", return_value="voice-id"),
            patch("app.services.im_media.decode_silk_to_wav", return_value=b"RIFFwavWAVE"),
            patch("app.services.im_wechat.send_file", return_value="file-id") as backup,
        ):
            result = proactive_send_im(self.db, self.settings, self.ctx, channel="wechat", attachments=[{"file_id": audio.id}])
        self.assertTrue(result["ok"])
        self.assertEqual(backup.call_args.args[1:3], (b"RIFFwavWAVE", "voice.wav"))

    def test_voice_encoding_failure_preserves_tts_audio_for_file_backup(self):
        self._setup_wechat()
        with (
            patch("app.services.im_media.synthesize_tts_audio", return_value=(b"RIFFttsWAVE", "reply.wav", "audio/wav", 1000)) as tts,
            patch("app.services.im_wechat.send_audio", side_effect=AppError(422, "wechat_voice_encoding_failed", "SILK failed")),
            patch("app.services.im_wechat.send_file", return_value="file-id") as backup,
        ):
            result = proactive_send_im(self.db, self.settings, self.ctx, channel="wechat", voice_text="hello")
        self.assertTrue(result["ok"])
        self.assertFalse(tts.call_args.kwargs["prefer_silk"])
        self.assertEqual(backup.call_args.args[1], b"RIFFttsWAVE")

    def test_wechat_failed_file_sends_expiring_share_with_preview_origin(self):
        from app.services.artifact_gateway import ArtifactGatewayService
        from app.domain.models import ArtifactShareToken
        from sqlalchemy import select

        self._setup_wechat()
        record = self._store_file("报告.txt", b"original-file", "text/plain")
        with (
            patch("app.services.im_wechat.send_file", side_effect=AppError(503, "wechat_upload_failed", "upload failed")),
            patch("app.services.sandbox_preview_config.effective_subapp_preview_origin", return_value="https://preview.example.com"),
            patch("app.services.im_wechat.send_text", return_value="share-receipt") as send,
        ):
            result = proactive_send_im(self.db, self.settings, self.ctx, channel="wechat",
                                       attachments=[{"file_id": record.id}])
        delivered = result["channels"]["wechat"]["media_sent"][0]
        self.assertTrue(result["ok"])
        self.assertEqual(delivered["delivery_method"], "share_link")
        self.assertEqual(delivered["native_error_code"], "wechat_upload_failed")
        self.assertTrue(delivered["share_url"].startswith("https://preview.example.com/api/v1/artifact-share/"))
        self.assertIn(delivered["share_url"], send.call_args.args[1])
        token = self.db.scalar(select(ArtifactShareToken))
        self.assertIsNotNone(token.expires_at)
        version = ArtifactGatewayService(self.db, "", "", "").resolve_share_token(delivered["share_url"].rsplit("/", 1)[1])
        self.assertEqual(version.file_id, record.id)
        from datetime import timedelta
        from app.domain.models import utc_now

        token.expires_at = utc_now() - timedelta(seconds=1)
        self.db.commit()
        with self.assertRaises(AppError) as expired:
            ArtifactGatewayService(self.db, "", "", "").resolve_share_token(delivered["share_url"].rsplit("/", 1)[1])
        self.assertEqual(expired.exception.code, "artifact_share_not_found")

    def test_voice_backup_failure_uses_share_link(self):
        self._setup_wechat()
        record = self._store_file("voice.wav", b"RIFFvoiceWAVE", "audio/wav")
        with (
            patch("app.services.im_wechat.send_audio", return_value="unconfirmed-voice"),
            patch("app.services.im_wechat.send_file", side_effect=AppError(422, "wechat_rejected", "rejected")),
            patch("app.services.sandbox_preview_config.effective_subapp_preview_origin", return_value="https://preview.example.com"),
            patch("app.services.im_wechat.send_text", return_value="share-id"),
        ):
            result = proactive_send_im(self.db, self.settings, self.ctx, channel="wechat",
                                       attachments=[{"file_id": record.id}])
        self.assertTrue(result["ok"])
        self.assertEqual(result["channels"]["wechat"]["media_sent"][0]["delivery_method"], "share_link")

    def test_failed_file_with_local_origin_still_sends_configured_share_link(self):
        self._setup_wechat()
        record = self._store_file("a.txt", b"file", "text/plain")
        with (
            patch("app.services.im_wechat.send_file", side_effect=AppError(422, "wechat_rejected", "rejected")),
            patch("app.services.sandbox_preview_config.effective_subapp_preview_origin", return_value="http://localhost:18001"),
            patch("app.services.im_wechat.send_text", return_value="share-id") as send,
        ):
            result = proactive_send_im(self.db, self.settings, self.ctx, channel="wechat", attachments=[{"file_id": record.id}])
        self.assertTrue(result["ok"])
        self.assertIn("http://localhost:18001/api/v1/artifact-share/", send.call_args.args[1])
        self.assertIn("服务所在设备打开", send.call_args.args[1])

    def test_failed_file_without_origin_reports_actionable_error(self):
        self._setup_wechat()
        record = self._store_file("a.txt", b"file", "text/plain")
        with (
            patch("app.services.im_wechat.send_file", side_effect=AppError(422, "wechat_rejected", "rejected")),
            patch("app.services.sandbox_preview_config.effective_subapp_preview_origin", return_value=None),
            patch("app.services.im_wechat.send_text") as send,
            self.assertRaises(AppError) as error,
        ):
            proactive_send_im(self.db, self.settings, self.ctx, channel="wechat", attachments=[{"file_id": record.id}])
        self.assertEqual(error.exception.code, "wechat_share_origin_unavailable")
        self.assertEqual(error.exception.details["native_error_code"], "wechat_rejected")
        send.assert_not_called()

    def test_proactive_native_voice_failure_does_not_block_other_channel(self):
        self._setup_wechat(context_token="ctx-ready")
        self._setup_feishu()
        with (
            patch("app.services.im_media.synthesize_tts_audio", side_effect=[
                AppError(422, "wechat_voice_encoding_failed", "SILK unavailable"),
                (b"OggSvoice", "reply.ogg", "audio/ogg", 1000),
            ]),
            patch("app.services.im_feishu.send_audio", return_value="feishu-voice") as send,
        ):
            result = proactive_send_im(self.db, self.settings, self.ctx, channel="all", voice_text="hello")
        self.assertFalse(result["ok"])
        self.assertTrue(result["partial"])
        self.assertEqual(result["channels"]["wechat"]["error_code"], "wechat_voice_encoding_failed")
        self.assertTrue(result["channels"]["feishu"]["sent"])
        send.assert_called_once()

    def test_im_tools_execute_with_sandbox_paths_and_runtime_definitions(self):
        self._setup_feishu()
        published_file = self._store_file("out.xlsx", b"PK\x03\x04xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        sandbox = MagicMock()
        sandbox.publish_workspace_file.return_value = {
            "file_id": published_file.id,
            "filename": "out.xlsx",
        }
        extensions = SimpleNamespace(
            db=self.db,
            agent_tool_definitions=lambda **kwargs: [],
            _authorized_packages=lambda: [],
        )
        runtime = AgentToolRuntime(
            workspace_id="ws-1",
            actor_id="u-1",
            search_provider=None,
            extensions=extensions,
            sandbox=sandbox,
            sandbox_authorized=True,
            settings=self.settings,
        )
        defs = runtime.definitions(
            agent_mode_enabled=True,
            web_search_enabled=False,
            memory_enabled=False,
        )
        names = {d["function"]["name"] for d in defs}
        self.assertIn(STATUS_TOOL_NAME, names)
        self.assertIn(SEND_TOOL_NAME, names)

        status_content, _meta, _sources = execute_im_tool(runtime, STATUS_TOOL_NAME, {}, chat_session_id="sess-1")
        status_data = json.loads(status_content)
        self.assertTrue(status_data["channels"]["feishu"]["can_send"])

        with patch("app.services.im_feishu.send_file", return_value="fs-xlsx") as send_file:
            send_content, send_meta, _ = execute_im_tool(
                runtime,
                SEND_TOOL_NAME,
                {"channel": "feishu", "sandbox_paths": ["outputs/out.xlsx"]},
                chat_session_id="sess-1",
            )
        send_data = json.loads(send_content)
        self.assertTrue(send_data["ok"])
        self.assertEqual(send_meta["attachment_count"], 1)
        sandbox.publish_workspace_file.assert_called_once()
        send_file.assert_called_once()

    def test_router_proactive_endpoints(self):
        self._setup_feishu()
        img = self._store_file("pic.png", b"\x89PNGpic", "image/png")
        status_payload = proactive_status(self.db, self.ctx, self.settings)
        self.assertTrue(status_payload["channels"]["feishu"]["can_send"])

        with patch("app.services.im_feishu.send_file", return_value="fs-raw-img") as send_file:
            sent = proactive_send(
                "feishu",
                ImProactiveSendRequest(
                    attachments=[ImProactiveAttachmentRequest(file_id=img.id, kind="file")],
                ),
                self.db,
                self.ctx,
                self.settings,
            )
        self.assertTrue(sent["ok"])
        send_file.assert_called_once()


if __name__ == "__main__":
    unittest.main()
