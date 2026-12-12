"""Generated files and static visuals use the native IM media transports."""
import io
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from PIL import Image
import pytest

from app.domain.im_models import IMInbound
from app.domain.models import Message, MessageSubmission
from app.services import im_channels as im
from app.services.im_tools import execute, SEND_TOOL_NAME
from app.services.im_visuals import visual_html, render_visual_to_png
import test_im_proactive_tools as proactive_fixtures


@pytest.fixture
def env():
    case = proactive_fixtures.TestImProactiveTools()
    case.setUp()
    yield case
    case.tearDown()


@pytest.fixture
def png():
    stream = io.BytesIO()
    Image.new("RGB", (80, 80), "#2563eb").save(stream, "PNG")
    return stream.getvalue()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
@pytest.mark.parametrize("extension,mime", [("svg", "image/svg+xml"), ("html", "text/html")])
def test_proactive_web_files_become_native_png(env, png, platform, extension, mime):
    getattr(env, f"_setup_{platform}")()
    original = env._store_file(f"diagram.{extension}", b'<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>', mime)
    with (patch("app.services.im_visuals.render_visual_to_png", return_value=png),
          patch(f"app.services.im_{platform}.send_image", return_value="image-receipt") as image,
          patch(f"app.services.im_{platform}.send_file") as file):
        result = im.proactive_send_im(env.db, env.settings, env.ctx, channel=platform, attachments=[{"file_id": original.id}])
    assert result["ok"]
    image.assert_called_once()
    file.assert_not_called()
    assert image.call_args.args[1] == png
    assert image.call_args.args[2] == "diagram.png"
    sent = result["channels"][platform]["media_sent"][0]
    assert sent["kind"] == "image" and sent["file_id"] != original.id


def test_force_file_preserves_original(env):
    env._setup_feishu()
    source = env._store_file("source.svg", b"<svg/>", "image/svg+xml")
    with patch("app.services.im_feishu.send_file", return_value="file") as send:
        im.proactive_send_im(env.db, env.settings, env.ctx, channel="feishu", attachments=[{"file_id": source.id, "kind": "file"}])
    assert send.call_args.args[1:3] == (b"<svg/>", "source.svg")


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
def test_automatic_reply_routes_file_and_visual(env, png, platform):
    setup = getattr(env, f"_setup_{platform}")()
    binding = setup[-1]
    binding.session_id = "session"
    source = env._store_file("report.csv", b"a,b\n1,2", "text/csv")
    row = IMInbound(workspace_id=env.ctx.workspace_id, connection=binding.connection, message_id="question", text="生成报告")
    parts = [{"kind": "file", "file_id": source.id}, {"kind": "visual", "html": "<svg/>"}]
    with (patch.object(im, "_collect_assistant_part_media_and_sources", return_value=(parts, [])),
          patch("app.services.im_visuals.render_visual_to_png", return_value=png)):
        text, media = im._build_outbound_media(env.db, env.settings, row, binding, env.ctx, "完成")
    assert text == "完成"
    with (patch(f"app.services.im_{platform}.send_image", return_value="img") as image,
          patch(f"app.services.im_{platform}.send_file", return_value="file") as file):
        im._deliver_media_items(env.db, env.settings, env.ctx, is_wechat=platform == "wechat",
            sender=binding.sender, row_id="out", media_items=media, wechat_kwargs={}, feishu_kwargs={})
    image.assert_called_once()
    file.assert_called_once()
    assert image.call_args.args[1] == png
    assert file.call_args.args[1] == b"a,b\n1,2"


@pytest.mark.parametrize("part_type,data", [
    ("attachment", {"file_id": "output", "filename": "result.xlsx"}),
    ("tool_call", {"tool_name": "sandbox_publish_file", "output": {"file_id": "output"}}),
    ("tool_call", {"tool_name": "desktop_publish_file", "output": {"artifact": {"data": {"file_id": "output"}}}}),
])
def test_published_files_are_collected_without_artifact_part(part_type, data):
    db = MagicMock()
    db.scalars.return_value = [SimpleNamespace(id="part", part_type=part_type, data=data)]
    media = im._collect_assistant_part_media(db, SimpleNamespace(workspace_id="w", message_version_id="v"))
    assert media[0]["file_id"] == "output"


def test_file_reads_are_not_automatically_resent():
    db = MagicMock()
    db.scalars.return_value = [SimpleNamespace(part_type="tool_call", data={"tool_name": "read_file", "output": {"file_id": "private"}})]
    assert im._collect_assistant_part_media(db, SimpleNamespace(workspace_id="w", message_version_id="v")) == []


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
@pytest.mark.parametrize("vector", [False, True])
def test_proactive_attachment_is_not_resent_in_final_reply(env, png, platform, vector):
    binding = getattr(env, f"_setup_{platform}")()[-1]
    binding.session_id = "s"
    source = env._store_file("diagram.svg" if vector else "report.csv", b"source", "image/svg+xml" if vector else "text/csv")
    row = IMInbound(workspace_id=env.ctx.workspace_id, binding_id=binding.id, connection=binding.connection, message_id="incoming", text="生成文件")
    env.db.add(row)
    env.db.flush()
    env.db.add(MessageSubmission(workspace_id=env.ctx.workspace_id, session_id="s", user_message_id="user",
        assistant_message_id="answer", message_version_id="v", status="completed", request_hash="hash",
        idempotency_key_hash=im.digest(f"im:{row.id}")))
    env.db.commit()
    with (patch("app.services.im_visuals.render_visual_to_png", return_value=png) as render,
          patch(f"app.services.im_{platform}.send_image", return_value="image"),
          patch(f"app.services.im_{platform}.send_file", return_value="file")):
        im.proactive_send_im(env.db, env.settings, env.ctx, channel=platform, attachments=[{"file_id": source.id}],
            source_session_id="s", source_message_id="answer")
        with patch.object(im, "_collect_assistant_part_media_and_sources", return_value=([{"kind": "file", "file_id": source.id}], [])):
            _, media = im._build_outbound_media(env.db, env.settings, row, binding, env.ctx, "完成")
    assert media == []
    assert render.call_count == int(vector)


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
@pytest.mark.parametrize("text,allowed", [("生成报告", True), ("生成报告，先不要发送", False)])
def test_agent_can_return_artifact_to_current_channel(env, platform, text, allowed):
    request = Message(workspace_id=env.ctx.workspace_id, session_id="s", role="user", content=text)
    env.db.add(request)
    env.db.commit()
    runtime = SimpleNamespace(extensions=SimpleNamespace(db=env.db), settings=env.settings,
        workspace_id=env.ctx.workspace_id, actor_id=env.ctx.principal.user_id,
        _execution_context=SimpleNamespace(origin=platform),
        _success=lambda *args: args, _failure=lambda *args: args, audit=MagicMock())
    with patch("app.services.im_tools.proactive_send_im", return_value={"ok": True}) as send:
        execute(runtime, SEND_TOOL_NAME, {"file_ids": ["generated"]}, chat_session_id="s",
                source_message_id=request.id, require_turn_authorization=True)
    assert send.called == allowed


def test_streamui_chart_document_and_native_svg_are_visuals():
    chart = {"component": "chart", "props": {"title": "Trend", "columns": [{"key": "n", "label": "Count"}]},
             "rows": [{"label": "A", "values": {"n": 2}}, {"label": "B", "values": {"n": 5}}]}
    assert "polyline" in visual_html("ui", chart)
    svg = {"view_box": "0 0 100 100", "nodes": [{"id": "c", "tag": "circle", "attrs": {"cx": "50", "cy": "50", "r": "40"}, "text": ""}]}
    assert "circle" in visual_html("svg", svg)
    doc = {"component": "document", "blocks": [{"id": "h", "type": "heading", "state": "completed", "text": "Report"},
        {"id": "c", "parent_id": "h", "type": "chart", "state": "completed", "visual": {k:v for k,v in chart.items() if k != "component"}}]}
    html = visual_html("ui", doc)
    assert "Report" in html and "polyline" in html
    assert visual_html("ui", {**chart, "state": "removed"}) is None


def test_renderer_failure_never_reports_text_image_success():
    with patch("app.services.im_media._render_html_via_browser", return_value=None):
        with pytest.raises(Exception, match="Chromium"):
            render_visual_to_png("<svg/>")
