"""IM agents retain source audio and use the shared authorized tool runtime."""
from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from app.core.errors import AppError
from app.domain.im_models import IMInbound
from app.domain.im_models import IMOutbound
from app.domain.models import FileRecord
from app.providers.ports.transcription import TranscriptionResult
from app.providers.ports.model import ProviderStreamEvent
from app.services import im_channels as im
from app.services.agent_runtime import AgentToolRuntime
from app.services.chat import ChatService
from app.services.im_media import store_im_bytes
from app.services.mcp_skills import MCPAndSkillService
from app.services.prompt_context import AgentExecutionContext
from test_channel_hub import _make_env


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
@pytest.mark.parametrize("asr_result", ["自动识别内容", "", AppError(503, "asr_unavailable", "Unavailable")])
def test_inbound_audio_remains_attached_even_when_auto_asr_fails(tmp_path, platform, asr_result):
    db, settings, ctx, binding = _make_env(tmp_path)
    binding.connection = f"{platform}:bot1"
    row = IMInbound(workspace_id=ctx.workspace_id, connection=binding.connection, binding_id=binding.id,
        message_id="audio-inbound", text="", authored_text="", media_json=json.dumps([{
            "kind": "audio", "source": platform, "filename": "voice.ogg", "mime_type": "audio/ogg",
            "file_key": "audio-resource",
        }]))
    db.add(row)
    db.commit()
    with (patch("app.services.im_wechat.download_media", return_value=b"OggS-test"),
          patch("app.services.im_feishu.download_message_resource", return_value=b"OggS-test"),
          patch("app.services.im_media.transcribe_im_audio",
                **({"side_effect": asr_result} if isinstance(asr_result, Exception) else {"return_value": asr_result}))):
        prompt, file_ids = im._prepare_inbound_media(db, settings, row, binding, ctx)
    assert len(file_ids) == 1
    audio = db.get(FileRecord, file_ids[0])
    assert audio.mime_type == "audio/ogg"
    assert f"file_id={audio.id}" in prompt
    assert "transcribe_audio" in prompt
    if isinstance(asr_result, str) and asr_result:
        assert asr_result in prompt
    else:
        assert "自动转写未成功" in prompt
    db.close()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
def test_im_catalog_keeps_processing_tools_and_deferred_discovery(tmp_path, platform):
    db, settings, ctx, _binding = _make_env(tmp_path)
    extensions = MCPAndSkillService(db, ctx.workspace_id, ctx.principal.user_id, settings)
    runtime = AgentToolRuntime(workspace_id=ctx.workspace_id, actor_id=ctx.principal.user_id,
        search_provider=None, extensions=extensions, sandbox=None, sandbox_authorized=False, settings=settings)
    service = ChatService(db, ctx.workspace_id, ctx.principal.user_id, None,
                          settings=settings, agent_tool_runtime=runtime)
    service.set_execution_context(AgentExecutionContext(user_id=ctx.principal.user_id,
        workspace_id=ctx.workspace_id, origin=platform))
    definitions = service._agent_tool_definitions(True, False, capability_families=set())
    names = {tool["function"]["name"] for tool in definitions}
    assert "transcribe_audio" not in names
    assert {"analyze_image", "create_chart", "ui_stream",
            "canvas_emit_magic_card", "canvas_emit_trusted_component", "list_session_files",
            "lg_capability_search", "lg_capability_activate", "send_im_message"} <= names
    assert "show_native_widget" not in names
    assert "sandbox_exec" not in names  # No sandbox was authorized in this fixture.
    result = extensions.search_capabilities("ASR 音频转录")
    asr = next(item["descriptor"] for item in result["results"]
               if item["descriptor"]["function_name"] == "transcribe_audio")
    assert asr["activation_required"] and asr["capability_id"] == "runtime:transcribe_audio"
    assert runtime._execution_context.origin == platform
    service.set_execution_context(AgentExecutionContext(user_id=ctx.principal.user_id, workspace_id=ctx.workspace_id))
    app_names = {tool["function"]["name"] for tool in service._agent_tool_definitions(True, False, capability_families=set())}
    assert app_names - names <= {"show_native_widget", "lg_goal_ask", "lg_goal_ask_batch"}
    assert names <= app_names
    db.close()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
@pytest.mark.parametrize("silk", [False, True])
def test_channel_agent_calls_asr_with_original_audio(tmp_path, platform, silk):
    db, settings, ctx, _binding = _make_env(tmp_path)
    source_bytes = b"#!SILK_V3-test" if silk else b"RIFF-test-audio"
    file = store_im_bytes(db, ctx, settings, filename="voice.silk" if silk else "voice.wav",
                          mime_type="application/octet-stream", content=source_bytes)
    runtime = AgentToolRuntime(workspace_id=ctx.workspace_id, actor_id=ctx.principal.user_id,
        search_provider=None, extensions=SimpleNamespace(db=db), sandbox=None, sandbox_authorized=False, settings=settings)
    service = ChatService(db, ctx.workspace_id, ctx.principal.user_id, None, settings=settings, agent_tool_runtime=runtime)
    service.set_execution_context(AgentExecutionContext(user_id=ctx.principal.user_id, workspace_id=ctx.workspace_id, origin=platform))
    provider = SimpleNamespace(provider_id="asr-test", model_id="asr-test", remote_capability=True, available=True,
        transcribe=MagicMock(return_value=TranscriptionResult(text="真实工具返回的转写", language="zh", duration_seconds=1)))
    with (patch("app.providers.factory.transcription_provider_for_workspace", return_value=provider),
          patch("app.services.agent_runtime.BillingService"),
          patch("app.services.im_media.decode_silk_to_wav", return_value=b"RIFF-decoded") as decode):
        output, meta, _ = runtime.execute({"id": "asr-call", "function": {"name": "transcribe_audio",
            "arguments": json.dumps({"file_id": file.id, "language": "zh"})}},
            allowed_domains=[], chat_session_id="im-session", disclosed_tool_names={"transcribe_audio"})
    assert meta["status"] == "completed"
    assert json.loads(output)["text"] == "真实工具返回的转写"
    sent = provider.transcribe.call_args.kwargs
    assert sent["filename"] == "voice.wav"
    assert sent["mime_type"] in {"audio/wav", "audio/x-wav", "audio/vnd.wave"}
    assert sent["content"] == (b"RIFF-decoded" if silk else source_bytes)
    assert decode.call_count == int(silk)
    db.close()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
def test_isolated_tool_worker_inherits_channel_context(platform):
    worker_db = MagicMock()
    worker = SimpleNamespace(execute=MagicMock(return_value=("ok", {}, [])))
    service = ChatService.__new__(ChatService)
    service.agent_tool_runtime = None
    service.tool_worker_factory = lambda _db: worker
    service._check_execution_guard = lambda *_: None
    service._agent_model_supports_image_input = lambda: False
    service._location_tool_kwargs = lambda _call: {}
    context = AgentExecutionContext(user_id="u", workspace_id="w", origin=platform, channel_binding_id="binding")
    service.set_execution_context(context)
    with patch("app.core.database.SessionLocal", return_value=worker_db):
        service._run_agent_tool_isolated({"function": {"name": "transcribe_audio"}}, [], "im-session",
            assistant_message_id=None, assistant_version_id=None, source_message_id=None,
            disclosed_tool_names={"transcribe_audio"})
    assert worker._execution_context is context
    worker_db.close.assert_called_once()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
def test_im_audio_runs_through_agent_tool_loop_after_automatic_asr_failure(tmp_path, platform):
    from sqlalchemy import select

    db, settings, ctx, binding = _make_env(tmp_path)
    # The fake provider reads the attachment from this thread's in-memory SQLite session.
    settings = settings.model_copy(update={"stream_delta_window_ms": 0})
    binding.connection = f"{platform}:bot1"
    row = IMInbound(workspace_id=ctx.workspace_id, connection=binding.connection, binding_id=binding.id,
        message_id="agent-audio-loop", text="请转写这段录音", authored_text="请转写这段录音",
        media_json=json.dumps([{"kind": "audio", "source": platform, "filename": "voice.wav",
            "mime_type": "audio/wav", "file_key": "audio-resource"}]))
    db.add(row)
    db.commit()
    calls = []

    class Provider:
        available = supports_agent_tools = supports_structured_chat = True
        remote_capability = False
        provider_id = "local_mock"
        model_id = "local-mock"
        thinking_mode = "off"
        actual_reasoning_effort = None
        search_route = "disabled"
        last_usage = {}

        def stream_chat(self, messages, *args, tools=None, **kwargs):
            calls.append(messages)
            names = {tool["function"]["name"] for tool in tools}
            if len(calls) == 1:
                assert "transcribe_audio" not in names and "lg_capability_activate" in names
                yield ProviderStreamEvent("tool_calls", tool_calls=[{"id": "activate-asr", "type": "function",
                    "function": {"name": "lg_capability_activate",
                                 "arguments": json.dumps({"capability_ids": ["runtime:transcribe_audio"]})}}])
                yield ProviderStreamEvent("completed", finish_reason="tool_calls")
            elif len(calls) == 2:
                assert "transcribe_audio" in names
                audio = db.scalar(select(FileRecord).where(FileRecord.original_name == "voice.wav"))
                assert audio is not None
                assert any(audio.id in str(message.content) for message in messages)
                yield ProviderStreamEvent("tool_calls", tool_calls=[{"id": "channel-asr", "type": "function",
                    "function": {"name": "transcribe_audio", "arguments": json.dumps({"file_id": audio.id})}}])
                yield ProviderStreamEvent("completed", finish_reason="tool_calls")
            else:
                assert any(message.role == "tool" and "测试录音转写结果" in str(message.content) for message in messages)
                yield ProviderStreamEvent("text_delta", content="转写结果：测试录音转写结果")
                yield ProviderStreamEvent("completed", finish_reason="stop")

        def generate_json(self, *args, **kwargs):
            return {}

    def build(db, **kwargs):
        extensions = MCPAndSkillService(db, ctx.workspace_id, ctx.principal.user_id, settings)
        runtime = AgentToolRuntime(workspace_id=ctx.workspace_id, actor_id=ctx.principal.user_id,
            search_provider=None, extensions=extensions, sandbox=None, sandbox_authorized=False, settings=settings)
        return ChatService(db, ctx.workspace_id, ctx.principal.user_id, Provider(), settings=settings, agent_tool_runtime=runtime)

    asr = SimpleNamespace(provider_id="asr-test", model_id="asr-test", remote_capability=True, available=True,
        transcribe=MagicMock(return_value=TranscriptionResult(text="测试录音转写结果")))
    with (patch.object(im, "_target", return_value=(binding, ctx)),
          patch("app.services.chat_service_factory.build_chat_service", build),
          patch("app.services.im_wechat.download_media", return_value=b"RIFF-audio-test"),
          patch("app.services.im_feishu.download_message_resource", return_value=b"RIFF-audio-test"),
          patch("app.services.im_media.transcribe_im_audio", return_value=""),
          patch("app.providers.factory.transcription_provider_for_workspace", return_value=asr),
          patch("app.services.agent_runtime.BillingService"),
          patch("app.services.durable_queue.enqueue_memory_extraction")):
        assert im.process(db, settings, row.id)
    assert len(calls) == 3
    asr.transcribe.assert_called_once()
    assert "测试录音转写结果" in db.get(IMOutbound, row.id).text
    db.close()
