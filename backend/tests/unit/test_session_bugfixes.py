from io import BytesIO
from types import SimpleNamespace as NS

from PIL import Image
import pytest

from app.providers.remote.sandbox import SandboxCapabilityMismatch, validate_agent_argv
from app.services.chat import ChatService
from app.services.execution_control import Control
from app.services.sandbox import SandboxAgentWorkspaceService


def test_execution_control_allows_pure_delivery_after_budget_limit():
    c = Control("")
    c.tokens = 1_500_000
    assert c.limited() is True
    assert c.block("sandbox_exec", {"command": "ls"}) == "Task budget reached. Summarize completed work and pending checks."
    assert c.block("sandbox_publish_file", {"path": "out.html", "content": "<html/>"}) == "Task budget reached. Summarize completed work and pending checks."
    assert c.block("sandbox_publish_file", {"path": "Snowfall.mp4"}) is None
    assert c.block("sandbox_publish_image", {"path": "cover.jpg"}) is None
    for _ in range(3):
        c.checkpoint("sandbox_publish_file", {"path": "Snowfall.mp4"}, {})
    assert c.block("sandbox_publish_file", {"path": "Snowfall.mp4"}) == "Task budget reached. Summarize completed work and pending checks."


def test_validate_agent_command_argv_allows_long_shell_scripts_up_to_16384():
    argv = validate_agent_argv(("bash", "-lc", "echo " + ("a" * 5000)))
    assert len(argv[2]) == 5005
    with pytest.raises(SandboxCapabilityMismatch):
        validate_agent_argv(("bash", "-lc", "a" * 16_385))
    with pytest.raises(SandboxCapabilityMismatch):
        validate_agent_argv(("python", "a" * 4_097))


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
