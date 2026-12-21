"""Authorized, versioned inputs for a teach-back session."""

import hashlib
import re

from sqlalchemy import select

from app.core.errors import AppError
from app.domain.models import FileTextChunk, Message
from app.services.chat_attachment_policy import is_inline_text_attachment
from app.services.document_harness import _chunk_page_number
from app.services.learning_materials import LearningMaterialReader
from app.services.token_estimate import estimate_tokens


def page_range(text):
    matches = list(re.finditer(
        r"(?:第?\s*(\d+)\s*(?:页)?\s*[-~至到–—]\s*(?:第)?\s*(\d+)|"
        r"(?:前|到了?第?|截至第?|止于第?)\s*(\d+)|第\s*(\d+))\s*页", text
    ))
    if not matches:
        return None
    start, end, first, single = matches[-1].groups()
    limits = [int(start or single or 1), int(end or first or single)]
    if not 0 < limits[0] <= limits[1]:
        raise AppError(422, "teach_back_pages", "请检查学习页码范围。")
    return limits


def batches(entries, budget):
    batch, used = {}, 0
    for key, entry in entries.items():
        text = entry["text"]
        # A pasted transcript can itself exceed the context window.
        while text:
            length = len(text)
            while length > 1 and estimate_tokens(text[:length]) > budget - 150:
                length //= 2
            part, text = text[:length], text[length:]
            size = estimate_tokens(part) + 140
            if batch and (used + size > budget or key in batch):
                yield batch
                batch, used = {}, 0
            batch[key] = {**entry, "text": part}
            used += size
    if batch:
        yield batch


class Sources:
    def __init__(self, chat, state):
        self.chat = chat
        self.state = state
        self.reader = LearningMaterialReader(chat.db, chat.workspace_id, chat.actor_id)
        self.entries = {}
        self.images = {}
        self.files = {}

    def _history(self):
        source = self.chat.sessions.require(self.state["source_session_id"], "session")
        self.chat._require_suggested_prompt_context_access(source)
        before = None
        pages = []
        while True:
            page = self.chat.list_messages_page(source.id, limit=150, before_id=before, compact=False)
            pages.append(page["items"])
            if not page["has_more_before"]:
                break
            before = page["oldest_id"]
        seen = set()
        for page in reversed(pages):
            for row in page:
                sid = row["session_id"]
                if sid != source.id and sid not in seen:
                    self.chat._require_suggested_prompt_context_access(self.chat.sessions.require(sid, "session"))
                    seen.add(sid)
                if row["status"] == "completed" and row["role"] in ("user", "assistant"):
                    yield row

    def load(self, refs=None, *, topic=""):
        selected = set(refs or [])
        file_ids = dict.fromkeys(self.state["file_ids"])
        pages = self.state.get("pages")
        if self.state.get("source_session_id"):
            for row in self._history():
                key = f"m:{row['id']}:{row['version']}"
                if row["content"].strip() and not pages and (not selected or key in selected):
                    self.entries[key] = dict(text=row["content"], role=row["role"], session_id=row["session_id"],
                                             message_id=row["id"], label="主会话")
                for part in row["parts"]:
                    if part.get("type") in ("attachment", "document_selection"):
                        fid = (part.get("data") or {}).get("file_id")
                        if fid:
                            file_ids[fid] = None
        for fid in file_ids:
            file = self.reader.file(fid)
            if not file:
                if fid in self.state["file_ids"]:
                    raise AppError(404, "teach_back_file", "学习资料已删除或无权读取。")
                continue
            self.files[fid] = file
            if self.chat._is_multimodal_image(file):
                key = f"i:{fid}"
                if not pages and (not selected or key in selected):
                    self.images[key] = file
                    self.entries[key] = dict(text=file.original_name, file_id=fid, label=file.original_name,
                                             version=file.logical_version, image=True)
                continue
            if file.parse_status != "indexed" and is_inline_text_attachment(file):
                key = f"f:{fid}:{file.logical_version}"
                if not pages and (not selected or key in selected):
                    text = self.chat._inline_text_attachment_context([file])
                    if text:
                        self.entries[key] = dict(text=text, file_id=fid, label=file.original_name)
                continue
            if file.parse_status != "indexed":
                if fid in self.state["file_ids"]:
                    raise AppError(409, "teach_back_not_indexed", f"{file.original_name} 尚未完成文字索引，请检查解析状态。")
                continue
            query = self.reader.chunks(file).order_by(FileTextChunk.ordinal)
            if selected:
                query = query.where(FileTextChunk.id.in_([k[2:] for k in selected if k.startswith("c:")]))
            found = False
            for chunk in self.chat.db.scalars(query):
                page = _chunk_page_number(chunk)
                if pages and (page is None or not pages[0] <= page <= pages[1]):
                    continue
                if not chunk.content.strip():
                    continue
                found = True
                key = f"c:{chunk.id}"
                label = file.original_name + (f" · 第{page}页" if page else "")
                self.entries[key] = dict(text=chunk.content, file_id=fid, label=label, chunk_id=chunk.id, page=page,
                                         revision=chunk.document_revision_id, locator=chunk.locator)
            if not found and not selected and fid in self.state["file_ids"]:
                raise AppError(409, "teach_back_empty", f"{file.original_name} 在指定范围内没有可读取的文字。")
        if selected and selected - self.entries.keys():
            raise AppError(409, "teach_back_stale", "资料版本或访问权限已变化，请更新知识点。")
        if pages and not self.entries:
            raise AppError(409, "teach_back_pages", "指定页码内未找到可读取的学习资料。")
        # Manual topics have no stored references. Prioritize relevant passages
        # before applying the provider's context limit.
        if selected:
            self.entries = {key: self.entries[key] for key in refs}
        elif topic:
            title = topic.casefold()
            terms = set(re.findall(r"(?=([\u4e00-\u9fff]{2}))", title))
            terms.update(re.findall(r"[a-z0-9]+", title))

            def relevance(item):
                text = item[1]["text"].casefold()
                return title in text, sum(term in text for term in terms)

            self.entries = dict(sorted(self.entries.items(), key=relevance, reverse=True))
        return self.entries

    def citations(self, refs, materials=(), history=(), attempt_id=None, allowed=None):
        choices = {item.ref: item for item in materials}
        entries = {**self.entries, **{
            "h:" + m["message_id"]: dict(text=m["text"], label="你的讲解", attempt_id=attempt_id)
            for m in history if m["role"] == "user"
        }}
        result = []
        for key in dict.fromkeys([*choices, *refs]):
            entry, item = entries.get(key), choices.get(key)
            if not entry or (allowed is not None and not key.startswith("h:") and key not in allowed):
                continue
            if not item and not entry.get("file_id"):
                continue
            ref = {k: v for k, v in entry.items() if k not in ("text", "role")}
            kind = "image" if entry.get("image") else "page" if entry.get("page") else "quote"
            ref.update(key=key, kind=kind, effect="none")
            if item:
                if kind != "image" and not item.quote:
                    continue
                if item.quote and kind != "image":
                    if item.quote not in entry["text"] or (allowed is not None and key in allowed
                                                          and item.quote not in allowed[key]["text"]):
                        continue
                    start = entry["text"].index(item.quote)
                    ref["span"] = [start, start + len(item.quote)]
                    ref["effect"] = item.effect
                    if item.kind not in ("image", "page"):
                        ref["kind"] = item.kind
                    if item.effect == "mask" and entry["text"].count(item.quote) != 1:
                        continue
                elif kind == "image" and len(item.region) == 4:
                    x, y, w, h = item.region
                    if 0 <= x < x+w <= 1 and 0 <= y < y+h <= 1:
                        ref.update(region=item.region, effect=item.effect)
                if item.effect == "mask" and ref["effect"] != "mask":
                    continue
            result.append(ref)
        return result[:3]

    def fingerprint(self):
        digest = hashlib.sha256()
        for key, value in self.entries.items():
            digest.update((key + value["text"]).encode())
        return digest.hexdigest()


def messages(chat, sid):
    return list(chat.db.scalars(select(Message).where(
        Message.workspace_id == chat.workspace_id, Message.session_id == sid
    ).order_by(Message.created_at, Message.id)))
