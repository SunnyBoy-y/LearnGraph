"""One side conversation, independent attempts per topic, no mastery writeback."""
import json
import re
from time import monotonic
from pydantic_core import from_json
from copy import deepcopy
from uuid import uuid4

from sqlalchemy import update

from app.core.errors import AppError
from app.core.security import SecretCipher
from app.core.secret_store import secret_store_from_settings, SecretStoreUnavailable
from app.domain.models import ChatSession, Message, MessagePartRecord, MessageVersion
from app.domain.schemas.files import FileReferenceCreate
from app.domain.schemas.teach_back import Dialogue, Evaluation, Plan, Prepare, Topics, Turn
from app.providers.ports.model import ProviderChatMessage
from app.repositories.domain import next_message_time
from app.services.chat_generation_lock import serialize_suggested_prompt_generation
from app.services.file_references import FileReferenceService
from app.services.model_attempt import model_attempt, rejects_structured_output
from app.services.teach_back_context import Sources, batches, messages, page_range
from app.services.teach_back_prompts import prompt


def uid():
    return str(uuid4())


def require(condition, message):
    if not condition:
        raise AppError(409, "teach_back_conflict", message)


def metadata(row):
    return next((p["data"]["teach_back"] for p in row.parts if (p.get("data") or {}).get("teach_back")), {})


def grade(result, answers):
    weights = [(result.accuracy, 40), (result.completeness, 25), (result.reasoning, 25), (result.transfer, 10)]
    score = round(sum((n or 0) * w for n, w in weights) / sum(w for n, w in weights if n is not None))
    marks, comments = [], []
    for item in result.annotations:
        text = answers.get(item.message_id, "")
        fragment = item.prefix + item.quote + item.suffix
        if not text:
            continue
        start = text.find(fragment) + len(item.prefix)
        end = start + len(item.quote)
        if text.count(fragment) != 1 or any(
            mark["message_id"] == item.message_id and start < mark["end"] and end > mark["start"] for mark in marks
        ):
            comments.append(item.explanation)
            continue
        # Offsets are Unicode code points. The renderer uses Array.from as well.
        marks.append({**item.model_dump(exclude={"prefix", "suffix"}), "start": start, "end": end})
    return {**result.model_dump(exclude={"refs", "annotations", "reply"}), "score": score,
            "annotations": marks, "comments": comments}


def peer_text(text):
    text = re.sub(r"(^|[，。！？\n])[ \t]*(?:好的|没关系)?(?:老师|教授)(?:好)?(?=[，,！!：:、 你]|$)[，,！!：:、 ]*",
                  r"\1", text.replace("您", "你"))
    return text.lstrip()


class TeachBackService:
    def __init__(self, chat, emit=None):
        self.chat, self.db, self.workspace_id = chat, chat.db, chat.workspace_id
        self.emit = emit
        self.process = []
        self.started = monotonic()

    def stage(self, title):
        self.process.append({"kind": "step", "text": title})
        if self.emit:
            self.emit("step", title)

    def rubric(self, topic, points=None):
        store = secret_store_from_settings(self.chat.settings)
        try:
            if points is not None:
                key = store.active_key(create=True)
                cipher = SecretCipher("teach-back:" + key.secret)
                topic["rubric"] = f"{key.version}." + cipher.encrypt(json.dumps(points, ensure_ascii=False))
                return points
            version, encrypted = topic["rubric"].split(".", 1)
            cipher = SecretCipher("teach-back:" + store.key(int(version)).secret)
            return json.loads(cipher.decrypt(encrypted))
        except (ValueError, SecretStoreUnavailable) as exc:
            raise AppError(503, "teach_back_rubric", "本次讲解的采分点不可用，请检查密钥库。") from exc

    def stream_result(self, messages_in, task, schema):
        raw, spoken = "", ""
        for event in self.provider.stream_chat(messages_in):
            if event.type == "reasoning_delta" and event.reasoning_kind == "summary" and event.content:
                # Public summaries can contain the answer. Only show them during evaluation.
                if task == "evaluate":
                    if self.process[-1]["kind"] != "summary":
                        self.process.append({"kind": "summary", "text": ""})
                    self.process[-1]["text"] += event.content
                    self.emit("summary", event.content)
            if event.type != "text_delta" or not event.content:
                continue
            raw += event.content
            if task == "extract" or len(raw) > 24000:
                continue
            try:
                obj = from_json(raw.strip().removeprefix("```json").lstrip(), allow_partial="trailing-strings")
            except ValueError:
                continue
            if not isinstance(obj, dict) or not isinstance(obj.get("reply"), str):
                continue
            reply = peer_text(obj["reply"])
            if reply.startswith(spoken) and len(reply) > len(spoken) and len(reply) >= 6:
                self.emit("text", reply[len(spoken):])
                spoken = reply
        result = schema.model_validate_json(raw.strip().removeprefix("```json").removesuffix("```").strip())
        if task != "extract":
            result.reply = peer_text(result.reply)
            if not result.reply:
                raise ValueError("Empty reply")
            if result.reply.startswith(spoken) and result.reply != spoken:
                self.emit("text", result.reply[len(spoken):])
        return result

    def material(self, session_id, message_id, index):
        self.read(session_id)
        row = next((item for item in self.rows if item.id == message_id and item.role == "assistant"), None)
        refs = metadata(row).get("citations", []) if row else []
        require(0 <= index < len(refs), "这条引用已失效。")
        ref = refs[index]
        key = ref.get("key", "")
        if key.startswith("h:"):
            source = next((r for r in self.rows if r.id == key[2:] and r.role == "user"
                           and metadata(r).get("attempt_id") == ref.get("attempt_id")), None)
            require(source, "原消息不可用。")
            entry = {"text": source.content}
        else:
            require(key, "该历史引用不支持预览。")
            entry = Sources(self.chat, self.state).load([key])[key]
            require(entry.get("version") == ref.get("version"), "资料已更新，请重新整理知识点。")
        text = entry["text"]
        start, end = ref.get("span", [0, min(400, len(text))])
        return {"excerpt": text[start:end], "line": text.count("\n", 0, start) + 1,
                "before": text[max(0, start-80):start], "after": text[end:end+80]}

    def read(self, session_id):
        self.session = self.chat.sessions.require(session_id, "session")
        self.chat._require_suggested_prompt_context_access(self.session)
        self.state = deepcopy((self.session.context_capsule or {}).get("teach_back"))
        require(self.state, "该会话不是讲解会话。")
        self.rows = messages(self.chat, session_id)
        return self.view()

    def view(self):
        return {"state": self.state, "messages": [
            self.chat._message_list_item(row, compact=False) for row in self.rows
        ]}

    @serialize_suggested_prompt_generation
    def run(self, session_id, cmd):
        self.read(session_id)
        self.chat._require_suggested_prompt_context_access(self.session, session_permission="write")
        require(self.session.status == "active", "该讲解已关闭。")
        s = self.state
        if cmd.request_id == s.get("last_request"):
            return self.view()
        require(s["revision"] == cmd.revision, "讲解进度已更新，请刷新后再试。")
        self.sources = Sources(self.chat, s)
        self.provider = self.chat.model_provider
        self.budget = min(24000, max(1800, int(getattr(self.provider, "context_window_tokens", None) or 32000) // 2))
        if isinstance(cmd, Topics):
            if cmd.undo:
                require("undo" in s, "没有可以撤销的修改。")
                s.update(s.pop("undo"))
            else:
                self.replace(cmd.items)
        elif isinstance(cmd, Prepare):
            self.prepare(cmd)
        else:
            self.turn(cmd)
        s.update(revision=cmd.revision + 1, last_request=cmd.request_id)
        # Catch another worker committing a change while the model was generating.
        write = self.db.execute(update(ChatSession).where(
            ChatSession.workspace_id == self.workspace_id, ChatSession.id == session_id,
            ChatSession.status == "active",
            ChatSession.context_capsule["teach_back"]["revision"].as_integer() == cmd.revision,
        ).values(context_capsule={**self.session.context_capsule, "teach_back": s})
          .execution_options(synchronize_session=False))
        require(write.rowcount == 1, "讲解已在其他窗口更新。")
        self.db.commit()
        self.db.expire_all()
        return self.read(session_id)

    def ask(self, task, schema, **data):
        provider = self.provider
        if not getattr(provider, "available", True) or not provider.remote_capability:
            raise AppError(503, "teach_back_model", "请选择可用的模型。")
        self.stage({"plan": "整理知识点", "extract": "提取本批资料中的考点", "evaluate": "核对讲解与采分点",
                    "hint": "生成分级提示", "dialogue": "生成追问" if data.get("history") else "准备题目"}[task])
        text = prompt(task, data)
        images = [file for key, file in self.sources.images.items() if key in data.get("sources", {})]
        try:
            if images and self.chat._require_image_input_path(images) == "external_vision":
                caption, _ = self.chat._describe_media_via_vision(
                    images, media_kind="image", user_prompt_hint=data.get("instruction", data.get("topic", "")),
                )
                text += "\n" + caption
                images = []
            if not images and not self.emit:
                try:
                    with model_attempt(self.chat.billing, provider, "teach_back", text):
                        raw = provider.generate_json(text, schema.__name__, schema.model_json_schema())
                    result = schema.model_validate(raw)
                    result.reply = peer_text(result.reply)
                    return result
                except Exception as exc:
                    if not rejects_structured_output(exc):
                        raise
            text += "\nJSON Schema: " + json.dumps(schema.model_json_schema(), ensure_ascii=False)
            messages_in, _ = self.chat._with_image_inputs([ProviderChatMessage(role="user", content=text)], images)
            with model_attempt(self.chat.billing, provider, "teach_back", text,
                               estimated_units={"images": len(images), "requests": 1}):
                if self.emit:
                    return self.stream_result(messages_in, task, schema)
                if images:
                    raw = "".join(e.content for e in provider.stream_chat(messages_in) if e.type == "text_delta" and e.content)
                else:
                    raw = "".join(provider.stream_answer(text))
            return schema.model_validate_json(raw.strip().removeprefix("```json").removesuffix("```").strip())
        except AppError:
            raise
        except Exception as exc:
            raise AppError(502, "teach_back_generation", "模型未返回有效的讲解结果，请重试或切换模型。") from exc

    def append(self, role, text, event, topic=None, files=(), **extra):
        meta = {"event": event, **extra}
        if role == "assistant" and self.process:
            meta.update(process=self.process, duration=int(monotonic() - self.started))
            self.process = []
        if topic:
            meta.update(topic_id=topic["id"], attempt_id=topic["attempt_id"])
        parts = [{"id": uid(), "type": "text", "content": text, "status": "completed", "data": {"teach_back": meta}}]
        for file in files:
            parts.append({"id": uid(), "type": "attachment", "content": file.original_name, "status": "completed",
                          "data": {"file_id": file.id, "filename": file.original_name, "media_type": file.mime_type}})
        trace = {"provider_id": self.provider.provider_id, "model_id": self.provider.model_id} if role == "assistant" else {}
        row = Message(id=uid(), workspace_id=self.workspace_id, session_id=self.session.id, role=role, content=text,
                      created_at=next_message_time(self.rows[-1].created_at if self.rows else None),
                      parts=parts, provider_trace=trace, status="completed")
        self.db.add(row)
        self.db.flush()
        version = MessageVersion(id=uid(), workspace_id=self.workspace_id, message_id=row.id,
                                 status="completed", provider_trace=trace)
        self.db.add(version)
        self.db.flush()
        for n, part in enumerate(parts):
            self.db.add(MessagePartRecord(workspace_id=self.workspace_id, message_version_id=version.id,
                                         ordinal=n, part_type=part["type"], status="completed",
                                         id=part["id"], content=part["content"], data=part["data"]))
        for file in files:
            FileReferenceService(self.db, self.workspace_id).add(file.id, FileReferenceCreate(
                target_type="message", target_id=row.id, relation="chat_context"))
        self.rows.append(row)

    def replace(self, items, *, same_scope=True):
        s = self.state
        prior = {t["id"]: t for t in s["topics"]}
        updated = []
        for item in items:
            old = prior.pop(item.id, None)
            require(old or not item.id, "知识点已变化或重复，请重新整理。")
            if not same_scope:
                old = None
            elif not old and hasattr(item, "refs"):
                matches = [key for key, t in prior.items() if t["title"] == item.title]
                if len(matches) == 1:
                    old = prior.pop(matches[0])
            topic = {**(old or {"id": uid(), "attempt": 0, "refs": [], "status": "new", "hint_level": 0}),
                     "title": item.title}
            if hasattr(item, "refs"):
                topic["refs"] = [key for key in dict.fromkeys(item.refs or topic["refs"]) if key in self.sources.entries]
            updated.append(topic)
        if s["topics"]:
            s["undo"] = {key: s.get(key) for key in ("topics", "phase", "active_topic_id", "summary", "scope")}
        s["topics"] = updated
        if not any(t["id"] == s["active_topic_id"] for t in updated):
            s.update(active_topic_id=None, phase="planning")

    def prepare(self, cmd):
        s = self.state
        previous_pages = s.get("pages")
        text = cmd.content.strip() or s.get("instruction", "")
        if text:
            s["pages"] = page_range(text) or previous_pages
            if any(term in text for term in ("取消页码", "不限页", "全书", "全部页", "整份")):
                s["pages"] = None
        added = list(dict.fromkeys(cmd.file_ids + ([] if s["revision"] else s["file_ids"])))
        s["file_ids"] = list(dict.fromkeys(s["file_ids"] + added))
        require(len(s["file_ids"]) <= 24, "一次讲解最多关联 24 份资料。")
        self.stage("读取主会话与学习资料" if s.get("source_session_id") else "读取学习范围")
        entries = self.sources.load()
        if not entries and not text and not s["topics"]:
            s["empty"] = True
            return
        existing = [{"id": t["id"], "title": t["title"], "refs": t["refs"]} for t in s["topics"]]
        if cmd.refresh and entries and s.get("fingerprint") == self.sources.fingerprint() and not text:
            return
        scope = dict(instruction=text, previous=s.get("scope", ""), pages=s.get("pages"))
        groups = list(batches(entries, self.budget))
        candidates = []
        if len(groups) > 1:
            for group in groups:
                candidates.extend(t.model_dump() for t in self.ask("extract", Plan, sources=group, **scope).topics)
        plan = self.ask("plan", Plan, existing=existing, candidates=candidates,
                        sources=groups[0] if len(groups) == 1 else {}, **scope)
        self.replace(plan.topics, same_scope=previous_pages == s.get("pages"))
        if previous_pages != s.get("pages"):
            s.pop("undo", None)
        s.update(empty=False, phase="planning", instruction="", fingerprint=self.sources.fingerprint(), summary=plan.reply,
                 files=[{"id": f.id, "name": f.original_name} for f in self.sources.files.values()])
        if text:
            s["scope"] = (scope["previous"] + "\n" + text).strip()[-12000:]
        if text or added:
            self.append("user", text, "instruction", files=[self.sources.files[fid] for fid in added])
        self.append("assistant", plan.reply, "plan")
        focus = next((t for t in s["topics"] if t["title"] == plan.focus), None)
        if focus:
            self.sources = Sources(self.chat, s)
            self.turn(Turn(action="start", topic_id=focus["id"], revision=cmd.revision, request_id=cmd.request_id))

    def turn(self, cmd):
        s = self.state
        topic = next((t for t in s["topics"] if t["id"] == cmd.topic_id), None)
        require(topic, "找不到该知识点。")
        action = cmd.action
        if action not in ("start", "next"):
            require(s["active_topic_id"] == topic["id"], "当前知识点已切换。")
        if action in ("start", "next") and topic["attempt"]:
            s.update(active_topic_id=topic["id"], phase=topic["status"])
            return
        if action in ("explain", "hint", "finish"):
            require(topic["status"] == "explaining", "请先开始新的讲解。")
        s.pop("undo", None)
        history = []
        answers = {}
        old_citations, old_diagram = [], ""
        for row in self.rows:
            part = metadata(row)
            if part.get("attempt_id") != topic.get("attempt_id") or not topic.get("attempt_id"):
                continue
            if not history:
                old_citations = part.get("citations", [])
                old_diagram = part.get("diagram", "")
            history.append(dict(message_id=row.id, role=row.role, event=part["event"], text=row.content))
            if row.role == "user" and part["event"] == "explain":
                answers[row.id] = row.content
        old_question = history[0]["text"] if history else ""
        prior_feedback = next((metadata(row)["report"] for row in reversed(self.rows)
                               if metadata(row).get("topic_id") == topic["id"] and metadata(row).get("report")), {})
        if action in ("start", "next", "retry", "rephrase"):
            topic.update(attempt=topic["attempt"] + 1, attempt_id=uid(), hint_level=0,
                         status="explaining", suggest=False, answers=0)
            history = []
            if action == "retry" and old_question:
                s.update(active_topic_id=topic["id"], phase="explaining")
                self.append("assistant", old_question, "question", topic, citations=old_citations, diagram=old_diagram)
                return
        s.update(active_topic_id=topic["id"], phase=topic["status"])
        if action == "hint":
            require(topic["hint_level"] < 3, "本次讲解已使用三级提示。")
        if action == "finish":
            require(answers, "请先讲解这个知识点。")
        if action == "explain":
            require(cmd.content.strip(), "讲解内容不能为空。")
        self.stage("读取当前知识点与讲解记录")
        entries = self.sources.load(topic["refs"], topic=topic["title"])
        points = []
        if history and topic.get("rubric"):
            points = self.rubric(topic)
        context = dict(topic=topic["title"], scope=s.get("scope", ""), sources=next(batches(entries, self.budget), {}),
                       history=history, points=points, action=action, hint_level=topic["hint_level"])
        if action == "rephrase" and prior_feedback:
            context["previous_attempt"] = {key: prior_feedback.get(key) for key in ("missing", "suggestion", "hints")}
        pages = list(dict.fromkeys(e["label"] for e in context["sources"].values() if e.get("page")))
        if pages:
            self.stage("已读取 " + "、".join(pages[:2]))
        if action == "finish":
            result = self.ask("evaluate", Evaluation, **context)
            report = grade(result, answers)
            report.update(hints=topic["hint_level"], turns=len(answers), previous=topic.get("last_score"), points=points)
            self.append("assistant", result.reply, "evaluation", topic, report=report,
                        citations=self.sources.citations(result.refs, allowed=context["sources"]))
            topic.update(status="evaluated", last_score=report["score"], suggest=False)
            s["phase"] = "evaluated"
            return
        if action == "hint":
            topic["hint_level"] += 1
            context["hint_level"] = topic["hint_level"]
        result = self.ask("hint" if action == "hint" else "dialogue", Dialogue, **context,
                          content=cmd.content if action == "explain" else "",
                          previous_question=old_question if action == "rephrase" else "")
        if not history:
            if self.emit and not result.points:
                raise AppError(502, "teach_back_points", "模型未给出明确采分点，请重新出题。")
            self.rubric(topic, result.points)
        if action == "explain":
            if result.intent == "adjust":
                self.sources = Sources(self.chat, s)
                self.prepare(Prepare(content=cmd.content, request_id=cmd.request_id, revision=cmd.revision))
                return
            if result.intent == "skip" and len(s["topics"]) > 1:
                target = s["topics"][(s["topics"].index(topic) + 1) % len(s["topics"])]
                self.turn(cmd.model_copy(update={"topic_id": target["id"], "action": "next", "content": ""}))
                return
            self.append("user", cmd.content, result.intent, topic)
            if result.intent == "explain":
                topic["answers"] += 1
        topic["suggest"] = result.suggest_evaluation and bool(topic["answers"])
        # A source used to verify the answer is not necessarily safe to show in the question.
        refs = self.sources.citations([], result.materials, history, topic["attempt_id"], context["sources"])
        self.append("assistant", result.reply, "hint" if action == "hint" else "question", topic,
                    diagram=result.diagram if topic["hint_level"] != 1 or action != "hint" else "",
                    citations=[] if action == "hint" and topic["hint_level"] == 1 else refs)
