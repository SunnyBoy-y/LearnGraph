"""Trusted native-widget descriptors. Tool arguments are never used as UI props."""
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict, ValidationError

from app.core.errors import AppError


@dataclass(frozen=True)
class Capability:
    title: str
    states: frozenset[str]
    actions: tuple[str, ...]


CAPABILITIES = {
    "card.form": Capability("表单", frozenset({"live"}), ("submit",)),
    "card.review": Capability("审核", frozenset({"live"}), ("approve", "edit", "reject")),
    "card.progress": Capability("任务进度", frozenset({"live"}), ()),
    "card.media": Capability("多媒体", frozenset({"snapshot"}), ()),
    "location.request": Capability("当前位置", frozenset({"live"}), ()),
    "card.service": Capability("外部服务", frozenset({"snapshot"}), ()),
    "native_settings": Capability("工作区设置", frozenset({"live"}), ("apply",)),
    "connector.manager": Capability("消息连接器", frozenset({"live", "snapshot"}), ("refresh", "connect", "reconnect", "configure")),
    "model.settings": Capability("对话模型设置", frozenset({"live"}), ("select_model", "select_reasoning")),
    "memory.diff": Capability("记忆变更", frozenset({"transaction"}), ("commit", "reject")),
    "memory.policy": Capability("记忆策略", frozenset({"live"}), ("apply",)),
    "models.functional_defaults": Capability("功能默认模型", frozenset({"live"}), ("apply",)),
    "provider.configuration": Capability("供应商与模型配置", frozenset({"live"}), ("configure",)),
    "billing.configuration": Capability("计费与告警", frozenset({"live"}), ("configure",)),
    "extensions.configuration": Capability("扩展配置", frozenset({"live"}), ("configure",)),
}
TOOL_NAME = "show_native_widget"


class ShowWidget(BaseModel):
    model_config = ConfigDict(extra="forbid")

    widget: Literal[
        "connector.manager", "model.settings", "memory.policy", "models.functional_defaults",
        "provider.configuration", "billing.configuration", "extensions.configuration",
    ]
    state_mode: Literal["live", "snapshot"] = "live"
    intent: Literal["enable", "disable", "configure"] | None = None


def tool_definition() -> dict:
    return {"type": "function", "function": {
        "name": TOOL_NAME,
        "description": (
            "Show an interactive LearnGraph control without changing anything. "
            "connector.manager manages WeChat/Feishu (live, or snapshot for status). "
            "model.settings changes the current chat model, mode and reasoning. "
            "memory.policy manages workspace and current-chat memory switches (not memory contents: use propose_memory_draft); "
            "pass intent='enable' or 'disable' for simple toggle requests, or 'configure' for full policy matrix. "
            "models.functional_defaults chooses default vision, transcription, image, search and fetch services. "
            "provider.configuration manages connections, model availability and capabilities. "
            "billing.configuration manages manual prices and email alerts. "
            "extensions.configuration manages plugins, Skill revisions, local scanning and trusted components. "
            "All configuration cards require live mode and the user applies changes."
        ),
        "parameters": ShowWidget.model_json_schema(),
    }}


def describe(widget: str, state_mode: str, *, draft_id: str | None = None, snapshot: dict | None = None, resource: dict | None = None) -> dict:
    capability = CAPABILITIES[widget]
    if state_mode not in capability.states:
        raise AppError(422, "invalid_widget_state", "Unsupported widget state mode")
    return {
        "widget": widget, "version": 1, "state_mode": state_mode,
        **({"resource": {"draft_id": draft_id}} if draft_id else {"resource": resource} if resource is not None else {}),
        **({"snapshot": snapshot} if snapshot is not None else {}),
    }


def show(db, settings, workspace_id: str, actor_id: str, arguments: dict, *, session_id: str | None = None) -> tuple[dict, dict]:
    try:
        payload = ShowWidget.model_validate(arguments)
    except ValidationError as exc:
        raise AppError(422, "invalid_widget_arguments", "Invalid native widget arguments") from exc
    summary = {"shown": True, "widget": payload.widget, "changes_applied": False}
    snapshot = None
    if payload.widget == "connector.manager":
        from app.api.routers.im import connector_widget_status

        snapshot = connector_widget_status(db, settings, workspace_id, actor_id)
        summary["connectors"] = snapshot
    resource = None
    if payload.widget == "memory.policy":
        if not session_id:
            raise AppError(422, "widget_session_required", "Memory policy requires a current conversation")
        resource = {"session_id": session_id}
        if payload.intent is not None:
            resource["intent"] = payload.intent
    if payload.widget == "models.functional_defaults":
        from app.services.native_settings import FUNCTIONAL_CONTROLS

        resource = {"keys": [f"models.default_{name}" for name in FUNCTIONAL_CONTROLS]}
    descriptor = describe(payload.widget, payload.state_mode, resource=resource,
                          snapshot=snapshot if payload.state_mode == "snapshot" else None)
    return summary, {"native_widget": descriptor}
