"""Native controls are exact-target capabilities, not aliases for a latest-chat command."""
from datetime import timedelta
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import WorkspaceContext
from app.api.routers import im as router
from app.core.config import Settings
from app.core.database import Base
from app.core.security import Principal
from app.domain import channel_task_models  # noqa: F401
from app.domain.im_models import IMBinding, IMCardAction, IMChannelConfig, IMInbound, IMOutbound
from app.domain.models import DurableJob, User, Workspace, utc_now
from app.services import im_card_actions as controls, im_channels as im, im_channel_task_adapter as adapter, im_feishu


@pytest.fixture
def channel(monkeypatch):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    settings = Settings(secret_provider="environment", master_key="native-card-test-master-key", durable_queue_enabled=True)
    with Session(engine, expire_on_commit=False) as db:
        db.add(User(id="u", tenant_id="t", username="owner", username_normalized="owner", password_hash="unused"))
        workspace = Workspace(id="ws", tenant_id="t", owner_user_id="u", name="workspace")
        db.add(workspace)
        db.commit()
        ctx = WorkspaceContext(Principal("u", "owner", "t", "test"), workspace, frozenset({"workspace.write"}))
        monkeypatch.setattr(router.feishu_listener_manager, "wake", Mock())
        router.save_config(router.FeishuConfigRequest(app_id="app", app_secret="secret", card_actions_enabled=True), db, ctx, settings)
        binding = IMBinding(id="binding", workspace_id="ws", user_id="u", connection="feishu:app", sender="ou_owner")
        db.add(binding)
        db.commit()
        yield db, binding, settings, ctx
    engine.dispose()


def receive(db, binding, mid, *, room="oc_room", topic="topic"):
    envelope = {"chat_type": "group", "chat_id": room, "message_id": mid, "root_id": topic}
    im.intake(db, binding.connection, binding.sender, mid, "question", context_token=json.dumps(envelope))
    return db.scalar(select(IMInbound).where(IMInbound.message_id == mid))


def card(db, binding, *, mid="source"):
    row = receive(db, binding, mid)
    route = adapter.row_route(db, row, binding)
    conv = adapter.conversation_for_route(db, binding, route)
    value = controls.prepare_stop_action(db, row=row, binding=binding, conversation=conv, app_secret="secret")
    assert value is not None
    db.commit()
    im._store_feishu_placeholder(row.id, f"card-{mid}", db=db, action_token=value["lg_token"])
    action = db.scalar(select(IMCardAction).where(IMCardAction.inbound_id == row.id))
    return row, conv, value, action


def event(value, *, operator="ou_owner", message="card-source", chat="oc_room", app_id="app", event_id="click"):
    return SimpleNamespace(header=SimpleNamespace(app_id=app_id, event_type="card.action.trigger", event_id=event_id),
        event=SimpleNamespace(operator=SimpleNamespace(open_id=operator),
            context=SimpleNamespace(open_message_id=message, open_chat_id=chat),
            action=SimpleNamespace(tag="button", value=value)))


def test_button_stops_only_its_original_reply_and_is_replay_safe(channel):
    db, binding, settings, _ = channel
    source, _, value, action = card(db, binding)
    newer = receive(db, binding, "newer")
    result = controls.handle_card_action(db, settings, binding.connection, event(value))
    db.commit()
    assert result["toast"]["type"] == "success" and source.status == "cancelled"
    assert newer.status == "queued" and action.used_at is not None
    count = db.scalar(select(DurableJob.id).where(DurableJob.kind == "im.stop_card"))
    replay = controls.handle_card_action(db, settings, binding.connection, event(value, event_id="another-click"))
    db.commit()
    assert replay["toast"]["type"] == "info" and newer.status == "queued"
    assert db.scalar(select(DurableJob.id).where(DurableJob.kind == "im.stop_card")) == count


def test_an_old_card_cannot_stop_a_new_question_even_if_clicked_for_the_first_time(channel):
    db, binding, settings, _ = channel
    source, _, value, action = card(db, binding)
    source.status = "processed"
    db.add(IMOutbound(id=source.id, workspace_id="ws", text="", status="sent"))
    newer = receive(db, binding, "newer")
    action.created_at = utc_now() + timedelta(seconds=1)
    db.commit()
    result = controls.handle_card_action(db, settings, binding.connection, event(value))
    db.commit()
    assert result["toast"]["type"] == "info" and "其他回答" in result["toast"]["content"]
    assert newer.status == "queued"


@pytest.mark.parametrize("changes", [
    {"operator": "ou_someone_else"}, {"message": "forwarded-copy"}, {"chat": "another-chat"}, {"app_id": "another-app"},
])
def test_forwarded_cards_and_other_users_or_apps_cannot_consume_the_action(channel, changes):
    db, binding, settings, _ = channel
    source, _, value, action = card(db, binding)
    result = controls.handle_card_action(db, settings, binding.connection, event(value, **changes))
    db.commit()
    assert result["toast"]["type"] == "error"
    assert source.status == "queued" and action.used_at is None


def test_expired_tampered_and_disabled_actions_have_no_effect(channel):
    db, binding, settings, ctx = channel
    source, _, value, action = card(db, binding)
    tampered = {**value, "lg_token": "0" * 64}
    assert controls.handle_card_action(db, settings, binding.connection, event(tampered))["toast"]["type"] != "success"
    action.expires_at = utc_now() - timedelta(seconds=1)
    db.commit()
    assert "过期" in controls.handle_card_action(db, settings, binding.connection, event(value))["toast"]["content"]
    action.expires_at = utc_now() + timedelta(hours=1)
    db.commit()
    router.save_config(router.FeishuConfigRequest(app_id="app", card_actions_enabled=False), db, ctx, settings)
    assert "关闭" in controls.handle_card_action(db, settings, binding.connection, event(value))["toast"]["content"]
    assert source.status == "queued" and action.used_at is None


def test_retrying_card_creation_uses_the_same_opaque_value_without_storing_it(channel):
    db, binding, _, _ = channel
    source, conv, value, action = card(db, binding)
    repeated = controls.prepare_stop_action(db, row=source, binding=binding, conversation=conv, app_secret="secret")
    assert repeated == value
    assert action.token_hash != value["lg_token"]
    assert "inbound_id" not in value and "user_id" not in value


def test_connection_toggle_preserves_secret_and_requires_the_current_app(channel):
    db, binding, settings, ctx = channel
    result = router.save_config(router.FeishuConfigRequest(app_id="app", card_actions_enabled=False), db, ctx, settings)
    cfg = db.scalar(select(IMChannelConfig))
    assert im.decrypt_feishu_credentials(settings, cfg) == ("secret", "feishu")
    assert result["card_actions_enabled"] is False
    from app.core.errors import AppError
    with pytest.raises(AppError):
        router.save_config(router.FeishuConfigRequest(app_id="stale-app", card_actions_enabled=True), db, ctx, settings)
    assert cfg.app_id == "app"


def test_waiting_card_only_shows_a_control_when_a_capability_is_supplied():
    assert [e["tag"] for e in im_feishu.build_waiting_card()["elements"]] == ["markdown"]
    value = {"lg_action": "stop_reply", "lg_token": "0" * 64}
    rendered = im_feishu.build_waiting_card(value)
    button = next(e for e in rendered["elements"] if e["tag"] == "action")["actions"][0]
    assert button["text"]["content"] == "停止回答" and button["value"] == value
    assert "也可发送" in rendered["elements"][-1]["elements"][0]["content"]


def test_real_sdk_dispatcher_routes_the_native_callback_without_model_or_network_calls(channel, monkeypatch):
    lark = pytest.importorskip("lark_oapi")
    from app.core import database

    db, binding, settings, _ = channel
    source, _, value, _ = card(db, binding)
    captured = {}
    class Client:
        def __init__(self, *args, **kwargs): captured["dispatcher"] = kwargs["event_handler"]
        def start(self): pass
    monkeypatch.setattr(lark.ws, "Client", Client)
    monkeypatch.setattr(im_feishu, "get_bot_open_id", lambda **kwargs: "ou_bot")
    monkeypatch.setattr("app.core.config.get_settings", lambda: settings)
    monkeypatch.setattr(database, "SessionLocal", sessionmaker(bind=db.bind, expire_on_commit=False))
    # get_bot_open_id receives app credentials positionally in the real listener.
    monkeypatch.setattr(im_feishu, "get_bot_open_id", lambda *args, **kwargs: "ou_bot")
    im_feishu.run_listener("app", "secret")
    raw = {"schema": "2.0", "header": {"event_type": "card.action.trigger", "app_id": "app", "event_id": "click-sdk"},
        "event": {"operator": {"open_id": "ou_owner"}, "context": {"open_message_id": "card-source", "open_chat_id": "oc_room"},
                  "action": {"tag": "button", "value": value}}}
    response = captured["dispatcher"]._do_without_validation(json.dumps(raw).encode())
    db.expire_all()
    assert response.toast.type == "success" and source.status == "cancelled"
