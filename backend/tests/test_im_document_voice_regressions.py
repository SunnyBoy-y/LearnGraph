import io
import struct
import wave
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

from app.core.errors import AppError
from app.services import feishu_ecosystem as feishu
from app.services import im_media, im_wechat
from app.services import feishu_oauth as oauth
from app.core.config import Settings


@pytest.fixture
def runtime():
    return SimpleNamespace(
        extensions=SimpleNamespace(db=None), settings=None,
        workspace_id="ws", actor_id="user",
    )


def response(data):
    return {"data": data, "identity": "user", "domain": "feishu"}


def wav_audio(rate=24_000, frames=2400):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(rate)
        stream.writeframes(b"\x00\x00" * frames)
    return buf.getvalue()


def silk_audio(frames=5):
    return b"\x02#!SILK_V3" + (struct.pack("<h", 2) + b"ab") * frames


def test_doc_delete_uses_target_parent_index_and_revision(runtime):
    with patch.object(feishu, "_feishu_request", side_effect=[
        response({"document": {"document_id": "doc", "revision_id": 7}}),
        response({"block": {"block_id": "target", "parent_id": "nested"}}),
        response({"block": {"block_id": "nested", "children": ["keep", "target", "last"]}}),
        response({"document_revision_id": 8}),
    ]) as request:
        feishu.execute(runtime, "feishu_doc_manage", {
            "action": "delete_block", "document_id": "doc", "block_id": "target",
        })
    assert request.call_count == 4
    deletion = request.call_args.kwargs
    assert deletion["path"] == "/docx/v1/documents/doc/blocks/nested/children/batch_delete"
    assert deletion["json_body"] == {"start_index": 1, "end_index": 2}
    assert deletion["params"]["document_revision_id"] == 7


def test_doc_delete_refuses_stale_target_without_writing(runtime):
    with patch.object(feishu, "_feishu_request", side_effect=[
        response({"document": {"revision_id": 3}}),
        response({"block": {"block_id": "target", "parent_id": "nested"}}),
        response({"block": {"block_id": "nested", "children": ["keep"]}}),
    ]) as request:
        with pytest.raises(AppError) as error:
            feishu.execute(runtime, "feishu_doc_manage", {
                "action": "delete_block", "document_id": "doc", "block_id": "target",
            })
    assert error.value.code == "feishu_block_not_in_parent"
    assert all(c.kwargs["method"] == "GET" for c in request.call_args_list)


def test_doc_read_follows_all_pages(runtime):
    with patch.object(feishu, "_feishu_request", side_effect=[
        response({"items": [{"block_type": 2, "text": {"elements": [{"text_run": {"content": "first"}}]}}], "has_more": True, "page_token": "next"}),
        response({"items": [{"block_type": 2, "text": {"elements": [{"text_run": {"content": "last"}}]}}], "has_more": False}),
    ]) as request:
        result = feishu.execute(runtime, "feishu_doc_manage", {"action": "read", "document_id": "doc"})
    assert result["markdown"] == "first\nlast"
    assert result["block_count"] == 2
    assert request.call_args.kwargs["params"]["page_token"] == "next"


def test_doc_read_rejects_broken_pagination(runtime):
    with patch.object(feishu, "_feishu_request", return_value=response({"items": [], "has_more": True})):
        with pytest.raises(AppError) as error:
            feishu.execute(runtime, "feishu_doc_manage", {"action": "read", "document_id": "doc"})
    assert error.value.code == "feishu_invalid_pagination"


def test_doc_list_blocks_exposes_page_cursor(runtime):
    with patch.object(feishu, "_feishu_request", return_value=response({"items": []})) as request:
        feishu.execute(runtime, "feishu_doc_manage", {
            "action": "list_blocks", "document_id": "doc", "page_token": "p2", "page_size": 20,
        })
    assert request.call_args.kwargs["params"] == {"page_size": 20, "page_token": "p2"}


def test_doc_append_chunks_large_content(runtime):
    with patch.object(feishu, "_feishu_request", return_value=response({"children": []})) as request:
        result = feishu.execute(runtime, "feishu_doc_manage", {
            "action": "append", "document_id": "doc", "content": "\n".join(f"line {i}" for i in range(123)),
        })
    sizes = [len(call.kwargs["json_body"]["children"]) for call in request.call_args_list]
    assert sizes == [50, 50, 23]
    assert result["written_block_count"] == 123


def test_doc_partial_append_reports_progress(runtime):
    with patch.object(feishu, "_feishu_request", side_effect=[
        response({"children": []}), AppError(503, "feishu_unavailable", "timeout"),
    ]):
        with pytest.raises(AppError) as error:
            feishu.execute(runtime, "feishu_doc_manage", {
                "action": "append", "document_id": "doc", "content": "line\n" * 51,
            })
    assert error.value.details["document_id"] == "doc"
    assert error.value.details["written_block_count"] == 50
    assert error.value.details["retry_safe"] is False


@pytest.mark.parametrize("document", ["https://example.feishu.cn/docx/abc?from=copy#part", "abc"])
def test_doc_accepts_docx_urls_and_tokens(runtime, document):
    with patch.object(feishu, "_feishu_request", return_value=response({"content": "ok"})) as request:
        feishu.execute(runtime, "feishu_doc_manage", {"action": "get_raw_content", "document_id": document})
    assert request.call_args.kwargs["path"] == "/docx/v1/documents/abc/raw_content"


def test_doc_resolves_wiki_link_before_read(runtime):
    with patch.object(feishu, "_feishu_request", side_effect=[
        response({"node": {"obj_type": "docx", "obj_token": "abc"}}),
        response({"content": "ok"}),
    ]) as request:
        feishu.execute(runtime, "feishu_doc_manage", {
            "action": "get_raw_content", "document_id": "https://example.feishu.cn/wiki/node1",
        })
    assert request.call_args_list[0].kwargs["params"] == {"token": "node1"}
    assert request.call_args.kwargs["path"] == "/docx/v1/documents/abc/raw_content"


def test_drive_listing_passes_pagination(runtime):
    with patch.object(feishu, "_feishu_request", return_value=response({"files": []})) as request:
        feishu.execute(runtime, "feishu_drive_wiki", {
            "action": "list_files", "page_size": 25, "page_token": "next-folder",
        })
    assert request.call_args.kwargs["params"]["page_token"] == "next-folder"
    assert request.call_args.kwargs["params"]["page_size"] == 25


@pytest.mark.parametrize("payload", [[], None, "not-an-object"])
def test_feishu_rejects_nonobject_json_response(payload):
    transport = httpx.MockTransport(lambda request: httpx.Response(200, content=b"null") if payload is None else httpx.Response(200, json=payload))
    client = httpx.Client(transport=transport)
    with patch.object(feishu, "_resolve_token", return_value=("token", "feishu", "user")), patch.object(feishu.httpx, "Client", return_value=client):
        with pytest.raises(AppError) as error:
            feishu._feishu_request(None, None, workspace_id="ws", user_id="user", method="GET", path="/docx/v1/documents/doc")
    assert error.value.code == "feishu_invalid_response"


def test_wechat_voice_does_not_silently_send_file():
    with patch.object(im_media, "convert_audio_to_silk", return_value=None), patch.object(im_wechat, "send_file") as send_file:
        with pytest.raises(AppError) as error:
            im_wechat.send_audio("user", b"broken", "bad.wav", "nonce", bot_token="token", context_token="context")
    assert error.value.code == "wechat_voice_encoding_failed"
    send_file.assert_not_called()


def test_wechat_voice_detects_silk_from_bytes_not_extension():
    audio = silk_audio()
    with patch.object(im_wechat, "_upload_media", return_value={"encrypt_query_param": "ref", "aes_key": "key", "encrypt_type": 1}) as upload, patch.object(im_wechat, "_send_ilink_message", return_value="receipt") as send:
        im_wechat.send_audio("user", audio, "voice.bin", "nonce", bot_token="token", context_token="context")
    assert upload.call_args.args[1] == audio
    assert send.call_args.args[1][0]["voice_item"]["playtime"] == 100


def test_wechat_voice_rejects_fake_silk_extension():
    with patch.object(im_media, "convert_audio_to_silk", return_value=None), patch.object(im_wechat, "_upload_media") as upload, patch.object(im_wechat, "_send_ilink_message"):
        with pytest.raises(AppError):
            im_wechat.send_audio("user", b"not-silk", "fake.silk", "nonce", bot_token="token", context_token="context")
    upload.assert_not_called()


def test_audio_conversion_does_not_encode_wrong_sample_rate():
    with patch.object(im_media, "convert_audio_with_ffmpeg", return_value=None), patch.object(im_media, "encode_pcm_to_silk", return_value=silk_audio()) as encode:
        result = im_media.convert_audio_to_silk(wav_audio(rate=44_100), src_ext=".wav", sample_rate=24_000)
    assert result is None
    encode.assert_not_called()


def test_tts_native_voice_requires_successful_silk_encoding():
    class TTS:
        async def stream(self, text):
            yield SimpleNamespace(audio=b"\x00\x00" * 2400, sample_rate=24_000)

        async def close(self):
            pass

    with patch.object(im_media, "tts_provider_for_workspace", return_value=TTS()), patch.object(im_media, "encode_pcm_to_silk", return_value=None):
        with pytest.raises(AppError) as error:
            im_media.synthesize_tts_audio(None, SimpleNamespace(workspace_id="ws"), None, text="hello", prefer_silk=True)
    assert error.value.code == "wechat_voice_encoding_failed"


def test_wechat_send_rejects_empty_success_body():
    transport = httpx.MockTransport(lambda request: httpx.Response(200, json={}))
    client = httpx.Client(transport=transport)
    with patch.object(im_wechat.httpx, "Client", return_value=client):
        with pytest.raises(AppError) as error:
            im_wechat._send_ilink_message("user", [{"type": 3}], "nonce", bot_token="token", context_token="context")
    assert error.value.code == "wechat_unavailable"


def test_oauth_management_permissions_are_explicit_and_reported():
    settings = Settings(feishu_oauth_scopes="")
    reads = oauth._requested_scopes(settings, read_features=["document", "drive"])
    assert "docx:document " not in reads + " "
    assert not any(oauth.write_permissions(reads).values())
    scopes = oauth._requested_scopes(settings, read_features=[], write_features=["document", "drive"])
    assert set(scopes.split()) == {"docx:document", "drive:drive"}
    assert all(oauth.write_permissions(scopes).values())
    assert oauth.read_permissions(scopes)["document"] is True


def test_oauth_read_selection_does_not_inherit_configured_management_scope():
    scopes = oauth._requested_scopes(Settings(feishu_oauth_scopes="docx:document drive:drive offline_access"), read_features=["document"])
    assert set(scopes.split()) == {"docx:document:readonly", "offline_access"}


@pytest.mark.parametrize("arguments", [
    {"read_features": [], "write_features": []},
    {"read_features": ["unknown"]},
    {"write_features": ["unknown"]},
    {"scope": "docx:document", "read_features": ["document"]},
])
def test_oauth_rejects_invalid_or_ambiguous_feature_selection(arguments):
    with pytest.raises(AppError):
        oauth._requested_scopes(Settings(feishu_oauth_scopes=""), **arguments)


def test_doc_create_content_uses_batched_writes(runtime):
    with patch.object(feishu, "_feishu_request", side_effect=[
        response({"document": {"document_id": "newdoc"}}),
        response({"children": []}), response({"children": []}),
    ]) as request:
        result = feishu.execute(runtime, "feishu_doc_manage", {
            "action": "create", "title": "report", "content": "line\n" * 51,
        })
    assert request.call_count == 3
    assert result["written_block_count"] == 51
    assert result["data"]["document"]["document_id"] == "newdoc"


def test_silk_duration_rejects_truncated_frames():
    assert im_media.silk_duration_ms(silk_audio(12)) == 240
    assert im_media.silk_duration_ms(silk_audio(12)[:-1]) == 0
    assert im_media.silk_duration_ms(b"\x02#!SILK_V3") == 0
    assert im_media.silk_duration_ms(silk_audio(12) + b"\xff\xff") == 240


@pytest.mark.parametrize("document", ["../doc", "https://untrusted.test/docx/doc", "https://a.feishu.cn.evil.test/docx/doc", "https://example.feishu.cn/sheets/abc"])
def test_doc_rejects_unsupported_or_unsafe_resource_links(runtime, document):
    with patch.object(feishu, "_feishu_request") as request:
        with pytest.raises(AppError):
            feishu.execute(runtime, "feishu_doc_manage", {"action": "read", "document_id": document})
    request.assert_not_called()


def test_doc_update_requires_explicit_content_to_avoid_erasing_text(runtime):
    with patch.object(feishu, "_feishu_request") as request:
        with pytest.raises(AppError) as error:
            feishu.execute(runtime, "feishu_doc_manage", {"action": "update_block", "document_id": "doc", "block_id": "target"})
    assert error.value.code == "feishu_content_required"
    request.assert_not_called()


@pytest.mark.parametrize("action", ["move_to_wiki", "create_node"])
def test_wiki_moves_existing_document_instead_of_creating_empty_node(runtime, action):
    with patch.object(feishu, "_feishu_request", return_value=response({"wiki_token": "node"})) as request:
        feishu.execute(runtime, "feishu_drive_wiki", {
            "action": action, "space_id": "space", "obj_token": "doc", "parent_node_token": "parent",
        })
    assert request.call_args.kwargs["path"] == "/wiki/v2/spaces/space/nodes/move_docs_to_wiki"
    assert request.call_args.kwargs["json_body"] == {"obj_type": "docx", "obj_token": "doc", "parent_wiki_token": "parent"}


def test_wiki_new_node_preserves_requested_title(runtime):
    with patch.object(feishu, "_feishu_request", return_value=response({"node": {}})) as request:
        feishu.execute(runtime, "feishu_drive_wiki", {"action": "create_node", "space_id": "space", "name": "report"})
    assert request.call_args.kwargs["path"] == "/wiki/v2/spaces/space/nodes"
    assert request.call_args.kwargs["json_body"]["title"] == "report"
    assert "origin_node_token" not in request.call_args.kwargs["json_body"]
