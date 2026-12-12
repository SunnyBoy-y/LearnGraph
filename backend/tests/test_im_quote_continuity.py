"""Accepted fragments and waiting cards remain usable, scoped reply anchors."""
from datetime import timedelta
import json
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.database import Base
from app.core.errors import AppError
from app.domain import channel_task_models  # noqa: F401
from app.domain.im_models import IMBinding, IMInbound, IMOutbound, IMQuoteCache
from app.domain.models import User, Workspace, utc_now
from app.services import im_channels as im, im_channel_task_adapter as adapter, im_feishu, im_wechat


@pytest.fixture
def channel(monkeypatch):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as db:
        db.add(User(id="u", tenant_id="t", username="owner", username_normalized="owner", password_hash="unused"))
        db.add(Workspace(id="ws", tenant_id="t", owner_user_id="u", name="workspace"))
        binding = IMBinding(id="binding", workspace_id="ws", user_id="u", connection="feishu:test", sender="ou_owner")
        db.add(binding)
        db.commit()
        monkeypatch.setattr(im, "feishu_connection", lambda: "feishu:test")
        yield db, binding
    engine.dispose()


def receive(db, binding, mid, text="question", *, room="room", topic="topic", parent=None, verify=False):
    envelope = json.dumps({"chat_type": "group", "chat_id": room, "root_id": topic,
        "message_id": mid, "parent_id": parent, "verify_reply_parent": verify}) if room else None
    im.intake(db, binding.connection, binding.sender, mid, text, context_token=envelope, ref_message_id=parent)
    return db.scalar(select(IMInbound).where(IMInbound.message_id == mid))


def queue_answer(db, binding, row, text):
    route = adapter.row_route(db, row, binding)
    conv = adapter.conversation_for_route(db, binding, route)
    assert im._queue_reply(db, row, binding, conv, text, [])
    return conv


def fake_feishu(monkeypatch, *, fail_at=None):
    accepted = []
    class Client:
        def __init__(self, *args, **kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def post(self, url, **kwargs):
            if fail_at is not None and len(accepted) == fail_at:
                raise httpx.ConnectError("synthetic interruption")
            payload = kwargs["json"]
            content = json.loads(payload["content"])
            text = content["text"] if "text" in content else content["elements"][0]["content"]
            receipt = f"om_fragment_{len(accepted)}"
            accepted.append((receipt, text, payload))
            return SimpleNamespace(receipt=receipt)
    monkeypatch.setattr(im_feishu.httpx, "Client", Client)
    monkeypatch.setattr(im_feishu, "_tenant_token", lambda *args, **kwargs: "token")
    monkeypatch.setattr(im_feishu, "_result", lambda response: {"data": {"message_id": response.receipt}})
    return accepted


def test_waiting_card_is_a_verified_anchor_before_the_answer_exists(channel):
    db, binding = channel
    row = receive(db, binding, "source", topic=None)
    im._store_feishu_placeholder(row.id, "om_waiting", db=db)
    im._FEISHU_PLACEHOLDERS.clear()
    follow = receive(db, binding, "follow", text="继续说", topic="source", parent="om_waiting", verify=True)
    assert follow is not None
    original = adapter.conversation_for_route(db, binding, adapter.row_route(db, row, binding))
    continued = adapter.conversation_for_route(db, binding, adapter.row_route(db, follow, binding))
    assert original.id == continued.id
    assert "已收到" in follow.text and "继续说" in follow.text


@pytest.mark.parametrize(("room", "topic"), [("elsewhere", "topic"), ("room", "other-topic")])
def test_waiting_card_never_authorizes_a_different_group_or_topic(channel, room, topic):
    db, binding = channel
    row = receive(db, binding, "source")
    im._store_feishu_placeholder(row.id, "om_waiting", db=db)
    assert receive(db, binding, "cross-scope", room=room, topic=topic, parent="om_waiting", verify=True) is None


def test_each_feishu_fragment_is_restored_as_its_actual_visible_text(channel, monkeypatch):
    db, binding = channel
    row = receive(db, binding, "source")
    body = "FIRST-MARKER " + "x" * 4500 + " MIDDLE-MARKER " + "y" * 4500 + " LAST-MARKER"
    queue_answer(db, binding, row, body)
    accepted = fake_feishu(monkeypatch)
    im.deliver(db, row.id, Settings())
    assert len(accepted) >= 3
    for index, (receipt, visible, _) in enumerate(accepted):
        cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == receipt))
        assert cached is not None and cached.text == visible
        follow = receive(db, binding, f"follow-{index}", text="解释这一段", parent=receipt, verify=True)
        assert follow is not None and visible[:100] in follow.text
    first = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == accepted[0][0]))
    assert "LAST-MARKER" not in first.text


def test_an_accepted_first_fragment_survives_failure_of_a_later_send(channel, monkeypatch):
    db, binding = channel
    row = receive(db, binding, "source")
    queue_answer(db, binding, row, "VISIBLE-FIRST " + "a" * 7000 + " UNSENT-TAIL")
    accepted = fake_feishu(monkeypatch, fail_at=1)
    with pytest.raises(AppError):
        im.deliver(db, row.id, Settings())
    db.rollback()
    db.expire_all()
    receipt, visible, _ = accepted[0]
    cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == receipt))
    assert cached is not None and cached.text == visible and "UNSENT-TAIL" not in cached.text
    assert receive(db, binding, "follow", parent=receipt, verify=True) is not None
    assert receive(db, binding, "not-accepted", parent="om_fragment_1", verify=True) is None


def test_a_human_message_cache_is_not_proof_of_a_bot_reply(channel):
    db, binding = channel
    receive(db, binding, "human")
    assert receive(db, binding, "follow", parent="human", verify=True) is None


def test_expired_assistant_receipts_do_not_authorize_unmentioned_group_replies(channel):
    db, binding = channel
    row = receive(db, binding, "source")
    route = adapter.row_route(db, row, binding)
    conv = adapter.conversation_for_route(db, binding, route)
    im.cache_quote_message(db, connection=binding.connection, message_id="old", sender="assistant", text="old text", chat_id=conv.id)
    cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == "old"))
    cached.text_expires_at = utc_now() - timedelta(seconds=1)
    db.commit()
    assert receive(db, binding, "follow", parent="old", verify=True) is None


def test_waiting_card_quote_can_stop_a_group_reply_without_an_extra_mention(channel):
    db, binding = channel
    row = receive(db, binding, "source", topic=None)
    im._store_feishu_placeholder(row.id, "om_waiting", db=db)
    stop = receive(db, binding, "stop", text="停止回答", topic="source", parent="om_waiting", verify=True)
    assert stop is not None and stop.status == "processed"
    assert db.get(IMInbound, row.id).status == "cancelled"
    assert "停止" in db.get(IMOutbound, stop.id).text


def test_waiting_card_updates_its_quote_to_the_first_visible_answer_fragment(channel, monkeypatch):
    db, binding = channel
    row = receive(db, binding, "source")
    im._store_feishu_placeholder(row.id, "om_waiting", db=db)
    body = "FIRST-ANSWER " + "a" * 6000 + " NOT-IN-FIRST-PART"
    queue_answer(db, binding, row, body)
    patched = Mock(return_value=True)
    monkeypatch.setattr(im_feishu, "update_card_message", patched)
    fake_feishu(monkeypatch)
    im.deliver(db, row.id, Settings())
    cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == "om_waiting"))
    assert cached.text == patched.call_args.args[1]
    assert cached.text.startswith("[1/") and "NOT-IN-FIRST-PART" not in cached.text
    assert "正在处理" not in cached.text
    assert receive(db, binding, "follow", parent="om_waiting", verify=True) is not None


def test_long_background_task_results_keep_all_reply_anchors(channel, monkeypatch):
    db, binding = channel
    row = receive(db, binding, "source")
    route = adapter.row_route(db, row, binding)
    conv = adapter.conversation_for_route(db, binding, route)
    origin = adapter.make_scope(db, row, binding, conv, route)
    accepted = fake_feishu(monkeypatch)
    adapter.send_task_update(db, origin=origin, text="task result " + "x" * 9000, nonce="task-v1")
    for receipt, visible, _ in accepted:
        cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == receipt))
        assert cached is not None and cached.text == visible


def test_proactive_long_text_can_be_quoted_by_fragment_in_the_private_chat(channel, monkeypatch):
    db, binding = channel
    accepted = fake_feishu(monkeypatch)
    result = im.proactive_send_im(db, Settings(), im.actor(db, "ws", "u"), channel="feishu",
        text="proactive first " + "p" * 9000 + " proactive tail", idempotency_key="push-once")
    assert result["ok"]
    for index, (receipt, visible, _) in enumerate(accepted):
        cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == receipt))
        assert cached is not None and cached.text == visible
        follow = receive(db, binding, f"follow-{index}", room=None, parent=receipt)
        assert visible[:100] in follow.text


def test_wechat_accepted_client_ids_restore_each_visible_fragment(channel, monkeypatch):
    db, binding = channel
    binding.connection, binding.sender = "wechat:test", "wx_owner"
    db.commit()
    monkeypatch.setattr(im, "wechat_config_for_user", lambda *args, **kwargs: SimpleNamespace(app_id="test", id="cfg"))
    monkeypatch.setattr(im, "decrypt_wechat_credentials", lambda *args: ("token", im_wechat.DEFAULT_BASE_URL, "uid"))
    accepted = []
    class Client:
        def __init__(self, *args, **kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def post(self, url, **kwargs):
            message = kwargs["json"]["msg"]
            accepted.append((message["client_id"], message["item_list"][0]["text_item"]["text"]))
            return SimpleNamespace(status_code=200, is_success=True, content=b"ok", json=lambda: {"ret": 0})
    monkeypatch.setattr(im_wechat.httpx, "Client", Client)
    monkeypatch.setattr(im_wechat.time, "sleep", lambda *args: None)
    row = receive(db, binding, "source", room=None)
    from app.domain.im_models import IMMessageContext
    db.add(IMMessageContext(inbound_id=row.id, context_token="source-context"))
    db.commit()
    queue_answer(db, binding, row, "FIRST " + "x" * 5000 + " LAST")
    im.deliver(db, row.id, Settings())
    assert len(accepted) > 1
    for index, (client_id, visible) in enumerate(accepted):
        cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == client_id))
        assert cached is not None and cached.text == visible
        parsed = im_wechat.parse_message_rich({"message_type": 1, "from_user_id": binding.sender,
            "message_id": f"follow-{index}", "context_token": "next-context", "ref_msg": {"client_id": client_id},
            "item_list": [{"type": 1, "text_item": {"text": "解释这段"}}]})
        im.intake(db, binding.connection, parsed["sender"], parsed["message_id"], parsed["text"],
            authored_text=parsed["authored_text"], context_token=parsed["context_token"], ref_message_id=parsed["ref_message_id"])
        follow = db.scalar(select(IMInbound).where(IMInbound.message_id == f"follow-{index}"))
        assert visible[:100] in follow.text


def test_native_noop_send_does_not_create_an_accepted_quote_anchor(channel, monkeypatch):
    from app.services.im_receipts import send_text_with_quote_cache

    db, binding = channel
    row = receive(db, binding, "source")
    route = adapter.row_route(db, row, binding)
    conv = adapter.conversation_for_route(db, binding, route)
    client = Mock(side_effect=AssertionError("No network call is needed for empty text"))
    monkeypatch.setattr(im_feishu.httpx, "Client", client)
    assert send_text_with_quote_cache(db, binding=binding, conversation=conv, route=route,
        text="  ", nonce="not-sent", transport=im_feishu.send_text,
        transport_kwargs={"receive_id_type": "chat_id"}) == "not-sent"
    client.assert_not_called()
    assert not db.scalar(select(IMQuoteCache.id).where(IMQuoteCache.message_id == "not-sent"))


def test_receipt_capture_is_nested_and_does_not_leak_between_threads():
    from concurrent.futures import ThreadPoolExecutor
    from app.services.im_receipts import capture_text_receipts, record_text_receipt, start_text_delivery

    with capture_text_receipts("feishu", "outer", "nonce") as outer:
        start_text_delivery("feishu", "outer", "nonce")
        with capture_text_receipts("feishu", "inner", "nonce") as inner:
            record_text_receipt("feishu", "inner", "nonce", "inner-receipt", "inner text")
            record_text_receipt("feishu", "outer", "nonce", "wrong-context", "must be ignored")
        with ThreadPoolExecutor(max_workers=1) as pool:
            pool.submit(record_text_receipt, "feishu", "outer", "nonce", "other-thread", "must be ignored").result()
        record_text_receipt("feishu", "outer", "nonce", "outer-receipt", "outer text")
    assert [r.message_id for r in outer.receipts] == ["outer-receipt"] and outer.native_used
    assert [r.message_id for r in inner.receipts] == ["inner-receipt"]
    record_text_receipt("feishu", "outer", "nonce", "after-context", "must be ignored")
    assert len(outer.receipts) == 1


def test_receipt_cache_identity_cannot_be_moved_to_another_conversation(channel):
    db, binding = channel
    first = receive(db, binding, "first")
    second = receive(db, binding, "second", room="elsewhere")
    first_conv = adapter.conversation_for_route(db, binding, adapter.row_route(db, first, binding))
    second_conv = adapter.conversation_for_route(db, binding, adapter.row_route(db, second, binding))
    im.cache_quote_message(db, connection=binding.connection, message_id="accepted", sender="assistant",
        text="original content", chat_id=first_conv.id)
    im.cache_quote_message(db, connection=binding.connection, message_id="accepted", sender="assistant",
        text="replacement", chat_id=second_conv.id)
    db.commit()
    cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == "accepted"))
    assert cached.chat_id == first_conv.id and cached.text == "original content"
    assert receive(db, binding, "cross", room="elsewhere", parent="accepted", verify=True) is None


def test_unscoped_legacy_cache_does_not_donate_private_content_to_a_new_scope(channel):
    db, binding = channel
    source = receive(db, binding, "source")
    conv = adapter.conversation_for_route(db, binding, adapter.row_route(db, source, binding))
    im.cache_quote_message(db, connection=binding.connection, message_id="legacy", sender="assistant", text="unscoped private text")
    im.cache_quote_message(db, connection=binding.connection, message_id="legacy", sender="assistant", text="", chat_id=conv.id)
    db.commit()
    text, media = im.restore_quote_from_cache(db, connection=binding.connection, ref_message_id="legacy", scope_id=conv.id)
    assert text == "" and media == []


def test_replayed_create_receipt_does_not_replace_the_original_visible_text(channel):
    from app.services.im_receipts import send_text_with_quote_cache, record_text_receipt, start_text_delivery

    db, binding = channel
    row = receive(db, binding, "source")
    route = adapter.row_route(db, row, binding)
    conv = adapter.conversation_for_route(db, binding, route)
    def replayed_create(sender, text, nonce, **kwargs):
        start_text_delivery("feishu", sender, nonce)
        record_text_receipt("feishu", sender, nonce, "stable-receipt", text)
        return "stable-receipt"
    for body in ("originally displayed", "not a confirmed edit"):
        send_text_with_quote_cache(db, binding=binding, conversation=conv, route=route,
            text=body, nonce="same-create-uuid", transport=replayed_create,
            transport_kwargs={"receive_id_type": "chat_id"})
    cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == "stable-receipt"))
    assert cached.text == "originally displayed"


def test_sender_identity_cannot_turn_a_human_cache_into_a_bot_anchor(channel):
    db, binding = channel
    source = receive(db, binding, "human")
    conv = adapter.conversation_for_route(db, binding, adapter.row_route(db, source, binding))
    im.cache_quote_message(db, connection=binding.connection, message_id="human", sender="assistant",
        text="forged bot text", chat_id=conv.id)
    db.commit()
    assert receive(db, binding, "follow", parent="human", verify=True) is None


def test_stopped_waiting_card_quote_matches_the_updated_card(channel, monkeypatch):
    from app.services.im_reply_control import finish_stopped_card, STOPPED_CARD_TEXT

    db, binding = channel
    source = receive(db, binding, "source")
    im._store_feishu_placeholder(source.id, "waiting", db=db)
    receive(db, binding, "stop", text="停止回答")
    monkeypatch.setattr(im, "feishu_config_for_user", lambda *args, **kwargs: SimpleNamespace(app_id="test"))
    monkeypatch.setattr(im, "decrypt_feishu_credentials", lambda *args: ("secret", "feishu"))
    monkeypatch.setattr(im_feishu, "update_card_message", Mock(return_value=True))
    finish_stopped_card(db, source.id, Settings())
    db.commit()
    cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == "waiting"))
    assert cached.text == STOPPED_CARD_TEXT


def test_quote_delivery_rejects_an_unrelated_conversation_before_network_io(channel):
    from app.services.im_receipts import send_text_with_quote_cache

    db, binding = channel
    first = receive(db, binding, "first")
    second = receive(db, binding, "second", room="elsewhere")
    first_route = adapter.row_route(db, first, binding)
    other_conv = adapter.conversation_for_route(db, binding, adapter.row_route(db, second, binding))
    transport = Mock()
    with pytest.raises(AppError):
        send_text_with_quote_cache(db, binding=binding, conversation=other_conv, route=first_route,
            text="must not cross chats", nonce="nonce", transport=transport,
            transport_kwargs={"receive_id_type": "chat_id"})
    transport.assert_not_called()


def test_native_feishu_reply_to_waiting_card_reaches_the_stop_control(channel):
    db, binding = channel
    source = receive(db, binding, "source", topic=None)
    im._store_feishu_placeholder(source.id, "om_waiting", db=db)
    event = SimpleNamespace(message=SimpleNamespace(
        chat_type="group", chat_id="room", message_id="native-stop", parent_id="om_waiting",
        root_id="source", thread_id="", message_type="text", content=json.dumps({"text": "停止回答"}), mentions=[],
    ), sender=SimpleNamespace(sender_type="user", sender_id=SimpleNamespace(open_id=binding.sender)))
    parsed = im_feishu.parse_event_rich(SimpleNamespace(event=event), bot_open_id="ou_bot")
    assert parsed is not None and not parsed["bot_mentioned"]
    context = json.dumps({"chat_type": parsed["chat_type"], "chat_id": parsed["chat_id"],
        "message_id": parsed["message_id"], "parent_id": parsed["parent_id"], "root_id": parsed["root_id"],
        "thread_id": parsed.get("thread_id") or "", "verify_reply_parent": True})
    im.intake(db, binding.connection, parsed["sender"], parsed["message_id"], parsed["text"],
        authored_text=parsed["authored_text"], context_token=context, ref_message_id=parsed["parent_id"])
    stop = db.scalar(select(IMInbound).where(IMInbound.message_id == "native-stop"))
    assert stop is not None and stop.status == "processed" and source.status == "cancelled"


def test_a_different_account_cannot_use_a_waiting_card_as_its_reply_anchor(channel):
    db, binding = channel
    row = receive(db, binding, "source")
    im._store_feishu_placeholder(row.id, "om_waiting", db=db)
    db.add(User(id="other", tenant_id="t", username="other", username_normalized="other", password_hash="unused"))
    db.add(Workspace(id="other-ws", tenant_id="t", owner_user_id="other", name="other workspace"))
    other = IMBinding(id="other-binding", workspace_id="other-ws", user_id="other", connection=binding.connection, sender="ou_other")
    db.add(other)
    db.commit()
    assert receive(db, other, "other-follow", parent="om_waiting", verify=True) is None


@pytest.mark.parametrize("receipt", [None, "", 7, {"unexpected": "value"}])
def test_invalid_platform_receipts_never_become_quote_anchors(channel, monkeypatch, receipt):
    db, binding = channel
    row = receive(db, binding, "source")
    queue_answer(db, binding, row, "answer")
    fake_feishu(monkeypatch)
    monkeypatch.setattr(im_feishu, "_result", lambda response: {"data": {"message_id": receipt}})
    with pytest.raises(AppError):
        im.deliver(db, row.id, Settings())
    assert not db.scalar(select(IMQuoteCache.id).where(IMQuoteCache.sender == "assistant"))


def test_optional_quote_cache_failure_does_not_lose_the_waiting_card_identity(channel, monkeypatch):
    db, binding = channel
    source = receive(db, binding, "source")
    monkeypatch.setattr(adapter, "conversation_for_route", Mock(side_effect=RuntimeError("optional cache unavailable")))
    im._store_feishu_placeholder(source.id, "om_waiting", db=db)
    im._FEISHU_PLACEHOLDERS.clear()
    assert im._get_feishu_placeholder(source.id, db=db) == "om_waiting"
