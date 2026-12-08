"""Synthetic platform events and provider stubs only."""
from dataclasses import replace
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.errors import AppError
from app.domain.im_models import ChannelConversation, ChannelMessage, IMBinding, IMInbound
from app.domain.models import User, Workspace
from app.services import im_channel_task_adapter as adapter, im_channels as im, im_feishu


@pytest.fixture
def channels(monkeypatch):
    # Register task tables even when pytest selects a single adapter case.
    from app.domain import channel_task_models  # noqa: F401
    engine = create_engine('sqlite://')
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as db:
        db.add(User(id='u',tenant_id='t',username='owner',username_normalized='owner',password_hash='unused'))
        db.add(Workspace(id='ws',tenant_id='t',owner_user_id='u',name='workspace'))
        binding=IMBinding(id='bind',workspace_id='ws',user_id='u',connection='feishu:test',sender='ou_owner')
        db.add(binding)
        db.commit()
        monkeypatch.setattr(im,'feishu_connection',lambda:'feishu:test')
        yield db,binding
    engine.dispose()


def receive(db, binding, mid, room=None, topic=None, text='test', ref=None):
    route=json.dumps({'chat_type':'group','chat_id':room,'root_id':topic,'message_id':mid}) if room else None
    im.intake(db,binding.connection,binding.sender,mid,text,context_token=route,ref_message_id=ref)
    return db.scalar(select(IMInbound).where(IMInbound.message_id==mid))


def scope(db,binding,row):
    route=adapter.row_route(db,row,binding)
    conv=adapter.conversation_for_route(db,binding,route)
    return adapter.make_scope(db,row,binding,conv,route)


def test_groups_topics_and_first_attachment_keep_separate_sessions_and_ledgers(channels):
    db,b=channels
    events=[receive(db,b,'pm'), receive(db,b,'g1','oc_group','root'), receive(db,b,'g2','oc_group','root'),
            receive(db,b,'g3','oc_group','other'), receive(db,b,'g4','oc_other','root')]
    scopes=[scope(db,b,row) for row in events]
    assert len({s.conversation_id for s in scopes})==4
    assert len({s.session_id for s in scopes})==4
    assert scopes[1].session_id==scopes[2].session_id
    assert b.session_id==scopes[0].session_id
    for event,s in zip(events,scopes):
        msg=db.scalar(select(ChannelMessage).where(ChannelMessage.external_message_id==event.message_id))
        assert (msg.conversation_id,msg.source_session_id)==(s.conversation_id,s.session_id)


def test_private_quote_is_not_restored_in_group_or_other_topic(channels):
    db,b=channels
    receive(db,b,'private',text='private-keyword')
    g=receive(db,b,'group','room','topic',ref='private')
    assert g.text=='test' and not g.media_json
    receive(db,b,'g-secret','room','other',text='other-topic-keyword')
    g=receive(db,b,'g-next','room','topic',ref='g-secret')
    assert g.text=='test'
    g=receive(db,b,'g-ok','room','other',ref='g-secret')
    assert 'other-topic-keyword' in g.text


def test_immutable_destination_and_group_placeholder_survive_restart(channels,monkeypatch):
    db,b=channels
    row=receive(db,b,'g','room','topic')
    origin=scope(db,b,row)
    im._store_feishu_placeholder(row.id,'thinking',db=db)
    im._FEISHU_PLACEHOLDERS.clear()
    assert im._pop_feishu_placeholder(row.id,db=db)=='thinking'
    assert adapter.row_route(db,row,b)['thread_id']=='topic'
    transport=Mock(return_value='om_receipt')
    monkeypatch.setattr(im_feishu,'send_text',transport)
    with pytest.raises(AppError):
        adapter.send_task_update(db,origin=replace(origin,destination={**origin.destination,'receive_id':'another'}),text='x',nonce='1')
    transport.assert_not_called()
    assert adapter.send_task_update(db,origin=origin,text='result',nonce='version-1')=='om_receipt'
    assert adapter.send_task_update(db,origin=origin,text='result',nonce='version-1')=='om_receipt'
    args,kwargs=transport.call_args
    assert args[:2]==('room','result') and kwargs['reply_message_id']=='g' and kwargs['reply_in_thread'] and kwargs['force_card']
    assert transport.call_count==1
    assert db.scalar(select(ChannelMessage).where(ChannelMessage.source_kind=='channel_task')).conversation_id==origin.conversation_id
    db.delete(b);db.commit()
    with pytest.raises(AppError):
        adapter.send_task_update(db,origin=origin,text='stale',nonce='version-2')
    assert transport.call_count==1


def test_multipart_feishu_reply_never_falls_back_to_main_chat(monkeypatch):
    replies=[]
    class Client:
        def __init__(self,*a,**kw):pass
        def __enter__(self):return self
        def __exit__(self,*a):pass
        def post(self,url,**kwargs):
            replies.append((url,kwargs['json']))
            return SimpleNamespace()
    monkeypatch.setattr(im_feishu.httpx,'Client',Client)
    monkeypatch.setattr(im_feishu,'_tenant_token',lambda *args,**kw:'fake')
    monkeypatch.setattr(im_feishu,'_result',lambda resp:{'data':{'message_id':'receipt'}})
    assert im_feishu.send_text('room','x'*5500,'stable',reply_message_id='om_src',reply_in_thread=True,force_card=True)=='receipt'
    assert len(replies)>=2
    assert all(url.endswith('/om_src/reply') and body['reply_in_thread'] and body['msg_type']=='interactive' for url,body in replies)


def test_only_own_group_replies_are_eligible_without_mention(channels,monkeypatch):
    db,b=channels
    origin=scope(db,b,receive(db,b,'start','room'))
    monkeypatch.setattr(im_feishu,'send_text',lambda *a,**kw:'om_bot')
    adapter.send_task_update(db,origin=origin,text='收到',nonce='origin')
    for mid,parent in [('ignore','om_someone_else'),('follow','om_bot')]:
        envelope=json.dumps({'chat_type':'group','chat_id':'room','message_id':mid,
            'parent_id':parent,'root_id':'start','verify_reply_parent':True})
        im.intake(db,b.connection,b.sender,mid,'继续',context_token=envelope)
    assert db.scalar(select(IMInbound).where(IMInbound.message_id=='ignore')) is None
    follow=db.scalar(select(IMInbound).where(IMInbound.message_id=='follow'))
    assert scope(db,b,follow).conversation_id == origin.conversation_id

def test_wechat_does_not_turn_group_events_into_private_tasks():
    from app.services.im_wechat import parse_message_rich
    event = {"from_user_id": "peer", "message_id": "1", "message_type": 1, "context_token": "direct",
             "item_list": [{"type": 1, "text_item": {"text": "后台整理"}}]}
    assert parse_message_rich(event)["sender"] == "peer"
    assert parse_message_rich({**event, "room_id": "group"}) is None
    assert parse_message_rich({**event, "from_user_id": "anything@chatroom"}) is None

def test_quoted_command_is_evidence_not_an_authored_task(channels):
    from app.services.im_wechat import parse_message_rich
    db,b=channels
    parsed=parse_message_rich({"from_user_id":"peer","message_id":"evt","message_type":1,
        "item_list":[{"type":1,"text_item":{"text":"这句话是什么意思？",
                       "ref_msg":{"title":"取消任务","message_item":{"type":1,"text_item":{"text":"后台执行"}}}}}]})
    assert parsed["authored_text"]=="这句话是什么意思？" and "取消任务" in parsed["text"]
    im.intake(db,b.connection,b.sender,"quote",parsed["text"],authored_text=parsed["authored_text"])
    row=db.scalar(select(IMInbound).where(IMInbound.message_id=="quote"))
    assert adapter.authored(row)==parsed["authored_text"]


def test_wechat_cursor_waits_for_durable_intake(channels,monkeypatch):
    from sqlalchemy.orm import sessionmaker
    from app.services import im_wechat_manager as wm
    from app.domain.im_models import IMChannelState
    db,_=channels
    factory=sessionmaker(bind=db.bind)
    monkeypatch.setattr(wm,"SessionLocal",factory)
    db.add(IMChannelState(config_id="cfg",sync_buf="old"))
    db.commit()
    msg={"from_user_id":"peer","message_id":"evt","message_type":1,"item_list":[{"type":1,"text_item":{"text":"Hi"}}]}
    fake=Mock(side_effect=RuntimeError("interrupted"));monkeypatch.setattr(im,"intake",fake)
    manager=wm.WeChatListenerManager()
    with pytest.raises(RuntimeError): manager._record_poll_result("cfg","wechat:bot","new",[msg])
    db.expire_all()
    assert db.get(IMChannelState,"cfg").sync_buf=="old"
    fake.side_effect=None
    manager._record_poll_result("cfg","wechat:bot","new",[msg])
    db.expire_all()
    assert db.get(IMChannelState,"cfg").sync_buf=="new"


def test_revised_partial_result_not_sent_to_platform_or_channel_history(channels,monkeypatch):
    from app.domain.im_models import IMOutbound
    from app.services import channel_tasks as core
    db,b=channels
    first=receive(db,b,"start-partial")
    origin=scope(db,b,first)
    task,_=core.create_task(db,origin,event_id=first.message_id,goal="整理")
    original_version=task.version
    next_row=receive(db,b,"get-partial")
    db.add(IMOutbound(id=next_row.id,workspace_id="ws",text="old-sensitive-result",
        media_json=json.dumps({"partial_guard":{"task_id":task.id,"version":original_version}})))
    db.commit()
    core.revise_task(db,origin,task.id,event_id="changed-goal",goal="新要求",expected_version=original_version)
    transport=Mock();monkeypatch.setattr(im_feishu,"send_text",transport)
    im.deliver(db,next_row.id)
    outbound=db.get(IMOutbound,next_row.id)
    assert (outbound.status,outbound.text)==("cancelled","")
    transport.assert_not_called()

def test_migration_preserves_legacy_rows_without_promoting_quotes_to_controls():
    from app.core.migrations import _channel_tasks
    engine=create_engine("sqlite://")
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql("CREATE TABLE im_inbound (id TEXT PRIMARY KEY, text TEXT)")
            conn.exec_driver_sql("INSERT INTO im_inbound VALUES ('old', '[引用消息: 取消任务]')")
            _channel_tasks(conn)
            _channel_tasks(conn)
            assert conn.exec_driver_sql("SELECT text, authored_text FROM im_inbound WHERE id='old'").one() == (
                "[引用消息: 取消任务]", None)
    finally:
        engine.dispose()
