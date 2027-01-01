from uuid import uuid4

import pytest

from app.domain.schemas.teach_back import Evaluation
from app.services.teach_back import grade
from app.services.teach_back_context import page_range


def test_slide_order():
    from io import BytesIO
    from zipfile import ZipFile
    from app.services.document_parsers import parse_document
    deck = BytesIO()
    with ZipFile(deck, "w") as z:
        z.writestr("ppt/presentation.xml", '<deck xmlns:r="r"><sldIdLst><sldId r:id="b"/><sldId r:id="a"/></sldIdLst></deck>')
        z.writestr("ppt/_rels/presentation.xml.rels", '<rels><rel Id="a" Target="slides/slide1.xml"/><rel Id="b" Target="slides/slide2.xml"/></rels>')
        for i in (1, 2):
            z.writestr(f"ppt/slides/slide{i}.xml", f'<p xmlns:a="a"><a:t>Text{i}</a:t></p>')
    doc = parse_document("lesson.pptx", deck.getvalue())
    assert [(x.locator, x.content) for x in doc.chunks] == [("slide:1", "Text2"), ("slide:2", "Text1")]


def test_live_teach_back(client, register_user, auth_headers, stub_chat_service, monkeypatch):
    import json
    from app.providers.ports.model import ProviderStreamEvent
    from model_stub import StubModelProvider

    token, ws, *_ = register_user()
    headers = auth_headers(token, ws)
    root = "/api/v1/sessions"
    sid = client.post(root, headers=headers, json={"teach_back": True}).json()["id"]
    url = f"{root}/{sid}/teach-back"
    outputs = []
    prompts = []

    def stream(self, messages):
        prompts.append(messages[0].content)
        yield ProviderStreamEvent(type="reasoning_delta", content="private")
        yield ProviderStreamEvent(type="reasoning_delta", reasoning_kind="summary", content="公开摘要")
        for char in json.dumps(outputs.pop(0), ensure_ascii=False):
            yield ProviderStreamEvent(type="text_delta", content=char)

    monkeypatch.setattr(StubModelProvider, "stream_chat", stream)

    def send(revision, output, **kwargs):
        outputs.append(output)
        response = client.post(url+"/stream", headers=headers, json={
            "revision": revision, "request_id": str(uuid4()), **kwargs,
        })
        assert response.status_code == 200, response.text
        assert "private" not in response.text
        events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
        assert events[-1]["type"] == "snapshot", events[-1]
        assert any(e["type"] == "step" for e in events)
        if kwargs.get("action") != "finish":
            assert "标准答案" not in response.text and "公开摘要" not in response.text
        return events[-1]["value"], "".join(e["value"] for e in events if e["type"] == "text")

    plan, _ = send(0, {"reply": "来讲讲支付", "topics": [{"title": "支付"}]}, content="支付")
    tid = plan["state"]["topics"][0]["id"]
    _, question = send(1, {"reply": "老师好！支付服务达标了吗？", "points": ["标准答案"]},
                       action="start", topic_id=tid)
    assert question == "支付服务达标了吗？"
    answer, _ = send(2, {"reply": "为什么呢？"}, action="explain", topic_id=tid, content="没有达标")
    assert "标准答案" in prompts[-1]
    ref = "h:" + answer["messages"][-2]["id"]
    hint, _ = send(3, {"reply": "能给我一个理由吗？", "materials": [
        {"ref": ref, "kind": "quote", "quote": "没有达标"},
        {"ref": "fake", "kind": "quote", "quote": "编造"},
    ]}, action="explain", topic_id=tid, content="我想想")
    mid = hint["messages"][-1]["id"]
    assert client.get(f"{url}/material/{mid}/0", headers=headers).json()["excerpt"] == "没有达标"
    assert client.get(f"{url}/material/{mid}/1", headers=headers).status_code == 409
    end, _ = send(4, dict(reply="判断准确", accuracy=100, completeness=90, suggestion="继续", annotations=[],
                          missing=[]), action="finish", topic_id=tid)
    meta = end["messages"][-1]["parts"][0]["data"]["teach_back"]
    assert meta["process"][-1]["text"] == "公开摘要"
    assert meta["report"]["points"] == ["标准答案"]


def test_full_history_and_page_scope(client, register_user, auth_headers, stub_chat_service, monkeypatch):
    from app.core.database import SessionLocal
    from app.domain.models import FileRecord, FileTextChunk, Message
    from app.services.chat import ChatService
    from app.services.teach_back_context import Sources
    from model_stub import StubModelProvider
    token, ws, *_ = register_user()
    headers = auth_headers(token, ws)
    root = "/api/v1/sessions"
    sid = client.post(root, headers=headers, json={}).json()["id"]
    with SessionLocal() as db:
        db.add_all([Message(workspace_id=ws, session_id=sid, role="user", content=f"term {i}") for i in range(535)])
        file = FileRecord(workspace_id=ws, original_name="lesson.pptx", object_key=str(uuid4()),
                          sha256="a"*64, size_bytes=20, parse_status="indexed")
        db.add(file)
        db.flush()
        fid = file.id
        db.add_all([FileTextChunk(workspace_id=ws, file_id=fid, ordinal=i, locator=f"slide:{i}",
                                  content=f"slide text {i}", content_hash="a"*64) for i in (1, 35, 36)])
        db.commit()
        chat = ChatService(db, ws, "reader", StubModelProvider())
        history = Sources(chat, {"source_session_id":sid, "file_ids":[]}).load()
        assert {item["text"] for item in history.values()} == {f"term {i}" for i in range(535)}
    payload = {"teach_back": True, "reference_session_id": sid, "parent_session_id": sid}
    practice_id = client.post(root, headers=headers, json=payload).json()["id"]
    resumed = client.post(root, headers=headers, json={**payload, "resume_teach_back": True})
    assert resumed.json()["id"] == practice_id
    url = f"{root}/{practice_id}/teach-back"
    prompts = []

    def generate(self, text, schema_name, schema):
        prompts.append(text)
        if schema_name == "Plan":
            return {"reply":"整理完成", "topics":[{"title":"A"}]}
        return {}
    monkeypatch.setattr(StubModelProvider, "generate_json", generate)
    data = {"revision":0, "request_id":"init", "content":"前35页", "file_ids":[fid]}
    res = client.post(url+"/prepare", headers=headers, json=data)
    assert res.status_code == 200, res.text
    assert "slide text 35" in prompts[0] and "slide text 36" not in prompts[0]
    topic = res.json()["state"]["topics"][0]
    res = client.post(url+"/turn", headers=headers, json={"revision":1,"request_id":"start","topic_id":topic["id"],"action":"start"})
    assert res.status_code == 502
    assert client.get(url, headers=headers).json()["state"]["revision"] == 1
    assert client.post(f"{root}/{practice_id}/messages/stream", headers=headers, json={"content":"x"}).status_code == 409


def test_grade_exact_spans():
    result = Evaluation(reply="总结", accuracy=80, completeness=100, suggestion="建议", missing=[],
                        annotations=[dict(message_id="q", quote=q, type="correct", explanation=q)
                                     for q in ("重复", "不存在", "准确", "准确")])
    report = grade(result, {"q": "重复重复准确"})
    assert report["score"] == 88
    assert len(report["annotations"]) == 1
    assert report["annotations"][0]["start"] == 4
    assert len(report["comments"]) == 3
    assert page_range("只学到了第35页") == [1, 35]
    assert page_range("第 12 到 21 页") == [12, 21]


@pytest.fixture()
def practice(client, register_user, auth_headers, stub_chat_service, monkeypatch):
    from app.services.teach_back import TeachBackService
    token, ws, *_ = register_user()
    headers = auth_headers(token, ws)
    root = "/api/v1/sessions"
    session = client.post(root, headers=headers, json={"teach_back": True})
    assert session.status_code == 201, session.text
    sid = session.json()["id"]
    url = f"{root}/{sid}/teach-back"
    outputs = []

    def answer(self, task, schema, **data):
        result = outputs.pop(0)
        return schema.model_validate(result(data) if callable(result) else result)
    monkeypatch.setattr(TeachBackService, "ask", answer)

    def call(action="", code=200, **kwargs):
        if not action:
            return client.get(url, headers=headers).json()
        state = call()["state"]
        path = action if action in ("prepare", "topics") else "turn"
        payload = {"request_id": str(uuid4()), "revision": state["revision"]}
        if path == "turn":
            payload.update(action=action, topic_id=state["topics"][0]["id"])
        method = client.patch if path == "topics" else client.post
        res = method(f"{url}/{path}", headers=headers, json={**payload, **kwargs})
        assert res.status_code == code, res.text
        return res.json()
    return call, outputs


def test_teach_back_preserves_turn_order_on_repeated_clock_ticks(practice, monkeypatch):
    from datetime import datetime, timezone
    from itertools import count
    from uuid import UUID
    from app.repositories import domain
    from app.services import teach_back

    call, outputs = practice
    tick = datetime(2026, 1, 1, tzinfo=timezone.utc)
    ids = count(1000, -1)  # A UUID tie-break would reverse the conversation.
    monkeypatch.setattr(domain, 'utc_now', lambda: tick)
    monkeypatch.setattr(teach_back, 'uid', lambda: str(UUID(int=next(ids))))
    outputs.extend([{'reply': '学习范围', 'topics': [{'title': 'TCP'}]}, {'reply': '为什么？'}, {'reply': '请继续'}])
    call('prepare', content='我来教你 TCP')
    call('start')
    call('explain', content='有三次握手')
    rows = call()['messages']
    assert [row['role'] for row in rows] == ['user', 'assistant', 'assistant', 'user', 'assistant']
    assert [row['content'] for row in rows[-2:]] == ['有三次握手', '请继续']
    assert all(a['created_at'] < b['created_at'] for a, b in zip(rows, rows[1:]))


def test_flow(practice):
    call, outputs = practice
    outputs.extend([{"reply": "学习范围", "topics": [{"title": "TCP"}]}, {"reply": "为什么？"}])
    call("prepare", content="我来教你 TCP")
    call("start")
    call("finish", 409)
    outputs.extend([{"reply": "试试从两端分析。", "intent": "help"}] * 3)
    for _ in range(3):
        call("hint")
    call("hint", 409)
    outputs.append({"reply": "还有补充吗？", "suggest_evaluation": True})
    progress = call("explain", content="有三次握手")
    assert progress["state"]["topics"][0]["suggest"]
    assert progress["state"]["phase"] == "explaining"
    outputs.append(lambda data: dict(reply="不错", suggestion="举例", accuracy=80, completeness=80, missing=[],
                                      annotations=[dict(message_id=data["history"][-2]["message_id"], quote="三次",
                                                        type="correct", explanation="对")]))
    scored = call("finish", request_id="once")
    assert call("finish", revision=5, request_id="once") == scored
    assert scored["messages"][-1]["parts"][0]["data"]["teach_back"]["report"]["score"] == 80
    call("finish", 409)
    retried = call("retry")
    topic = retried["state"]["topics"][0]
    assert (topic["attempt"], topic["hint_level"], topic["last_score"]) == (2, 0, 80)
    assert retried["state"]["phase"] == "explaining"
    assert retried["messages"][-1]["content"] == "为什么？"
    call("topics", items=[])
    assert call("topics", undo=True)["state"]["topics"] == [topic]
    call("hint", 409, revision=0)


def test_change_topics_during_explanation(practice):
    call, outputs = practice
    call("topics", items=[{"title": "TCP"}])
    outputs.extend([
        {"reply": "连接怎么建立？"},
        {"reply": "好的", "intent": "adjust"},
        {"reply": "增加 UDP", "topics": [{"title": "TCP"}, {"title": "UDP"}]},
        {"reply": "UDP 又是怎样的？"},
    ])
    a = call("start")["state"]["topics"][0]
    changed = call("explain", content="再加一个 UDP")["state"]
    assert changed["phase"] == "planning"
    assert changed["topics"][0] == a
    assert not a["answers"]
    b = call("start", topic_id=changed["topics"][1]["id"])["state"]["topics"][1]
    assert b["attempt_id"] != a["attempt_id"]
    assert call("start")["state"]["topics"][0] == a
    call("hint", 409, topic_id=b["id"])


def test_material_only_with_page_citations(client, register_user, auth_headers, stub_chat_service, monkeypatch):
    from app.core.database import SessionLocal
    from app.domain.models import FileRecord, FileTextChunk
    from model_stub import StubModelProvider

    token, ws, *_ = register_user()
    headers = auth_headers(token, ws)
    with SessionLocal() as db:
        file = FileRecord(workspace_id=ws, original_name="网络.pptx", object_key=str(uuid4()),
                          sha256="b"*64, size_bytes=20, parse_status="indexed")
        db.add(file)
        db.flush()
        chunk = FileTextChunk(workspace_id=ws, file_id=file.id, ordinal=1, locator="slide:3",
                              content="建立连接需要三次握手。", content_hash="b"*64)
        db.add(chunk)
        db.flush()
        fid, cid = file.id, chunk.id
        db.commit()
    root = "/api/v1/sessions"
    session = client.post(root, headers=headers, json={
        "teach_back": True, "teach_back_files": [fid], "teach_back_instruction": "我来教你",
    }).json()
    assert session["session_kind"] == "standalone"
    url = f"{root}/{session['id']}/teach-back"
    ref = f"c:{cid}"
    steps = []

    def generate(self, text, schema_name, schema):
        steps.append(schema_name)
        assert "建立连接需要三次握手。" in text
        if schema_name == "Plan":
            return {"reply": "选好知识点了", "topics": [{"title": "握手", "refs": [ref]}]}
        if schema_name == "Dialogue":
            return {"reply": "还记得课件中的例子吗？", "refs": [ref, "fake"], "points": ["三次握手"],
                    "materials": [{"ref": ref, "kind": "page", "quote": "三次握手", "effect": "mask"}]}
        return dict(reply="讲清楚了", accuracy=100, completeness=100, annotations=[], missing=[],
                    suggestion="试着举例", refs=[ref])

    monkeypatch.setattr(StubModelProvider, "generate_json", generate)
    data = client.post(url+"/prepare", headers=headers, json={"revision": 0, "request_id": "prepare"}).json()
    topic = data["state"]["topics"][0]
    for revision, action in enumerate(("start", "explain", "finish"), 1):
        result = client.post(url+"/turn", headers=headers, json={
            "topic_id": topic["id"], "action": action, "request_id": action, "revision": revision,
            "content": "建立连接需要三次握手。" if action == "explain" else "",
        })
        assert result.status_code == 200, result.text
        meta = result.json()["messages"][-1]["parts"][0]["data"]["teach_back"]
        assert [c["label"] for c in meta["citations"]] == ["网络.pptx · 第3页"]
        if action != "finish":
            assert meta["citations"][0]["effect"] == "mask"
        assert ("report" in meta) == (action == "finish")
    assert steps == ["Plan", "Dialogue", "Dialogue", "Evaluation"]
