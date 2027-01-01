"""Conditional timeline reads preserve auth, pagination and mutation visibility."""
from __future__ import annotations

from datetime import timedelta

from app.core.database import SessionLocal
from app.domain.models import Message, utc_now


def _session(client, headers, title="cached timeline"):
    response = client.post("/api/v1/sessions", headers=headers, json={"title": title})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _messages(workspace_id, session_id, count=4):
    now = utc_now()
    with SessionLocal() as db:
        rows = [
            Message(
                workspace_id=workspace_id,
                session_id=session_id,
                role="user" if index % 2 == 0 else "assistant",
                content=f"message {index}",
                status="completed",
                created_at=now + timedelta(seconds=index),
            )
            for index in range(count)
        ]
        db.add_all(rows)
        db.commit()
        return [row.id for row in rows]


def _assert_cache_headers(response):
    assert response.headers["etag"].startswith('"')
    assert response.headers["etag"].endswith('"')
    assert response.headers["cache-control"] == "private, no-cache"
    assert {item.strip().lower() for item in response.headers["vary"].split(",")} >= {
        "authorization", "x-workspace-id",
    }


def test_timeline_json_matches_existing_nested_data_contract(client, register_user, auth_headers):
    from fastapi.encoders import jsonable_encoder
    from app.domain.schemas.chat import MessageListPageView
    from app.services.chat import ChatService

    token, workspace, *_ = register_user("timeline_json")
    headers = auth_headers(token, workspace)
    sid = _session(client, headers)
    mid, = _messages(workspace, sid, 1)
    for nested in ({"currency": "元", "number": 1e-7, "list": [True, None, "\n"]},
                   {"nested": [{"_sa_instance_state": "private", "keep": "visible"}]}):
        with SessionLocal() as db:
            db.get(Message, mid).parts = [{"type": "text", "content": "中文", "data": nested}]
            db.commit()
            page = ChatService(db, workspace, "reader", None).list_messages_page(sid, limit=1, compact=False)
            expected = jsonable_encoder(MessageListPageView.model_validate(page))
        response = client.get(f"/api/v1/sessions/{sid}/messages?limit=1&compact=false", headers=headers)
        assert response.status_code == 200 and response.json() == expected
        assert response.headers["content-type"] == "application/json"


def test_sqlite_page_releases_idle_session_before_hashing_or_encoding(client, register_user, auth_headers, monkeypatch):
    from app.api.routers import chat
    from app.core import timeline_tokens
    from app.services.timeline_page import TimelinePageSource

    # Inherited timelines and legacy databases still use the full digest.
    monkeypatch.setattr(timeline_tokens, 'read_token', lambda *_: None)

    token, workspace, *_ = register_user("timeline_pool")
    headers = auth_headers(token, workspace)
    sid = _session(client, headers)
    _messages(workspace, sid)
    stages = []
    release, encode, fingerprint = chat.release_idle_connection, chat._timeline_json, TimelinePageSource.fingerprint

    def close_read(db):
        release(db)
        assert not db.in_transaction()
        stages.append("released")

    def render(payload):
        stages.append("encode")
        return encode(payload)

    def digest(source, scope):
        stages.append("fingerprint")
        return fingerprint(source, scope)

    monkeypatch.setattr(chat, "release_idle_connection", close_read)
    monkeypatch.setattr(chat, "_timeline_json", render)
    monkeypatch.setattr(TimelinePageSource, "fingerprint", digest)
    url = f"/api/v1/sessions/{sid}/messages?limit=2&compact=false"
    page = client.get(url, headers=headers)
    assert page.status_code == 200 and stages == ["released", "encode"]
    stages.clear()
    assert client.get(url, headers={**headers, "If-None-Match": page.headers["etag"]}).status_code == 304
    assert stages[:2] == ["released", "fingerprint"]


def test_sqlite_revalidation_skips_decoding_but_observes_entire_page(client, register_user, auth_headers, monkeypatch):
    from collections import OrderedDict

    from app.api.routers import chat
    from app.services.timeline_page import TimelinePageSource

    token, workspace, *_ = register_user("etag_page")
    headers = auth_headers(token, workspace)
    sid = _session(client, headers)
    ids = _messages(workspace, sid)
    hidden = {"type": "tool_call", "data": {"artifact_registry": {"suppressed": True}}}
    with SessionLocal() as db:
        row = db.get(Message, ids[2])
        row.parts = [{"type": "text", "content": "原文"}, hidden]
        row.provider_trace = {"custom": "one"}
        db.commit()
    url = f"/api/v1/sessions/{sid}/messages?limit=2&compact=false"
    monkeypatch.setattr(chat, "_page_validators", OrderedDict())
    monkeypatch.setattr(chat, "_MAX_PAGE_VALIDATORS", 2)
    decoded = []
    original = TimelinePageSource.messages

    def decode(source):
        decoded.append(len(source.rows))
        return original(source)

    monkeypatch.setattr(TimelinePageSource, "messages", decode)
    first = client.get(url, headers=headers)
    assert len(first.json()["items"][0]["parts"]) == 1
    assert not decoded and not chat._page_validators

    def revalidate(previous):
        return client.get(url, headers={**headers, "If-None-Match": f'"old", W/{previous.headers["etag"]}'})

    for _ in range(3):
        cached = revalidate(first)
        assert cached.status_code == 304 and not cached.content
        _assert_cache_headers(cached)
    assert decoded == [2]
    previous = first
    for name, value in [
        ("parts", [{"type": "text", "content": "修改"}, hidden]),
        ("provider_trace", {"custom": "two"}), ("content", "message x"),
    ]:
        with SessionLocal() as db:
            setattr(db.get(Message, ids[2]), name, value)
            db.commit()
        changed = revalidate(previous)
        assert changed.status_code == 200 and changed.headers["etag"] != previous.headers["etag"]
        assert changed.content == client.get(url, headers=headers).content
        previous = changed
    with SessionLocal() as db:
        db.delete(db.get(Message, ids[0]))
        db.commit()
    changed = revalidate(previous)
    assert changed.status_code == 200 and changed.json()["total_count"] == 3
    assert changed.json()["items"] == previous.json()["items"]
    assert len(chat._page_validators) == 2 and decoded == [2] * 5


def test_warm_page_skips_body_query_and_tracks_raw_edits_and_cursor_deletion(
    client, register_user, auth_headers, monkeypatch,
):
    from app.services.chat import ChatService

    token, workspace, *_ = register_user('fast_page')
    headers = auth_headers(token, workspace)
    sid = _session(client, headers)
    ids = _messages(workspace, sid)
    url = f'/api/v1/sessions/{sid}/messages?limit=2&compact=false&before_id={ids[2]}'
    first = client.get(url, headers=headers)
    check = {**headers, 'If-None-Match': first.headers['etag']}
    assert client.get(url, headers=check).status_code == 304
    with monkeypatch.context() as patch:
        def unexpected_query(*args, **kwargs):
            raise AssertionError('A warm 304 must not load the message window')
        patch.setattr(ChatService, 'timeline_page_source', unexpected_query)
        with SessionLocal() as db:
            db.connection().exec_driver_sql('UPDATE messages SET content=? WHERE id=?', ('rollback', ids[0]))
            db.rollback()
        assert client.get(url, headers=check).status_code == 304
    with SessionLocal() as db:
        db.connection().exec_driver_sql('UPDATE messages SET content=? WHERE id=?', ('new text', ids[0]))
        db.commit()
    changed = client.get(url, headers=check)
    assert changed.status_code == 200 and changed.json()['items'][0]['content'] == 'new text'
    check['If-None-Match'] = changed.headers['etag']
    assert client.get(url, headers=check).status_code == 304
    with SessionLocal() as db:
        db.connection().exec_driver_sql('DELETE FROM messages WHERE id=?', (ids[2],))
        db.commit()
    assert client.get(url, headers=check).status_code == 404


def test_inherited_pages_revalidate_parent_even_when_local_token_is_unchanged(client, register_user, auth_headers):
    from app.domain.models import ChatSession

    token, workspace, *_ = register_user('inherited_page')
    headers = auth_headers(token, workspace)
    parent, child = _session(client, headers), _session(client, headers)
    first, anchor = _messages(workspace, parent, 2)
    _messages(workspace, child, 1)
    with SessionLocal() as db:
        row = db.get(ChatSession, child)
        row.parent_session_id, row.source_message_id = parent, anchor
        db.commit()
    url = f'/api/v1/sessions/{child}/messages?limit=5&compact=false'
    initial = client.get(url, headers=headers)
    check = {**headers, 'If-None-Match': initial.headers['etag']}
    assert client.get(url, headers=check).status_code == 304
    with SessionLocal() as db:
        db.get(Message, first).content = 'parent correction'
        db.commit()
    changed = client.get(url, headers=check)
    assert changed.status_code == 200 and changed.json()['items'][0]['content'] == 'parent correction'


def test_sessions_revalidate_and_invalidate_after_rename_and_delete(
    client, register_user, auth_headers,
):
    token, workspace, _, _ = register_user("etag_sessions")
    headers = auth_headers(token, workspace)
    session_id = _session(client, headers)
    response = client.get("/api/v1/sessions", headers=headers)
    assert response.status_code == 200
    assert isinstance(response.json(), list)
    assert response.json()[0]["id"] == session_id
    _assert_cache_headers(response)
    initial_etag = response.headers["etag"]

    cached = client.get(
        "/api/v1/sessions", headers={**headers, "If-None-Match": initial_etag},
    )
    assert cached.status_code == 304
    assert cached.content == b""
    assert cached.headers["etag"] == initial_etag
    _assert_cache_headers(cached)

    renamed = client.patch(
        f"/api/v1/sessions/{session_id}", headers=headers, json={"title": "renamed"},
    )
    assert renamed.status_code == 200, renamed.text
    changed = client.get(
        "/api/v1/sessions", headers={**headers, "If-None-Match": initial_etag},
    )
    assert changed.status_code == 200
    assert changed.json()[0]["title"] == "renamed"
    assert changed.headers["etag"] != initial_etag

    deleted = client.post(
        f"/api/v1/sessions/{session_id}/delete", headers=headers,
        json={"confirmation_text": "renamed"},
    )
    assert deleted.status_code == 200, deleted.text
    after_delete = client.get(
        "/api/v1/sessions", headers={**headers, "If-None-Match": changed.headers["etag"]},
    )
    assert after_delete.status_code == 200
    assert after_delete.json() == []
    assert after_delete.headers["etag"] != changed.headers["etag"]


def test_message_revalidation_hashes_content_and_detects_deletion(
    client, register_user, auth_headers,
):
    token, workspace, _, _ = register_user("etag_content")
    headers = auth_headers(token, workspace)
    session_id = _session(client, headers)
    message_ids = _messages(workspace, session_id)
    url = f"/api/v1/sessions/{session_id}/messages"
    initial = client.get(url, headers=headers)
    assert initial.status_code == 200
    assert initial.json()["total_count"] == 4
    _assert_cache_headers(initial)
    cached = client.get(url, headers={**headers, "If-None-Match": initial.headers["etag"]})
    assert cached.status_code == 304 and cached.content == b""
    _assert_cache_headers(cached)

    # A correction can change a message without touching the session timestamp.
    # Hashing only counts or updated_at would silently reuse the stale body.
    with SessionLocal() as db:
        db.get(Message, message_ids[0]).content = "corrected history"
        db.commit()
    edited = client.get(url, headers={**headers, "If-None-Match": initial.headers["etag"]})
    assert edited.status_code == 200
    assert edited.json()["items"][0]["content"] == "corrected history"
    assert edited.headers["etag"] != initial.headers["etag"]

    with SessionLocal() as db:
        db.delete(db.get(Message, message_ids[-1]))
        db.commit()
    deleted = client.get(url, headers={**headers, "If-None-Match": edited.headers["etag"]})
    assert deleted.status_code == 200
    assert deleted.json()["total_count"] == 3
    assert deleted.json()["newest_id"] == message_ids[-2]
    assert deleted.headers["etag"] != edited.headers["etag"]


def test_message_pages_and_detail_mode_have_separate_validators(
    client, register_user, auth_headers,
):
    token, workspace, _, _ = register_user("etag_pages")
    headers = auth_headers(token, workspace)
    session_id = _session(client, headers)
    message_ids = _messages(workspace, session_id)
    url = f"/api/v1/sessions/{session_id}/messages"
    newest = client.get(url, headers=headers, params={"limit": 2})
    assert newest.status_code == 200
    assert [item["id"] for item in newest.json()["items"]] == message_ids[-2:]
    etag = newest.headers["etag"]
    older = client.get(
        url, headers={**headers, "If-None-Match": etag},
        params={"limit": 2, "before_id": message_ids[-2]},
    )
    assert older.status_code == 200
    assert [item["id"] for item in older.json()["items"]] == message_ids[:2]
    assert older.headers["etag"] != etag
    assert client.get(
        url, headers={**headers, "If-None-Match": older.headers["etag"]},
        params={"limit": 2, "before_id": message_ids[-2]},
    ).status_code == 304
    detailed = client.get(
        url, headers={**headers, "If-None-Match": etag},
        params={"limit": 2, "compact": "false"},
    )
    assert detailed.status_code == 200
    assert detailed.headers["etag"] != etag
    invalid = client.get(
        url, headers={**headers, "If-None-Match": "*"},
        params={"limit": 2, "before_id": "missing"},
    )
    assert invalid.status_code == 404


def test_conditionals_require_authorization_before_returning_not_modified(
    client, register_user, auth_headers,
):
    owner_token, owner_workspace, _, _ = register_user("etag_owner")
    other_token, other_workspace, _, _ = register_user("etag_other")
    owner_headers = auth_headers(owner_token, owner_workspace)
    other_headers = auth_headers(other_token, other_workspace)
    session_id = _session(client, owner_headers)
    for url in ("/api/v1/sessions", f"/api/v1/sessions/{session_id}/messages"):
        original = client.get(url, headers=owner_headers)
        assert original.status_code == 200
        validator = original.headers["etag"]
        assert client.get(url, headers={"If-None-Match": validator}).status_code == 401
        forbidden = client.get(
            url, headers={**auth_headers(other_token, owner_workspace), "If-None-Match": "*"},
        )
        assert forbidden.status_code == 403
    missing = client.get(
        f"/api/v1/sessions/{session_id}/messages",
        headers={**other_headers, "If-None-Match": "*"},
    )
    assert missing.status_code == 404


def test_identical_empty_lists_are_scoped_and_accept_weak_etag_lists(
    client, register_user, auth_headers,
):
    token, workspace, _, _ = register_user("etag_empty_a")
    other_token, other_workspace, _, _ = register_user("etag_empty_b")
    headers = auth_headers(token, workspace)
    first = client.get("/api/v1/sessions", headers=headers)
    assert first.json() == []
    etag = first.headers["etag"]
    other = client.get(
        "/api/v1/sessions",
        headers={**auth_headers(other_token, other_workspace), "If-None-Match": etag},
    )
    assert other.status_code == 200 and other.json() == []
    assert other.headers["etag"] != etag
    weak = client.get(
        "/api/v1/sessions", headers={**headers, "If-None-Match": f'"old", W/{etag}'},
    )
    assert weak.status_code == 304 and weak.content == b""
    assert client.get(
        "/api/v1/sessions", headers={**headers, "If-None-Match": "*"},
    ).status_code == 304
