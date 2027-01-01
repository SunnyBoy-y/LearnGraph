from io import BytesIO
from types import SimpleNamespace as NS

from PIL import Image
import pytest

from app.core.errors import AppError
from app.providers.remote.sandbox import SandboxCapabilityMismatch, validate_agent_argv
from app.services.chat import ChatService
from app.services.execution_control import Control
from app.services.sandbox import SandboxAgentWorkspaceService


def test_execution_control_has_no_call_token_or_time_budget_limit():
    c = Control("")
    c.count = 500
    c.tokens = 10_000_000
    c.started -= 7200
    assert c.limited() is False
    assert c.block("sandbox_exec", {"command": "ls"}) is None
    assert c.block("sandbox_publish_file", {"path": "Snowfall.mp4"}) is None
    assert c.block("sandbox_publish_image", {"path": "cover.jpg"}) is None


def test_budget_exhausted_wrapup_notice_and_fallback_constant():
    from app.providers.ports.model import ProviderChatMessage, ProviderStreamEvent
    from app.services.rich_response import TOOL_PROTOCOL_SUPPRESSED_FALLBACK, rich_events

    messages = [ProviderChatMessage(role="user", content="整理考点")]
    ChatService._append_budget_exhausted_wrapup_notice(messages, strict=False)
    ChatService._append_budget_exhausted_wrapup_notice(messages, strict=False)
    assert len(messages) == 2
    assert messages[-1].context_kind == "execution_budget"
    assert "工具已关闭" in messages[-1].content

    ChatService._append_budget_exhausted_wrapup_notice(messages, strict=True)
    ChatService._append_budget_exhausted_wrapup_notice(messages, strict=True)
    assert len(messages) == 3
    assert messages[-1].context_kind == "execution_budget_retry"
    assert "绝对不要再调用任何工具" in messages[-1].content

    suppressed = list(
        rich_events(
            [
                ProviderStreamEvent("text_delta", content="<tool_call>{}</tool_call>"),
                ProviderStreamEvent("completed", finish_reason="stop"),
            ],
            allow_tool_calls=False,
        )
    )
    assert suppressed[0].type == "text_delta"
    assert suppressed[0].content == TOOL_PROTOCOL_SUPPRESSED_FALLBACK


def test_effective_turn_tools_preserves_tools_without_budget_limits():
    svc = ChatService.__new__(ChatService)
    c = Control("")
    c.count = 500
    c.tokens = 1_500_000
    svc._turn_control = c
    tools = [{"type": "function", "function": {"name": "sandbox_exec"}}]
    assert svc._effective_turn_tools(tools) == tools


def test_validate_agent_command_argv_allows_long_shell_scripts_up_to_16384():
    argv = validate_agent_argv(("bash", "-lc", "echo " + ("a" * 5000)))
    assert len(argv[2]) == 5005
    with pytest.raises(SandboxCapabilityMismatch):
        validate_agent_argv(("bash", "-lc", "a" * 16_385))
    with pytest.raises(SandboxCapabilityMismatch):
        validate_agent_argv(("python", "a" * 4_097))


@pytest.mark.parametrize(
    ("image_format", "declared", "expected"),
    [
        ("PNG", "image/jpeg", "image/png"),
        ("JPEG", "image/png", "image/jpeg"),
        ("WEBP", "image/jpeg", "image/png"),
        ("GIF", "image/png", "image/png"),
    ],
)
def test_prepare_multimodal_image_uses_actual_format(image_format, declared, expected):
    buf = BytesIO()
    Image.new("RGB", (32, 24)).save(buf, format=image_format)
    file = NS(id="image", original_name="photo.jpg", mime_type=declared)
    original = buf.getvalue()
    mime, data = ChatService._prepare_multimodal_image(file, original + b"trailing-metadata")
    assert mime == expected and b"trailing-metadata" not in data
    with Image.open(BytesIO(data)) as decoded:
        assert Image.MIME[decoded.format] == mime
        assert decoded.size == (32, 24) and decoded.convert("RGB").getpixel((5, 4)) == (0, 0, 0)
    assert file.mime_type == declared


@pytest.mark.parametrize("kind", ["non-image", "truncated", "unsupported"])
def test_prepare_multimodal_image_rejects_invalid_or_unsupported_content(kind):
    file = NS(id="image", original_name="photo.jpg", mime_type="image/jpeg")
    data = b"not an image"
    if kind != "non-image":
        buf = BytesIO()
        Image.new("RGB", (32, 24)).save(buf, format="PPM" if kind == "unsupported" else "PNG")
        data = buf.getvalue() if kind == "unsupported" else buf.getvalue()[:-16]
    with pytest.raises(AppError) as error:
        ChatService._prepare_multimodal_image(file, data)
    assert error.value.code == "invalid_image_attachment"


def test_prepare_multimodal_image_reencodes_large_motion_photo_jpeg():
    buf = BytesIO()
    Image.new("RGB", (64, 64), color=(12, 34, 56)).save(buf, format="JPEG", quality=90)
    motion_photo_bytes = buf.getvalue() + (b"\x00" * (3 * 1024 * 1024))
    fake_file = NS(id="f1", original_name="MVIMG_test.jpg", mime_type="image/jpeg")
    mime, out = ChatService._prepare_multimodal_image(fake_file, motion_photo_bytes)
    assert mime == "image/jpeg"
    assert len(out) < 100 * 1024


def test_sandbox_read_image_returns_ephemeral_image_without_publishing():
    buf = BytesIO()
    Image.new("RGB", (32, 24), color=(200, 100, 50)).save(buf, format="PNG")
    png_bytes = buf.getvalue()

    svc = SandboxAgentWorkspaceService.__new__(SandboxAgentWorkspaceService)
    svc._resolve_session = lambda sid, cid: NS(id=sid or "sb-1")
    svc._read_workspace_bytes = lambda cid, path, session: png_bytes
    result = svc.read_image(chat_session_id="chat-1", path="frames.png")
    assert result["image_attached"] is True
    assert result["width"] == 32 and result["height"] == 24
    assert result["model_image_parts"][0]["type"] == "input_image"
    assert result["model_image_parts"][0]["image_url"].startswith("data:image/png;base64,")
