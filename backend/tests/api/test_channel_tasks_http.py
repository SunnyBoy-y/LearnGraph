from uuid import uuid4

from sqlalchemy import select

from app.core.database import SessionLocal
from app.domain.channel_task_models import ChannelTask
from app.domain.im_models import ChannelConversation, ChannelMessage, ChannelMessagePart, IMBinding, IMInbound
from app.domain.models import ChatSession, FileRecord, Project, Workspace
from app.services.channel_tasks import ChannelTaskScope, create_task


def seed(ws):
    with SessionLocal() as db:
        owner = db.get(Workspace, ws).owner_user_id
        p = Project(workspace_id=ws, title="复习")
        db.add(p)
        db.flush()
        session = ChatSession(workspace_id=ws, project_id=p.id, title="期末")
        db.add(session)
        db.flush()
        connection = "wechat:" + uuid4().hex
        binding = IMBinding(workspace_id=ws, session_id=session.id, user_id=owner, connection=connection, sender="local-test")
        c = ChannelConversation(workspace_id=ws, connection=connection, platform="wechat", user_id=owner,
                                title="微信测试", default_session_id=session.id, external_conversation_id="only-test")
        other = ChannelConversation(workspace_id=ws, connection=connection, platform="wechat", user_id=owner,
                                    title="其他会话", external_conversation_id="not-source")
        f = FileRecord(workspace_id=ws, original_name="复习资料.pdf", object_key=uuid4().hex,
                       size_bytes=1, sha256="0"*64, created_by=owner)
        db.add_all([binding, c, other, f])
        db.flush()
        external = uuid4().hex
        inbound = IMInbound(workspace_id=ws, binding_id=binding.id, text="模拟资料",
                            connection=connection, message_id=external)
        message = ChannelMessage(workspace_id=ws, conversation_id=c.id, source_session_id=session.id,
                                 direction="inbound", external_message_id=external)
        db.add_all([message, inbound])
        db.flush()
        db.add(ChannelMessagePart(workspace_id=ws, channel_message_id=message.id, file_id=f.id))
        db.commit()
        task, _ = create_task(db, ChannelTaskScope(ws, owner, "wechat", binding.id, c.id, session.id, p.id,
                              {"receive_id": "not-for-client", "connection": connection}), event_id="test-create", goal="整理资料", resources=[f.id])
        return c.id, task.id, f.id, other.id, session.id


def test_hub_task_origin_revision_and_cancel(client, register_user, auth_headers):
    token, ws, *_ = register_user("webtask")
    h = auth_headers(token, ws)
    conv, task, resource, other, _ = seed(ws)
    prefix = f"/api/v1/im/hub/conversations/{conv}/tasks"
    assert [r["id"] for r in client.get(prefix, headers=h).json()["tasks"]] == [task]
    detail = client.get(f"{prefix}/{task}", headers=h)
    assert detail.status_code == 200, detail.text
    assert detail.json()["resources"] == [{"id": resource, "name": "复习资料.pdf"}]
    assert detail.json()["can_change"] and "not-for-client" not in detail.text
    assert client.get(f"/api/v1/im/hub/conversations/{other}/tasks/{task}", headers=h).status_code == 404
    change = {"goal":"仅看第一章","request_id":str(uuid4()),"expected_version":1}
    assert client.patch(f"{prefix}/{task}", headers=h, json={**change, "resources":["outside"]}).status_code == 422
    changed = client.patch(f"{prefix}/{task}", headers=h, json=change)
    assert changed.status_code == 200, changed.text
    assert changed.json()["version"] == 2 and changed.json()["goal"] == change["goal"]
    assert client.patch(f"{prefix}/{task}", headers=h, json=change).json()["version"] == 2
    assert client.post(f"{prefix}/{task}/cancel", headers=h, json={"expected_version":1,"request_id":str(uuid4())}).status_code == 409
    cancel = client.post(f"{prefix}/{task}/cancel", headers=h, json={"expected_version":2,"request_id":str(uuid4())})
    assert cancel.json()["status"] == "cancelled" and not cancel.json()["can_change"]


def test_foreign_scope_and_moved_session_fail_closed(client, register_user, auth_headers):
    token, ws, *_ = register_user("webowner")
    other, other_ws, *_ = register_user("webpeer")
    conv, task, resource, _, session = seed(ws)
    prefix = f"/api/v1/im/hub/conversations/{conv}/tasks"
    assert client.get(prefix, headers=auth_headers(other,other_ws)).status_code == 404
    assert client.get(prefix).status_code in (401,422)
    assert client.get(f"{prefix}/{task}", headers=auth_headers(other,ws)).status_code in (403,404)
    with SessionLocal() as db:
        db.get(ChannelTask,task).result = "仅授权资料中的旧结论"
        db.get(FileRecord,resource).lifecycle_status = "deleted"
        db.commit()
    restricted = client.get(f"{prefix}/{task}",headers=auth_headers(token,ws)).json()
    assert restricted["source_restricted"] and not restricted["result"] and not restricted["resources"]
    assert "整理资料" not in client.get(prefix,headers=auth_headers(token,ws)).text
    with SessionLocal() as db:
        db.get(ChatSession,session).project_id = None
        db.commit()
    assert client.get(prefix, headers=auth_headers(token,ws)).json()["tasks"] == []
    assert client.get(f"{prefix}/{task}",headers=auth_headers(token,ws)).status_code == 404


def test_watched_result_loses_access_when_inbound_attachment_is_removed(client, register_user, auth_headers):
    token, ws, *_ = register_user("watchweb")
    conv, task, resource, _, _ = seed(ws)
    headers = auth_headers(token, ws)
    url = f"/api/v1/im/hub/conversations/{conv}/tasks/{task}"
    with SessionLocal() as db:
        row = db.get(ChannelTask, task)
        row.resources = []
        row.artifacts = [{"file_id": resource, "sample": "不对 Web 展示的摘录"}]
        row.result = "受原会话附件约束的结果"
        db.commit()
    before = client.get(url, headers=headers)
    assert before.json()["result"] == "受原会话附件约束的结果"
    assert "不对 Web 展示的摘录" not in before.text
    with SessionLocal() as db:
        part = db.scalar(select(ChannelMessagePart).where(ChannelMessagePart.file_id == resource))
        db.delete(part)  # file still exists and belongs to this workspace, but its inbound grant is gone
        db.commit()
    after = client.get(url, headers=headers)
    assert after.status_code == 200 and after.json()["source_restricted"]
    assert not after.json()["result"] and "受原会话附件约束的结果" not in after.text
