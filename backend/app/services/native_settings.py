"""Allowlisted settings for native controls; message descriptors contain no live state."""
from dataclasses import dataclass
import re
from typing import Any
from urllib.parse import quote

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select, update

from app.core.errors import AppError
from app.domain import settings as keys
from app.domain.models import BudgetPolicy, ProviderConfig, Workspace, WorkspaceSetting
from app.domain.schemas.management import BudgetPolicyUpdateRequest, SettingUpdateRequest
from app.providers.catalog import provider_type_spec
from app.services.billing import BillingService
from app.services.management import SettingsService


HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
DEFAULT_CUSTOM_COLOR = "#2563eb"
COLOR_THEME_OPTIONS = (
    ("mono", "石墨"),
    ("forest", "松绿"),
    ("ocean", "海蓝"),
    ("violet", "鸢紫"),
    ("amber", "琥珀"),
    ("rose", "蔷薇"),
    ("custom", "自定义"),
)


@dataclass(frozen=True)
class Control:
    label: str
    category: str
    component: str
    storage_key: str
    field: str
    default: Any
    options: tuple[tuple[Any, str], ...] = ()
    apply_mode: str = "immediate"
    risk: str = "low"
    keywords: tuple[str, ...] = ()

    def accepts(self, value: Any) -> bool:
        if self.component == "switch":
            return type(value) is bool
        if self.component == "color_theme_picker" and isinstance(value, str) and HEX_COLOR_RE.fullmatch(value):
            return True
        return any(type(value) is type(option) and value == option for option, _ in self.options)


FUNCTIONAL_CONTROLS = {
    "vision": "视觉默认模型",
    "transcription": "语音转写默认模型",
    "realtime_transcription": "实时语音识别默认模型",
    "image_generation": "图像生成默认模型",
    "search": "默认搜索服务",
    "fetch": "默认网页抓取服务",
}

CONTROLS = {
    "appearance.theme": Control("界面主题", "外观与主题", "theme_picker", "ui.preferences", "theme", "light",
                                (("light", "明亮"), ("dark", "深色"), ("system", "跟随系统")),
                                keywords=("显示模式", "明暗", "深色", "明亮", "亮色", "配色", "dark", "light", "mode")),
    "appearance.color_theme": Control("主题配色", "外观与主题", "color_theme_picker", "ui.preferences", "colorTheme", "mono",
                                      COLOR_THEME_OPTIONS,
                                      keywords=("主题色", "颜色", "配色", "自定义颜色", "color", "palette", "accent", "custom")),
    "chat.default_response_mode": Control("默认对话模式", "对话体验", "radio", keys.CHAT_DEFAULT_RESPONSE_MODE_SETTING_KEY,
                                          "response_mode", "agentic", (("fast", "快速"), ("thinking", "深度思考"), ("agentic", "Agent"))),
    "chat.context_usage": Control("显示上下文用量", "对话体验", "switch", keys.CHAT_CONTEXT_USAGE_SETTING_KEY, "enabled", True),
    "chat.suggested_prompts": Control("推荐追问", "对话体验", "switch", keys.CHAT_SUGGESTED_PROMPTS_SETTING_KEY, "enabled", True),
    "chat.dictation_cleanup": Control("语音听写自动润色", "对话体验", "switch", keys.CHAT_DICTATION_CLEANUP_SETTING_KEY, "enabled", False),
    "chat.response_style.verbosity": Control("回答详细度", "对话体验", "select", keys.CHAT_RESPONSE_STYLE_SETTING_KEY,
                                             "verbosity", 0, ((-2, "极简"), (-1, "简洁"), (0, "默认"), (1, "详细"), (2, "非常详细"))),
    "models.default_chat": Control("工作区默认对话模型", "模型与服务", "model_picker", keys.FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY,
                                   "chat", "", apply_mode="manual", risk="medium"),
    **{f"models.default_{capability}": Control(label, "功能默认模型", "model_picker", keys.FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY,
                                               capability, "", apply_mode="manual", risk="medium")
       for capability, label in FUNCTIONAL_CONTROLS.items()},
    "usage.daily_budget": Control("每日费用上限（CNY / 天）", "预算与用量", "number_input", "", "", None,
                                  apply_mode="manual", risk="medium"),
}


SETTING_STORAGE_KEYS = frozenset(entry.storage_key for entry in CONTROLS.values() if entry.storage_key)


def lock_workspace_settings(db, workspace_id: str) -> None:
    # UPDATE serializes writers on both SQLite and row-locking databases.
    db.execute(update(Workspace).where(Workspace.id == workspace_id).values(id=Workspace.id, updated_at=Workspace.updated_at))


class Search(BaseModel):
    model_config = ConfigDict(extra="forbid")
    query: str = Field(default="", max_length=120)


class Read(BaseModel):
    model_config = ConfigDict(extra="forbid")
    keys: list[str] = Field(min_length=1, max_length=16)


class Present(BaseModel):
    model_config = ConfigDict(extra="forbid")
    keys: list[str] = Field(default_factory=list, max_length=16)
    suggested_values: dict[str, Any] = Field(default_factory=dict, max_length=16)


class Apply(BaseModel):
    model_config = ConfigDict(extra="forbid")
    value: Any
    revision: str = Field(max_length=120)


TOOLS = {
    "settings_search": (Search, "Find native workspace settings by key, label or category. Omit query to list supported settings."),
    "settings_read": (Read, "Read the current values of registered native workspace settings. Does not modify anything."),
    "settings_present": (Present, "For requests to change a setting, show matching native settings controls and let the user apply the change. Suggested values do not apply automatically. Omit keys to show the settings navigator when asked what can be changed."),
}


def tool_definitions() -> list[dict]:
    return [{"type": "function", "function": {"name": name, "description": description, "parameters": schema.model_json_schema()}}
            for name, (schema, description) in TOOLS.items()]


class NativeSettings:
    def __init__(self, db, workspace_id: str, actor_id: str, can_manage: bool):
        self.db = db
        self.workspace_id = workspace_id
        self.can_manage = can_manage
        self.service = SettingsService(db, workspace_id, actor_id)

    def _row(self, key: str):
        return self.db.scalar(select(WorkspaceSetting).where(WorkspaceSetting.workspace_id == self.workspace_id,
                                                             WorkspaceSetting.key == key).execution_options(populate_existing=True))

    @staticmethod
    def _revision(row) -> str:
        return f"{row.id}:{row.updated_at.isoformat()}" if row is not None else "missing"

    @staticmethod
    def _definition(key: str, entry: Control) -> dict:
        return {"key": key, "label": entry.label, "category": entry.category, "component": entry.component,
                "scope": "workspace", "apply_mode": entry.apply_mode, "risk": entry.risk,
                "options": [{"value": value, "label": label} for value, label in entry.options]}

    def search(self, query: str) -> list[dict]:
        query = query.strip().casefold()
        return [self._definition(key, entry) for key, entry in CONTROLS.items()
                if any(query in text.casefold() for text in (key, entry.label, entry.category, *entry.keywords))]

    @staticmethod
    def _model_value(value: Any) -> str:
        if not isinstance(value, dict) or not value.get("provider_id") or not value.get("model_id"):
            return ""
        return "|".join(quote(str(value[key]), safe="") for key in ("provider_id", "model_id"))

    def _enabled_providers(self) -> list[ProviderConfig]:
        return list(
            self.db.scalars(
                select(ProviderConfig)
                .where(
                    ProviderConfig.workspace_id == self.workspace_id,
                    ProviderConfig.enabled.is_(True),
                )
                .order_by(ProviderConfig.display_name, ProviderConfig.id)
            ).all()
        )

    def _models(
        self,
        capability: str,
        *,
        providers: list[ProviderConfig] | None = None,
    ) -> dict[str, tuple[str, dict | None]]:
        result: dict[str, tuple[str, dict | None]] = {"": ("自动选择", None)}
        role = {"chat": "model", "realtime_transcription": "transcription"}.get(capability, capability)
        default_field = {
            "chat": "default_model", "vision": "default_vision_model_id",
            "transcription": "default_transcription_model_id", "realtime_transcription": "default_realtime_transcription_model_id",
            "image_generation": "default_image_generation_model_id",
        }.get(capability)
        if providers is None:
            providers = self._enabled_providers()
        for provider in providers:
            caps = provider.capabilities or {}
            spec = provider_type_spec(provider.provider_type)
            if (caps.get("provider_role") or (spec.role if spec else None)) != role:
                continue
            if capability in {"search", "fetch"}:
                # These adapters route on the provider only; the setting schema still requires a pair.
                target = {"provider_id": provider.id, "model_id": "default"}
                result[self._model_value(target)] = (provider.display_name, target)
                continue
            models = caps.get("models") or {}
            states = caps.get("model_states") or {}
            ids = [*caps.get("discovered_model_ids", []), *models, caps.get(default_field), caps.get("default_model")]
            if capability == "realtime_transcription":
                from app.providers.factory import DEFAULT_DASHSCOPE_REALTIME_ASR_MODEL, _is_dashscope_provider_row

                if not provider.base_url or not _is_dashscope_provider_row(provider):
                    continue
                ids = [DEFAULT_DASHSCOPE_REALTIME_ASR_MODEL]
            for model in dict.fromkeys(item for item in ids if isinstance(item, str) and item):
                if states.get(model) is False or model in (caps.get("hidden_model_ids") or []):
                    continue
                if capability == "chat" and (models.get(model) or {}).get("supports_text_output") is False:
                    continue
                target = {"provider_id": provider.id, "model_id": model}
                result[self._model_value(target)] = (f"{provider.display_name} · {model}", target)
        return result

    def _budget(self):
        return self.db.scalar(select(BudgetPolicy).where(
            BudgetPolicy.workspace_id == self.workspace_id, BudgetPolicy.currency == "CNY",
            BudgetPolicy.period == "calendar_day_utc", BudgetPolicy.provider_id == "*",
            BudgetPolicy.model_id == "*", BudgetPolicy.feature == "*",
        ).execution_options(populate_existing=True))

    def read(self, requested: list[str], *, include_models: bool = True) -> list[dict]:
        keys = list(dict.fromkeys(requested or CONTROLS))
        entries = [CONTROLS.get(key) for key in keys]
        storage_keys = list(
            dict.fromkeys(
                entry.storage_key
                for entry in entries
                if entry is not None and entry.component != "number_input"
            )
        )
        rows_by_key: dict[str, WorkspaceSetting] = {}
        if storage_keys:
            rows = self.db.scalars(
                select(WorkspaceSetting)
                .where(
                    WorkspaceSetting.workspace_id == self.workspace_id,
                    WorkspaceSetting.key.in_(storage_keys),
                )
                .execution_options(populate_existing=True)
            ).all()
            rows_by_key = {row.key: row for row in rows}
        providers: list[ProviderConfig] | None = None
        if include_models and any(
            entry is not None and entry.component == "model_picker" for entry in entries
        ):
            providers = self._enabled_providers()

        result = []
        for key, entry in zip(keys, entries):
            if entry is None:
                result.append({"key": key, "available": False})
                continue
            metadata = self._definition(key, entry)
            if entry.component == "number_input":
                row = self._budget()
                metadata["budget_disabled"] = row is not None and not row.enabled
                raw = row.hard_limit if row is not None else None
            else:
                row = rows_by_key.get(entry.storage_key)
                raw = row.value.get(entry.field) if row is not None and isinstance(row.value, dict) else None
                if entry.component == "model_picker":
                    raw = self._model_value({**raw, "model_id": "default"} if entry.field in {"search", "fetch"} and isinstance(raw, dict) else raw)
                    if include_models:
                        metadata["options"] = [
                            {"value": value, "label": label}
                            for value, (label, _) in self._models(entry.field, providers=providers).items()
                        ]
                elif entry.component == "color_theme_picker":
                    if not any(type(raw) is type(option) and raw == option for option, _ in entry.options):
                        raw = entry.default
                    raw_custom = row.value.get("customColor") if row is not None and isinstance(row.value, dict) else None
                    metadata["custom_color"] = raw_custom.lower() if isinstance(raw_custom, str) and HEX_COLOR_RE.fullmatch(raw_custom) else DEFAULT_CUSTOM_COLOR
                elif not entry.accepts(raw):
                    raw = entry.default
            result.append({**metadata, "available": True, "editable": self.can_manage,
                           "value": raw, "revision": self._revision(row)})
        return result

    def run_tool(self, name: str, arguments: dict) -> tuple[dict, dict]:
        try:
            payload = TOOLS[name][0].model_validate(arguments)
        except ValidationError as exc:
            raise AppError(422, "invalid_settings_arguments", "Invalid native settings arguments") from exc
        if isinstance(payload, Search):
            return {"controls": self.search(payload.query)}, {}
        if isinstance(payload, Read):
            return {"controls": self.read(payload.keys)}, {}
        if any(key not in CONTROLS for key in payload.keys):
            raise AppError(422, "unknown_native_setting", "Use settings_search to find supported settings")
        from app.services.native_widgets import describe

        selection = list(dict.fromkeys(payload.keys))
        suggestions = {}
        for key, value in payload.suggested_values.items():
            if key in selection and CONTROLS[key].accepts(value):
                if CONTROLS[key].component == "color_theme_picker" and isinstance(value, str) and HEX_COLOR_RE.fullmatch(value):
                    suggestions[key] = value.lower()
                else:
                    suggestions[key] = value
        widget = describe("native_settings", "live", resource={"keys": selection, "suggested_values": suggestions})
        return {"shown": True, "keys": selection, "changes_applied": False}, {"native_widget": widget}

    def apply(self, key: str, payload: Apply):
        if not self.can_manage:
            raise AppError(403, "permission_denied", "Workspace management permission is required")
        entry = CONTROLS.get(key)
        if entry is None:
            raise AppError(404, "unknown_native_setting", "This setting is not available in native controls")
        if not entry.accepts(payload.value) and entry.component not in {"model_picker", "number_input"}:
            raise AppError(422, "invalid_setting_value", "Unsupported value for this setting")
        lock_workspace_settings(self.db, self.workspace_id)
        row = self._budget() if entry.component == "number_input" else self._row(entry.storage_key)
        if self._revision(row) != payload.revision:
            raise AppError(409, "setting_revision_conflict", "设置已在其他位置修改，请查看最新设置后重试")
        if entry.component == "number_input":
            if not isinstance(payload.value, str) or len(payload.value) > 40:
                raise AppError(422, "invalid_setting_value", "请输入有效金额")
            try:
                budget = BudgetPolicyUpdateRequest(name=row.name if row else "每日费用上限", currency="CNY",
                                                    hard_limit=payload.value, soft_limit=row.soft_limit if row else None,
                                                    enabled=True)
            except ValidationError as exc:
                raise AppError(422, "invalid_setting_value", "金额无效，或低于现有预算提醒阈值") from exc
            billing = BillingService(self.db, self.workspace_id, self.service.actor_id)
            if row:
                billing.update_budget_policy(row.id, **budget.model_dump())
            else:
                billing.create_budget_policy(period="calendar_day_utc", **budget.model_dump())
            return None
        baseline = row.value if row is not None else self.service.SETTING_CATALOG[entry.storage_key]["default"]
        value = dict(baseline) if isinstance(baseline, dict) else {}
        if entry.component == "model_picker":
            models = self._models(entry.field)
            if not isinstance(payload.value, str) or payload.value not in models:
                raise AppError(422, "invalid_setting_value", "模型不可用，请重新选择")
            target = models[payload.value][1]
            if target is None:
                value.pop(entry.field, None)
            else:
                value[entry.field] = target
        elif entry.component == "color_theme_picker":
            if isinstance(payload.value, str) and HEX_COLOR_RE.fullmatch(payload.value):
                value["colorTheme"] = "custom"
                value["customColor"] = payload.value.lower()
            else:
                value["colorTheme"] = payload.value
                if payload.value == "custom":
                    existing_custom = value.get("customColor")
                    if not isinstance(existing_custom, str) or not HEX_COLOR_RE.fullmatch(existing_custom):
                        value["customColor"] = DEFAULT_CUSTOM_COLOR
        else:
            value[entry.field] = payload.value
        return self.service.update(entry.storage_key, SettingUpdateRequest(value=value))
