"""带附件发送的回归：preflight 必须能解析附件策略函数。

真实故障（2026-09-14，容器 learngraph-app-1 日志实证）：
``ChatService._validate_context`` 调用了 ``is_special_binary_attachment``，
但该符号没有从 ``app.services.chat_attachment_policy`` 导入。Python 只在运行到
这一行时才解析名字，所以它不影响 import、不影响启动、不影响无附件对话，只在
「这次发送带了附件」时抛 ``NameError``。

现象链：
  POST /api/v1/files                      -> 201（上传本身没问题）
  POST /api/v1/sessions/{id}/messages/stream -> 500 Internal Server Error
  前端 -> 「连接中断，正在重连（n/5）」+「HTTP 500 · http_error · Internal Server Error」

本用例只钉住不改的性质：带附件的发送请求不允许以 500 收场（4xx 是业务拒绝，允许）。
"""

from __future__ import annotations

import base64
import hashlib
import io
from types import SimpleNamespace

import pytest
from PIL import Image

from model_stub import StubModelProvider


def _create_session(client, headers, title="attachment-session"):
    r = client.post("/api/v1/sessions", headers=headers, json={"title": title})
    assert r.status_code in (200, 201), r.text
    return r.json()["id"]


def _upload(client, headers, name="note.txt", content=b"hello attachment", mime="text/plain"):
    r = client.post(
        "/api/v1/files",
        headers=headers,
        files={"file": (name, io.BytesIO(content), mime)},
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


@pytest.fixture
def image_chat(client, register_user, auth_headers, stub_chat_service, monkeypatch):
    from app.api.routers import chat as chat_router
    from app.providers.ports.model import ProviderStreamEvent
    from app.providers.remote.openai import ProviderHTTPError

    state = SimpleNamespace(mode="native", urls=[], errors=[], prompts=[], partial=False)

    class ImageModel(StubModelProvider):
        supports_image_input = True
        supports_structured_chat = True

        def stream_chat(self, messages, **kwargs):
            state.urls.extend(
                part["image_url"] for message in messages for part in message.content_parts or []
                if part["type"] == "input_image"
            )
            if state.errors:
                status, message = state.errors.pop(0)
                if state.partial:
                    yield ProviderStreamEvent(type="text_delta", content="Partial result. " * 50)
                raise ProviderHTTPError(message, status_code=status)
            yield from super().stream_chat(messages, **kwargs)

    class PrimaryModel(StubModelProvider):
        supports_structured_chat = True
        image_input_mode = "external_vision"

        def stream_chat(self, messages, **kwargs):
            state.prompts.append(messages[-1].content)
            yield from super().stream_chat(messages, **kwargs)

    def factory(*args, **kwargs):
        service = stub_chat_service(*args, **kwargs)
        if state.mode == "native":
            service.model_provider = ImageModel()
        else:
            if state.mode == "structured_companion":
                service.model_provider = PrimaryModel()
            else:
                service.model_provider.image_input_mode = state.mode
            service.vision_provider = ImageModel()
        return service

    monkeypatch.setattr(chat_router, "service", factory)
    token, ws, _, _ = register_user()
    state.headers = auth_headers(token, ws)
    state.sid = _create_session(client, state.headers)
    state.messages = f"/api/v1/sessions/{state.sid}/messages"
    return state


def _send(client, state, ids):
    return client.post(f"{state.messages}/stream", headers=state.headers,
                       json={"content": "描述图片", "file_ids": ids, "agent_mode": False})


def _answer(client, state):
    rows = client.get(state.messages, headers=state.headers).json()["items"]
    return next(row for row in rows if row["role"] == "assistant")


def _png(color="red"):
    buf = io.BytesIO()
    Image.new("RGB", (64, 48), color).save(buf, "PNG")
    return buf.getvalue()


def test_document_stream_precedes_index_and_validates_jobs(client, image_chat, monkeypatch):
    import pymupdf
    from app.api.routers import chat as router
    from app.services.durable_queue import run_one_durable_job

    ids, jobs = [], []
    headers = image_chat.headers
    for n in range(2):
        with pymupdf.open() as doc:
            doc.new_page().insert_text((40, 40), f'Network attachment {n}')
            fid = _upload(client, headers, f'notes-{n}.pdf', doc.tobytes(), 'application/pdf')
        ids.append(fid)
        jobs.append(client.post(f'/api/v1/files/{fid}/parse', headers=headers).json()['id'])
    url = f'{image_chat.messages}/stream'
    body = {'content': 'Network attachment', 'file_ids': ids, 'agent_mode': False}
    query = {'document_job_id': jobs}
    assert client.post(url, headers=headers, json=body).status_code == 409
    assert client.post(url, headers=headers, params=query, json={**body, 'file_ids': ids[:1]}).status_code == 422
    original = router.wait_for_attachments

    def run_after_progress(*args):
        events = original(*args)
        for _ in jobs:
            yield next(events)
        for _ in jobs:
            assert run_one_durable_job('attachment-test', kind='document.parse_index')
        return (yield from events)

    monkeypatch.setattr(router, 'wait_for_attachments', run_after_progress)
    response = client.post(url, headers=headers, params=query, json=body)
    assert response.status_code == 200, response.text
    assert response.text.count('event: attachment.progress') == 4, response.text
    assert response.text.count('"progress": 100') == 2
    assert response.text.rindex('event: attachment.progress') < response.text.index('event: message.accepted')
    assert 'event: message.completed' in response.text, response.text
    messages = client.get(image_chat.messages, headers=headers).json()['items']
    user = next(row for row in messages if row['role'] == 'user')
    assert {p['data']['file_id'] for p in user['parts'] if p['type'] == 'attachment'} == set(ids)


@pytest.mark.parametrize("mode", ["native", "external_vision", "structured_companion", "auto"])
def test_mislabeled_image_reaches_model_with_detected_mime(client, image_chat, mode):
    image_chat.mode = mode
    headers, sid, image_urls = image_chat.headers, image_chat.sid, image_chat.urls
    buf = io.BytesIO()
    Image.new("RGBA", (16, 12), (20, 80, 190, 128)).save(buf, "PNG")
    png = buf.getvalue()
    file_id = _upload(client, headers, "photo.jpg", png, "image/jpeg")
    response = client.post(
        f"/api/v1/sessions/{sid}/messages/stream",
        headers=headers,
        json={"content": "描述图片", "file_ids": [file_id], "agent_mode": False},
    )
    assert response.status_code == 200, response.text
    assert "event: message.completed" in response.text, response.text
    assert "event: message.failed" not in response.text, response.text
    assert len(image_urls) == 1
    media_type, payload = image_urls[0].split(";base64,", 1)
    assert media_type == "data:image/png"
    assert base64.b64decode(payload, validate=True) == png
    assert client.get(f"/api/v1/files/{file_id}/content", headers=headers).content == png


@pytest.mark.parametrize("mode", ["native", "structured_companion"])
def test_partial_batch_reports_unread_position_and_preserves_order_on_retry(client, image_chat, mode):
    state = image_chat
    state.mode = mode
    blue = _upload(client, state.headers, "blue.JFIF", _png("blue"), "application/octet-stream")
    bad = _upload(client, state.headers, "broken.jpg", b"missing pixels", "image/jpeg")
    red = _upload(client, state.headers, "red.png", _png(), "image/png")
    result = _send(client, state, [red, bad, blue])
    assert "event: message.completed" in result.text, result.text[-2500:]
    assert "第 2 张图片未能读取" in result.text
    assert [base64.b64decode(url.split(",", 1)[1]) for url in state.urls] == [_png(), _png("blue")]
    answer = _answer(client, state)
    assert "第 2 张图片未能读取" in answer["content"]
    assert answer["provider_trace"]["image_input"]["image_count"] == 2
    assert answer["provider_trace"]["image_input"]["unread_image_indices"] == [2]
    retry = client.post(f"{state.messages}/{answer['id']}/retry", headers=state.headers, json={})
    assert "event: message.completed" in retry.text, retry.text[-2500:]
    assert "第 2 张图片未能读取" in _answer(client, state)["content"]
    if mode == "structured_companion":
        assert len(state.prompts) == 2
        assert all("[Image: red.png]" in prompt and "[Image: blue.JFIF]" in prompt for prompt in state.prompts)
    else:
        assert state.urls[2:] == state.urls[:2]


def test_no_usable_image_stops_before_model_invocation(client, image_chat):
    bad = _upload(client, image_chat.headers, "broken.png", b"not an image", "image/png")
    result = _send(client, image_chat, [bad])
    assert "event: message.failed" in result.text and "invalid_image_attachment" in result.text
    assert "event: message.completed" not in result.text and not image_chat.urls


def test_companion_can_finish_batch_when_one_format_and_one_image_are_unreadable(client, image_chat):
    state = image_chat
    state.mode = "structured_companion"
    state.errors = [(415, "unsupported image format")] * 2
    unsupported = _upload(client, state.headers, "vector.svg", b"<svg/>", "image/svg+xml")
    rejected = _upload(client, state.headers, "red.png", _png(), "image/png")
    accepted = _upload(client, state.headers, "blue.png", _png("blue"), "image/png")
    response = _send(client, state, [unsupported, rejected, accepted])
    assert "event: message.completed" in response.text, response.text[-2500:]
    assert len(state.urls) == 3
    assert "[Image: blue.png]" in state.prompts[0] and "[Image: red.png]" not in state.prompts[0]
    answer = _answer(client, state)
    assert answer["provider_trace"]["image_input"]["unread_image_indices"] == [1, 2]
    assert "第 1、2 张图片未能读取" in answer["content"]


def test_chunked_large_scan_is_converted_without_rewriting_original(client, image_chat):
    state = image_chat
    buf = io.BytesIO()
    Image.new("RGB", (3500, 3300), (32, 162, 76)).save(buf, "BMP")
    original = buf.getvalue()
    assert len(original) > 32 * 1024**2
    digest = hashlib.sha256(original).hexdigest()
    size = 8 * 1024**2
    upload = client.post("/api/v1/files/uploads/init", headers=state.headers, json={
        "filename": "scan.jpg", "content_type": "image/jpeg", "source": "chat_attachment",
        "total_size": len(original), "chunk_size": size, "sha256": digest,
    })
    assert upload.status_code == 201, upload.text
    url = f"/api/v1/files/uploads/{upload.json()['upload_id']}"
    for i, start in enumerate(range(0, len(original), size)):
        chunk = client.put(f"{url}/chunks/{i}", headers=state.headers, content=original[start:start + size])
        assert chunk.status_code == 200, chunk.text
    completed = client.post(f"{url}/complete", headers=state.headers)
    assert completed.status_code == 201, completed.text
    file_id = completed.json()["id"]
    result = _send(client, state, [file_id])
    assert "event: message.completed" in result.text, result.text[-2500:]
    preview = base64.b64decode(state.urls[0].split(",", 1)[1])
    assert len(preview) < 4 * 1024**2
    with Image.open(io.BytesIO(preview)) as picture:
        assert picture.format == "PNG" and picture.getpixel((10, 10)) == (32, 162, 76)
    stored = client.get(f"/api/v1/files/{file_id}/content", headers=state.headers)
    assert hashlib.sha256(stored.content).hexdigest() == digest


def test_shared_budget_shrinks_each_image_and_keeps_all_inputs(client, image_chat, monkeypatch):
    limit = 48 * 1024
    monkeypatch.setattr("app.services.chat.MULTIMODAL_TOTAL_INLINE_ENCODED_MAX_BYTES", limit)
    ids = []
    for i in range(3):
        buf = io.BytesIO()
        Image.effect_noise((640, 480), 60 + i).save(buf, format="PNG")
        assert buf.tell() > limit
        ids.append(_upload(client, image_chat.headers, f"noise{i}.png", buf.getvalue(), "image/png"))
    result = _send(client, image_chat, ids)
    assert "event: message.completed" in result.text, result.text[-2500:]
    assert len(image_chat.urls) == 3 and sum(map(len, image_chat.urls)) <= limit
    for url in image_chat.urls:
        with Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1]))) as picture:
            picture.load()
            assert picture.width > 50 and picture.height > 50


def test_retry_after_completed_turn_also_handles_a_rejected_format(client, image_chat):
    state = image_chat
    file_id = _upload(client, state.headers, "photo.png", _png(), "image/png")
    assert "event: message.completed" in _send(client, state, [file_id]).text
    answer = _answer(client, state)
    state.errors = [(400, "invalid_image_format")]
    response = client.post(f"{state.messages}/{answer['id']}/retry", headers=state.headers, json={})
    assert "event: message.completed" in response.text, response.text[-2500:]
    assert len(state.urls) == 3 and state.urls[0] == state.urls[1] != state.urls[2]
    assert _answer(client, state)["provider_trace"]["image_input"]["compatibility_retry"] == "jpeg"


@pytest.mark.parametrize("mode", ["native", "external_vision", "structured_companion"])
def test_model_format_rejection_reencodes_copy_once(client, image_chat, mode):
    state = image_chat
    state.mode = mode
    state.errors = [(415, "unsupported image format")]
    file_id = _upload(client, state.headers, "shot.png", _png(), "image/png")
    result = _send(client, state, [file_id])
    assert "event: message.completed" in result.text, result.text[-2500:]
    assert len(state.urls) == 2
    for url, fmt in zip(state.urls, ["PNG", "JPEG"]):
        header, data = url.split(";base64,", 1)
        with Image.open(io.BytesIO(base64.b64decode(data, validate=True))) as image:
            assert image.format == fmt and header == "data:" + Image.MIME[fmt]
            assert image.getpixel((5, 5)) == pytest.approx((255, 0, 0), abs=3)
    assert _answer(client, state)["provider_trace"]["image_input"]["compatibility_retry"] == "jpeg"
    assert client.get(f"/api/v1/files/{file_id}/content", headers=state.headers).content == _png()


@pytest.mark.parametrize("status,message,partial,expected", [
    (400, "invalid_image_format", False, 2), (401, "invalid image", False, 1),
    (400, "invalid model settings", False, 1), (415, "unsupported image format", True, 1),
])
def test_no_replay_on_unrelated_errors_partial_output_or_repeated_rejection(client, image_chat, status, message, partial, expected):
    state = image_chat
    state.errors = [(status, message)] * 3
    state.partial = partial
    file_id = _upload(client, state.headers, "shot.png", _png(), "image/png")
    result = _send(client, state, [file_id])
    assert "event: message.failed" in result.text, result.text[-2500:]
    assert len(state.urls) == expected
    if expected == 2:
        assert "image_provider_rejected" in result.text


def test_stream_with_single_attachment_is_not_500(
    client, register_user, auth_headers, stub_chat_service
):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    sid = _create_session(client, headers)
    file_id = _upload(client, headers)

    r = client.post(
        f"/api/v1/sessions/{sid}/messages/stream",
        headers=headers,
        json={"content": "看下这个附件", "file_ids": [file_id]},
    )
    assert r.status_code != 500, r.text
    assert "NameError" not in r.text


def test_stream_with_multiple_attachments_is_not_500(
    client, register_user, auth_headers, stub_chat_service
):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    sid = _create_session(client, headers)
    first = _upload(client, headers, name="a.txt", content=b"first attachment")
    second = _upload(client, headers, name="b.txt", content=b"second attachment")

    r = client.post(
        f"/api/v1/sessions/{sid}/messages/stream",
        headers=headers,
        json={"content": "两个附件一起看", "file_ids": [first, second]},
    )
    assert r.status_code != 500, r.text
    assert "NameError" not in r.text
