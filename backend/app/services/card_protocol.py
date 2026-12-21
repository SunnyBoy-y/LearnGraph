"""Schemas and trusted tool adapters for interactive native cards."""
from __future__ import annotations

import json
import math
from datetime import date
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from sqlalchemy import select

from app.core.errors import AppError
from app.domain.models import ChatGoalRun, DocumentJob, FileRecord, User, Workspace
from app.core.security import Principal
from app.services.authorization import AuthorizationService


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


Label = Annotated[str, Field(min_length=1, max_length=160)]
Key = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_]{0,47}$")]
Id = Annotated[str, Field(min_length=1, max_length=36)]
Value = str | bool | int | float | list[str] | None


class Option(Strict):
    value: Key
    label: Label


class CardField(Strict):
    key: Key
    label: Label
    kind: Literal["text", "textarea", "number", "slider", "date", "select", "radio", "switch", "checkbox", "multiselect"]
    required: bool = False
    default: Value = None
    options: list[Option] = Field(default_factory=list, max_length=16)
    minimum: float | None = None
    maximum: float | None = None
    max_length: int = Field(default=500, ge=1, le=2000)

    def check(self, value: Value, *, required: bool) -> Value:
        if value is None or value == "" or value == []:
            if required and self.required:
                raise ValueError("此字段必填")
            return None
        if self.kind in {"text", "textarea", "date"}:
            if not isinstance(value, str) or not value.strip() or len(value) > self.max_length:
                raise ValueError("文本为空或超出长度限制")
            if self.kind == "date" and (len(value) != 10 or date.fromisoformat(value).isoformat() != value):
                raise ValueError("请输入有效日期")
        elif self.kind in {"number", "slider"}:
            if type(value) not in {int, float} or abs(value) > 1e12 or not math.isfinite(value):
                raise ValueError("请输入有效数字")
            if self.minimum is not None and value < self.minimum or self.maximum is not None and value > self.maximum:
                raise ValueError("数字超出范围")
        elif self.kind in {"switch", "checkbox"}:
            if type(value) is not bool or self.required and self.kind == "checkbox" and not value and required:
                raise ValueError("请选择有效选项")
        else:
            allowed = {option.value for option in self.options}
            if self.kind == "multiselect":
                if not isinstance(value, list) or len(set(value)) != len(value) or not set(value) <= allowed:
                    raise ValueError("请选择列表中的选项")
            elif not isinstance(value, str) or value not in allowed:
                raise ValueError("请选择列表中的选项")
        return value

    @model_validator(mode="after")
    def validate_definition(self):
        choices = self.kind in {"select", "radio", "multiselect"}
        if bool(self.options) != choices or len({o.value for o in self.options}) != len(self.options):
            raise ValueError("Invalid field options")
        numeric = self.kind in {"number", "slider"}
        if any(v is not None and (not numeric or abs(v) > 1e12) for v in (self.minimum, self.maximum)):
            raise ValueError("Invalid numeric bounds")
        if self.minimum is not None and self.maximum is not None and self.minimum > self.maximum:
            raise ValueError("Reversed numeric bounds")
        if self.kind == "slider" and (self.minimum is None or self.maximum is None or self.minimum == self.maximum):
            raise ValueError("Slider needs a nonempty range")
        if self.default is not None:
            self.check(self.default, required=False)
        return self


class CardInput(Strict):
    kind: Literal["form", "review", "progress", "media"]
    title: Label
    description: str = Field(default="", max_length=1600)
    fields: list[CardField] = Field(default_factory=list, max_length=12)
    resume_goal: bool = False
    file_ids: list[Id] = Field(default_factory=list, max_length=8)
    goal_id: Id | None = None
    document_job_id: Id | None = None

    @model_validator(mode="after")
    def validate_kind(self):
        if self.kind == "form" and not self.fields or self.kind == "review" and not self.description.strip():
            raise ValueError("Forms need fields; reviews need a description of the proposal")
        if self.kind not in {"form", "review"} and (self.fields or self.resume_goal):
            raise ValueError("Only form/review may accept fields or resume a task")
        if len({f.key for f in self.fields}) != len(self.fields):
            raise ValueError("Duplicate field keys")
        if (self.kind == "media") != bool(self.file_ids) or len(set(self.file_ids)) != len(self.file_ids):
            raise ValueError("Only media cards take unique file IDs")
        if (self.goal_id is not None or self.document_job_id is not None) and self.kind != "progress" or self.goal_id and self.document_job_id:
            raise ValueError("Progress cards can bind only one task source")
        return self


class CardAction(Strict):
    action: Literal["submit", "approve", "edit", "reject"]
    revision: int = Field(ge=1, le=10000)
    request_id: Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]{8,64}$")]
    values: dict[Key, Value] = Field(default_factory=dict, max_length=12)
    note: str = Field(default="", max_length=1600)


def tool_definition() -> dict:
    return {"type": "function", "function": {
        "name": "show_interactive_card",
        "description": "Show a native form, review, live progress or mixed-media card. Never submit/approve for the user. Form fields support typed defaults, required, numeric bounds and options. Review describes the exact proposal; confirmation records a decision, not a business write. Use resume_goal=true only in a running durable chat goal which must wait for the user's decision; emit only one waiting card and end the response without doing the dependent work. Progress tracks the current session's real durable goal. Media takes existing accessible workspace file IDs, never URLs. Use get_weather for weather cards.",
        "parameters": CardInput.model_json_schema(),
    }}


MEDIA_TYPES = {
    "image": {"image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"},
    "audio": {"audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/webm", "audio/flac", "audio/aac", "audio/x-wav"},
    "video": {"video/mp4", "video/webm", "video/ogg", "video/quicktime"},
}


def readable_file_ids(db, workspace_id: str, actor_id: str, ids: list[str]) -> set[str]:
    user, workspace = db.get(User, actor_id), db.get(Workspace, workspace_id)
    if not user or not workspace or user.status != "active" or user.must_change_password or user.tenant_id != workspace.tenant_id:
        return set()
    principal = Principal(user_id=user.id, username=user.username, tenant_id=user.tenant_id,
                          session_id="system:native-card", display_name=user.display_name or user.username,
                          is_system_admin=user.is_system_admin, must_change_password=user.must_change_password)
    auth = AuthorizationService(db, principal)
    return {file_id for file_id in ids if auth.can_access_resource(workspace, "file", file_id, "read")}


def show(db, workspace_id: str, session_id: str, actor_id: str, arguments: dict, *, message_id: str) -> tuple[dict, dict]:
    from app.services.native_widgets import describe

    try:
        card = CardInput.model_validate(arguments)
    except ValidationError as exc:
        raise AppError(422, "invalid_card", "卡片定义、字段或默认值无效。") from exc
    data = card.model_dump(mode="json", exclude_none=True, exclude={"resume_goal", "goal_id", "file_ids", "document_job_id"})
    if card.document_job_id:
        job = db.scalar(select(DocumentJob).where(DocumentJob.workspace_id == workspace_id, DocumentJob.id == card.document_job_id))
        if not job or not readable_file_ids(db, workspace_id, actor_id, [job.file_id]):
            raise AppError(404, "card_task_missing", "未找到可访问的文档任务。")
        data["document_job_id"] = job.id
    elif card.kind == "progress" or card.resume_goal:
        goal = db.scalar(select(ChatGoalRun).where(ChatGoalRun.workspace_id == workspace_id, ChatGoalRun.session_id == session_id))
        if not goal or goal.status == "cleared" or card.goal_id not in {None, goal.id}:
            raise AppError(404, "card_goal_missing", "此会话没有匹配的任务。")
        if card.resume_goal:
            from app.services.chat_goals import round_submission

            submission = round_submission(db, goal)
            # A pause drains the current round. Persist its review gate before
            # the worker parks the task so resume still requires approval.
            if (goal.actor_id != actor_id or goal.status not in {"running", "pausing"}
                    or submission is None or submission.assistant_message_id != message_id):
                raise AppError(409, "card_goal_not_ready", "当前任务不能等待卡片操作后续跑。")
        data["goal_id"] = goal.id
        if card.resume_goal:
            data["goal_job_id"] = goal.job_id
    if card.kind == "media":
        if len(readable_file_ids(db, workspace_id, actor_id, card.file_ids)) != len(card.file_ids):
            raise AppError(404, "card_file_missing", "卡片引用了不可访问的文件。")
        files = {row.id: row for row in db.scalars(select(FileRecord).where(
            FileRecord.workspace_id == workspace_id, FileRecord.id.in_(card.file_ids),
            FileRecord.lifecycle_status == "active", FileRecord.storage_status == "stored",
        ))}
        data["items"] = []
        for file_id in card.file_ids:
            file = files.get(file_id)
            kind = next((kind for kind, types in MEDIA_TYPES.items() if file and file.mime_type in types), None)
            if kind is None:
                raise AppError(422, "unsupported_card_media", "卡片引用了不存在或不支持的媒体。")
            data["items"].append({"file_id": file_id, "kind": kind})
    return {"shown": True, "kind": card.kind, "waiting_for_user": card.resume_goal}, {
        "native_widget": describe(f"card.{card.kind}", "snapshot" if card.kind == "media" else "live", resource=data),
    }


def external_result(name: str, result: dict, *, session_id: str | None = None) -> dict:
    if name != "get_weather":
        raise AppError(422, "unsupported_external_service_card", "不支持该外部服务卡片。")
    from app.services.native_widgets import describe
    from app.services.weather_contract import normalize_weather_result

    snapshot = {key: result[key] for key in ("provider", "fetched_at")}
    location = result.get("location", {})
    weather_data = normalize_weather_result(result)
    snapshot.update(
        kind="weather",
        location=weather_data.city,
        region=weather_data.region,
        country_code=weather_data.country_code,
        location_source=location.get("source") if isinstance(location, dict) else weather_data.location_source,
        timezone=result.get("timezone"),
        current=result.get("current", {}),
        daily=result.get("daily", {}),
        current_units=result.get("current_units", {}),
        daily_units=result.get("daily_units", {}),
        weather_data=weather_data.model_dump(mode="json"),
    )
    resource = {"session_id": session_id} if session_id else None
    return describe("card.service", "snapshot", snapshot=snapshot, resource=resource)


def validated_result(definition: dict, action: CardAction) -> dict:
    fields = {f.key: f for f in map(CardField.model_validate, definition.get("fields", []))}
    kind = definition.get("kind")
    if action.action not in ({"submit"} if kind == "form" else {"approve", "edit", "reject"}):
        raise AppError(422, "invalid_card_action", "此卡片不支持该操作。")
    if set(action.values) - fields.keys() or action.action == "reject" and action.values:
        raise AppError(422, "invalid_card_values", "提交包含未声明的字段。")
    if action.action == "edit" and not (action.values or action.note.strip()):
        raise AppError(422, "invalid_card_values", "请填写修改内容。")
    if action.action == "submit" and action.note:
        raise AppError(422, "invalid_card_values", "表单不接受额外备注。")
    values = {}
    for key, field in fields.items():
        if action.action == "reject":
            break
        try:
            values[key] = field.check(action.values.get(key, field.default), required=True)
        except ValueError as exc:
            raise AppError(422, "invalid_card_field", f"{field.label}：{exc}") from exc
    response = {"action": action.action, "values": values, "note": action.note.strip()}
    if len(json.dumps(response, ensure_ascii=False).encode()) > 12000:
        raise AppError(422, "card_values_too_large", "提交内容超出大小限制。")
    return response
