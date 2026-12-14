import base64
import io
import json
from copy import deepcopy

from PIL import Image, ImageDraw
from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.domain.models import NoteSuggestion, StudyNote


def note_tools():
    text = {"type": "string"}
    tools = [
        ("list_study_notes", "列出用户的学习笔记云文档，按修改时间倒序。", {}, []),
        ("read_study_note", "读取学习笔记正文、块 ID 和附件信息。手写画板自动转为图片。按 offset 分页读取至 next_offset 为空。",
         {"note_id": text, "offset": {"type": "integer", "minimum": 0}}, ["note_id"]),
        ("suggest_study_note", "先读取笔记，选取同一段落内唯一的原文 original。填写 replacement 建议替换（空字符串代表删除），省略 replacement 则只圈画批注。每次提交一条，必须由用户审阅后生效。",
         {"note_id": text, "block_id": text, "original": text, "replacement": text, "comment": text},
         ["note_id", "block_id", "original", "comment"]),
    ]
    return [{"type": "function", "function": {
        "name": name, "description": description,
        "parameters": {"type": "object", "properties": properties, "required": required},
    }} for name, description, properties, required in tools]


def walk(blocks):
    for block in blocks:
        yield block
        yield from walk(block.get("children", []))


def plain(content):
    if isinstance(content, list):
        return "".join(plain(item) for item in content)
    if isinstance(content, dict):
        if "rows" in content:
            return "\n".join("\t".join(plain(cell) for cell in row["cells"]) for row in content["rows"])
        return content.get("text") or plain(content.get("content"))
    return content or ""


def apply_suggestion(blocks, suggestion):
    # Offsets span formatting runs. Keep links, surrounding styles and nested blocks intact.
    block = next((item for item in walk(blocks) if item["id"] == suggestion.block_id), None)
    runs = block and block.get("content")
    text = plain(runs)
    start = text.find(suggestion.original)
    if not isinstance(runs, list) or start < 0 or text.find(suggestion.original, start + 1) >= 0:
        raise AppError(409, "note_anchor_changed", "原文已变化或有重复，请重新选择唯一的原文。")
    end = start + len(suggestion.original)
    offset = 0

    def edit(items):
        nonlocal offset
        result = []
        for item in items:
            if item["type"] == "link":
                children = edit(item["content"])
                if children:
                    result.append({**item, "content": children})
                continue
            value = item["text"]
            left, right = max(0, start - offset), min(len(value), end - offset)
            first = offset <= start
            offset += len(value)
            if left >= right:
                result.append(item)
                continue
            if left:
                result.append({**item, "text": value[:left]})
            if suggestion.replacement is None:
                result.append({**item, "text": value[left:right],
                               "styles": {**item.get("styles", {}), "backgroundColor": "yellow"}})
            elif first and suggestion.replacement:
                result.append({**item, "text": suggestion.replacement})
            if right < len(value):
                result.append({**item, "text": value[right:]})
        return result

    block["content"] = edit(runs)


def board_image(block):
    image = Image.new("RGB", (1200, 675), "white")
    draw = ImageDraw.Draw(image)
    for stroke in json.loads(block["props"]["ink"]):
        points = [tuple(point) for point in stroke["points"]]
        width = 24 if stroke["color"] == "#ffffff" else 4
        draw.line(points, fill=stroke["color"], width=width, joint="curve")
        for x, y in (points[0], points[-1]):
            radius = width / 2
            draw.ellipse((x-radius, y-radius, x+radius, y+radius), fill=stroke["color"])
    output = io.BytesIO()
    image.save(output, "PNG")
    data = base64.b64encode(output.getvalue()).decode("ascii")
    return {"type": "input_image", "image_url": f"data:image/png;base64,{data}", "detail": "auto"}


class Notes:
    def __init__(self, db: Session, workspace_id: str, owner_id: str):
        self.db = db
        self.scope = {"workspace_id": workspace_id, "owner_id": owner_id}

    def index(self):
        pending = select(func.count()).where(NoteSuggestion.note_id == StudyNote.id).scalar_subquery()
        query = select(StudyNote.id, StudyNote.title, StudyNote.updated_at, StudyNote.revision,
                       pending.label("pending")).filter_by(**self.scope).order_by(StudyNote.updated_at.desc())
        return [dict(row, updated_at=row.updated_at.isoformat()) for row in self.db.execute(query).mappings()]

    def get(self, note_id):
        note = self.db.scalar(select(StudyNote).filter_by(**self.scope, id=note_id))
        if note is None:
            raise AppError(404, "note_missing", "找不到笔记")
        return note

    def write(self, note_id, revision, **changes):
        query = update(StudyNote).filter_by(**self.scope, id=note_id, revision=revision)
        if not self.db.execute(query.values(**changes, revision=revision + 1)).rowcount:
            self.db.rollback()
            raise AppError(409, "note_conflict", "云端版本已变化，请将当前草稿另存为副本。")

    def review(self, note_id, suggestion_id, revision, accept):
        note = self.get(note_id)
        suggestion = self.db.scalar(select(NoteSuggestion).filter_by(id=suggestion_id, note_id=note.id))
        if not suggestion:
            raise AppError(409, "already_reviewed", "该建议已处理")
        if accept:
            blocks = deepcopy(note.blocks)
            apply_suggestion(blocks, suggestion)
            self.write(note.id, revision, blocks=blocks)
        if not self.db.execute(delete(NoteSuggestion).filter_by(id=suggestion.id)).rowcount:
            self.db.rollback()
            raise AppError(409, "already_reviewed", "该建议已处理")
        self.db.commit()
        return note

    def run_tool(self, name, args):
        if name == "list_study_notes":
            return {"notes": self.index()}, []
        note = self.get(args.get("note_id"))
        if name == "suggest_study_note":
            if any(not isinstance(args.get(key), str) or not args[key] for key in ("block_id", "original", "comment")):
                raise AppError(422, "missing_anchor", "请提供块 ID、原文和说明")
            suggestion = NoteSuggestion(note_id=note.id, block_id=args["block_id"], original=args["original"],
                                        replacement=args.get("replacement"), comment=args["comment"])
            apply_suggestion(deepcopy(note.blocks), suggestion)
            self.db.add(suggestion)
            self.db.commit()
            return {"status": "pending_review", "suggestion_id": suggestion.id}, []
        offset = int(args.get("offset", 0))
        blocks = list(walk(note.blocks))
        rows, images = [], []
        for block in blocks[offset:offset + 40]:
            row = {"block_id": block["id"], "type": block["type"], "text": plain(block.get("content"))}
            props = block.get("props", {})
            if block["type"] == "drawing":
                images.append(board_image(block))
                row["image_number"] = len(images)
            elif props.get("url"):
                row.update(name=props.get("name"), url=props["url"], caption=props.get("caption"))
            rows.append(row)
            if len(images) == 4:
                break
        end = offset + len(rows)
        return {"title": note.title, "blocks": rows, "next_offset": end if end < len(blocks) else None}, images
