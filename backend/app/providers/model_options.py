from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Any, Literal
from urllib.parse import urlsplit

from app.providers.model_catalog import (
    UNKNOWN_MODEL_CONTEXT_TOKENS,
    unified_model_defaults,
)
from app.providers.qwen_catalog import (
    PROTOCOL_FAMILY_DASHSCOPE,
    strip_dashscope_private_capabilities,
)
from app.providers.request_budget import request_byte_limit


ThinkingMode = Literal["off", "low", "medium", "high", "xhigh", "max"]
SearchRoute = Literal["disabled", "model_native", "external", "local", "auto"]
ImageInputMode = Literal["native", "external_vision", "auto"]

THINKING_MODES: tuple[ThinkingMode, ...] = ("off", "low", "medium", "high", "xhigh", "max")
SEARCH_ROUTES: tuple[SearchRoute, ...] = (
    "disabled",
    "model_native",
    "external",
    "local",
    "auto",
)
IMAGE_INPUT_MODES: tuple[ImageInputMode, ...] = ("native", "external_vision", "auto")

# Some effort protocols expose an explicit "none" tier; preserve it. A null
# off mapping is not evidence that an arbitrary relay accepts a private boolean
# switch. Only a verified DashScope protocol may use this automatic fallback;
# other endpoints must declare their wire mapping explicitly.
DISABLE_THINKING_PARAMETER = "enable_thinking"

# 能力未知（不在目录里、也没有用户声明）时的默认输出上限。旧的 4096 是保守值，
# 但长结构化输出（教学包的试卷/教材）在 4096 上必被截断，而截断只会表现为
# "结构化生成失败"，与真实原因完全不符 —— 所以默认值取一个够用的量级，再由
# clamp_max_output_tokens 按模型真实上下文窗口收敛，避免向更小的模型乱报上限。
DEFAULT_MAX_OUTPUT_TOKENS = 142_000
# 输出上限之外至少要给输入留出的空间。chat 侧还要再从剩余里扣 4,096 估算输入预算，
# 所以这里必须留够，否则"抬高默认输出上限"会顺手把对话的输入预算压到 8000 地板。
MIN_INPUT_HEADROOM_TOKENS = 12_288


def runtime_context_limits(effective: dict[str, Any], *, default_window: int) -> tuple[int, int]:
    """Keep the physical window for the catalogue and the capped one for the adapter."""
    window = int(effective.get("context_window_tokens") or default_window)
    limit = int(effective.get("context_limit_tokens") or window)
    return window, min(window, max(1, limit))


def chat_adapter_capabilities(effective: dict[str, Any], *, connection_revision: str) -> dict[str, Any]:
    """Project a model snapshot without changing the shared catalogue or vision defaults."""
    window, limit = runtime_context_limits(effective, default_window=256_000)
    output = int(effective.get("max_output_tokens") or DEFAULT_MAX_OUTPUT_TOKENS)
    image_mode = effective.get("image_input_mode") or "auto"
    if image_mode not in {"native", "external_vision", "auto"}:
        image_mode = "auto"
    return {
        **effective,
        "connection_revision": connection_revision,
        "supports_image_input": effective.get("supports_image_input") is True,
        "supports_video_input": effective.get("supports_video_input") is True,
        "image_input_mode": image_mode,
        "context_window_tokens": window,
        "context_limit_tokens": limit,
        # Chat recomputes its headroom after assembling the prompt. Independent
        # structured generators need a conservative cap before they start.
        "chat_max_output_tokens": output,
        "max_request_bytes": request_byte_limit(effective),
        "max_output_tokens": clamp_max_output_tokens(output, limit),
    }


def clamp_max_output_tokens(max_output_tokens: int, context_window_tokens: int) -> int:
    """Bound a declared output cap by what the model's context window can hold.

    A cap larger than the window is not a bigger budget — upstreams reject it
    outright (400) or silently leave nothing for the prompt. Raising the
    *unknown-model default* therefore has to come with this clamp, or models with
    a small window would start failing requests they used to serve.

    The reserved headroom is ``max(12_288, window / 4)``: input and output share
    one window, and the smaller the window the less of it can be promised to the
    output side. For the windows that matter here it is a no-op — 200k keeps
    142k, 256k keeps 142k, 1M keeps the vendor figure — while a 32k model is
    capped to ~20k instead of being handed a 142k promise it cannot honour.
    """

    declared = max(1, int(max_output_tokens or 0))
    window = int(context_window_tokens or 0)
    if window <= 0:
        return min(declared, 1_000_000)
    headroom = max(min(MIN_INPUT_HEADROOM_TOKENS, window // 2), window // 4)
    return min(declared, max(1, window - headroom), 1_000_000)


class ModelCapabilityError(ValueError):
    """The requested call mode is not supported by the selected model snapshot."""


@dataclass(frozen=True, slots=True)
class ModelCallOptions:
    thinking_mode: ThinkingMode
    actual_reasoning_effort: str | int | bool | None
    reasoning_parameter: str
    search_route: SearchRoute
    native_web_search: bool
    provider_options: dict[str, Any]

    def trace(self) -> dict[str, Any]:
        return {
            "thinking_mode": self.thinking_mode,
            "actual_reasoning_effort": self.actual_reasoning_effort,
            "reasoning_parameter": self.reasoning_parameter,
            "search_route": self.search_route,
            "native_web_search": self.native_web_search,
            "provider_options": dict(self.provider_options),
        }


def _model_capabilities(capabilities: dict[str, Any], model_id: str) -> dict[str, Any]:
    # The Provider's persisted protocol family decides whether DashScope-private
    # catalogue claims may be granted.  Missing family (legacy rows) defaults to
    # the safe side: no private claims, exactly like a plain relay.
    dashscope_hosted = capabilities.get("protocol_family") == PROTOCOL_FAMILY_DASHSCOPE
    merged = unified_model_defaults(
        model_id,
        provider_type=str(capabilities.get("provider_family") or ""),
        dashscope_hosted=dashscope_hosted,
    )
    merged.setdefault("hosted_web_search", True)
    merged.setdefault("default_search_route", "auto")
    merged.setdefault("image_input_mode", "auto")
    merged.setdefault("chat_compaction_ratio", 0.9)
    merged.setdefault("agent_compaction_ratio", 0.9)
    catalog_thinking = {key: merged[key] for key in (
        "reasoning_efforts", "thinking_mapping", "default_thinking_mode", "thinking_required",
        "reasoning_parameter", "thinking_mapping_version", "legacy_thinking_mapping", "reasoning_controls",
    ) if key in merged}
    # A per-model result must not embed the entire workspace directory.
    directory_keys = {
        "models", "model_states", "manual_model_ids", "remote_model_ids",
        "discovered_model_ids", "new_model_ids", "hidden_model_ids",
        "retired_model_ids", "retired_model_overrides", "copilot_endpoints",
    }
    merged.update((key, value) for key, value in capabilities.items() if key not in directory_keys)
    if capabilities.get("capability_source") == "official_catalog":
        merged.update(catalog_thinking)
    # Older Codex discovery rows cached hosted_web_search=false even though
    # search is provided by the authenticated transport. Refresh catalog
    # defaults without overriding explicit group/per-model user settings below.
    if (
        capabilities.get("provider_family") == "codex_chatgpt"
        and capabilities.get("capability_source", "official_catalog") == "official_catalog"
    ):
        defaults = unified_model_defaults(model_id, provider_type="codex_chatgpt")
        if defaults.get("hosted_web_search") is True:
            merged["hosted_web_search"] = True
    # An unknown model does not acquire native tiers from its name. Explicit
    # provider, group and per-model declarations are still applied and retained.
    if merged.get("models_dev_known") is False and not capabilities.get("reasoning_efforts"):
        merged.update(reasoning_efforts=[], thinking_mapping={"off": None},
                      default_thinking_mode="off", thinking_required=False)
    configured_models = capabilities.get("models")
    selected = configured_models.get(model_id) if isinstance(configured_models, dict) else None
    if isinstance(selected, dict) and isinstance(selected.get("override_fields"), list):
        keys = set(selected["override_fields"]) | {"override_fields", "capability_source"}
        selected = {key: value for key, value in selected.items() if key in keys}
    # Discovery snapshots are defaults, not explicit user overrides. A group
    # template applies to them, while a model explicitly edited by the user wins.
    if isinstance(selected, dict):
        if selected.get("capability_source") == "official_catalog":
            # Official snapshots are cached defaults, not user declarations.
            # Refresh their derived fields on every channel, even background
            # tasks that never run model discovery after a catalogue upgrade.
            merged = {**selected, **merged}
        else:
            merged.update(selected)
            merged.pop("legacy_thinking_mapping", None)
    group = capabilities.get("model_defaults")
    if capabilities.get("model_defaults_enabled") is True and isinstance(group, dict):
        merged.update(group)
        if isinstance(selected, dict) and selected.get("capability_source") != "official_catalog":
            merged.update(selected)
    # Protocol identity cannot be changed by either an old group template or a
    # per-model snapshot; the factory derives it from the selected endpoint.
    for field in ("protocol_family", "provider_family"):
        if field in capabilities:
            merged[field] = capabilities[field]
    if capabilities.get("supports_agent_tools") is False:
        merged["supports_agent_tools"] = False
    from app.providers.thinking_metadata import automatic_thinking_metadata, THINKING_FIELDS
    previous = selected if isinstance(selected, dict) else capabilities
    # Only persisted automatic evidence can migrate a preference. A current
    # catalogue's inferred historical mapping is not proof of a past request.
    merged.pop("legacy_thinking_mapping", None)
    explicit_group = capabilities.get("model_defaults_enabled") is True and isinstance(group, dict) and any(key in group for key in THINKING_FIELDS)
    explicit_model = (isinstance(selected, dict) and selected.get("capability_source") != "official_catalog"
                      and any(key in selected for key in THINKING_FIELDS))
    if not explicit_group and not explicit_model:
        merged.update(automatic_thinking_metadata(merged, previous))
    return merged


def openai_chat_tool_policy(base_url: str | None, model_id: str) -> str | None:
    """Official Chat only. Private aliases and relays have independent contracts."""
    try:
        origin = urlsplit(base_url or '')
        if origin.scheme != 'https' or origin.hostname != 'api.openai.com' or origin.port not in (None, 443):
            return None
    except ValueError:
        return None
    model = re.sub(r'-\d{4}-\d{2}-\d{2}$', '', model_id.lower().removeprefix('openai/'))
    # Versions alone do not define the contract: 6 Sol and 6.1 Sol differ.
    if model in {
        'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.5', 'gpt-5.6',
        'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6-luna', 'gpt-6-sol',
    }:
        return 'no_reasoning'
    if model in {
        'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra',
    }:
        return 'responses_only'
    return None


def model_capabilities_for_model(
    capabilities: dict[str, Any], model_id: str, *, base_url: str | None = None,
) -> dict[str, Any]:
    """Return the effective, versioned capability snapshot for one model."""

    effective = _model_capabilities(capabilities, model_id)
    if effective.get('provider_family') == 'openai_compatible_chat':
        policy = openai_chat_tool_policy(base_url, model_id)
        if policy == 'responses_only':
            effective['supports_agent_tools'] = False
        if policy:
            effective['chat_tool_policy'] = policy
    return effective


def resolve_model_call_options(
    capabilities: dict[str, Any],
    model_id: str,
    *,
    thinking_mode: str | None = None,
    search_route: str | None = None,
    disable_thinking_fallback: bool = False,
    prefer_fast: bool = False,
) -> ModelCallOptions:
    resolved = _model_capabilities(capabilities, model_id)
    requested_thinking = thinking_mode or resolved.get("default_thinking_mode") or "off"
    if requested_thinking not in THINKING_MODES:
        raise ModelCapabilityError("Unsupported LearnGraph thinking mode")

    raw_efforts = resolved.get("reasoning_efforts") or []
    if not isinstance(raw_efforts, list) or any(not isinstance(item, str) for item in raw_efforts):
        raise ModelCapabilityError("Model reasoning_efforts must be an array of strings")
    efforts = {item.strip() for item in raw_efforts if item.strip()}
    raw_mapping = resolved.get("thinking_mapping") or {}
    if not isinstance(raw_mapping, dict):
        raise ModelCapabilityError("Model thinking_mapping must be an object")

    if requested_thinking != "off" and requested_thinking not in efforts:
        # Prefer the nearest lower tier, then the lowest offered tier, then
        # off. A provider capability gap must degrade instead of crashing a
        # durable voice task.
        supported = [mode for mode in THINKING_MODES if mode in efforts]
        requested_index = THINKING_MODES.index(requested_thinking)
        lower = [
            mode
            for mode in supported
            if THINKING_MODES.index(mode) <= requested_index
        ]
        requested_thinking = (
            lower[-1] if lower else supported[0] if supported else "off"
        )

    if prefer_fast and requested_thinking == "off" and resolved.get("thinking_required") is True:
        # Auxiliary tasks prefer a fast reply; unlike an explicit UI off choice,
        # they may use the lowest supported effort on a thinking-only model.
        requested_thinking = next((mode for mode in THINKING_MODES[1:] if mode in efforts), "off")

    if requested_thinking == "off":
        actual = raw_mapping.get("off")
        if actual is not None and not isinstance(actual, (str, int, bool)):
            raise ModelCapabilityError(
                "The off thinking mapping must be a string, integer, boolean, or null"
            )
        if resolved.get("thinking_required") is True:
            raise ModelCapabilityError(
                "The selected model only supports thinking mode; fast mode is unavailable"
            )
    else:
        if requested_thinking not in efforts:
            raise ModelCapabilityError(
                f"The selected model does not support thinking mode '{requested_thinking}'"
            )
        actual = raw_mapping.get(requested_thinking, requested_thinking)
        if not isinstance(actual, (str, int, bool)) or (
            isinstance(actual, str) and not actual.strip()
        ):
            raise ModelCapabilityError("The selected thinking mode has no valid provider mapping")
        if isinstance(actual, str):
            actual = actual.strip()

    parameter = str(resolved.get("reasoning_parameter") or "reasoning_effort").strip()
    if parameter not in {
        "reasoning_effort",
        "reasoning.effort",
        "enable_thinking",
        "thinking_budget",
        "thinking",
    }:
        raise ModelCapabilityError("Unsupported reasoning parameter mapping")
    if parameter in {"reasoning_effort", "reasoning.effort"} and actual is not None and not isinstance(actual, str):
        raise ModelCapabilityError("Reasoning effort mappings must resolve to a string, not a boolean or token budget")
    provider_options: dict[str, Any] = {}
    if parameter == "enable_thinking":
        if requested_thinking != "off" and requested_thinking not in efforts:
            # Provider/model snapshots differ in which reasoning tiers they
            # expose. Prefer the closest lower tier, then the lowest offered
            # tier, and finally off so a background task never dies merely
            # because the UI request asked for a stronger mode than the model
            # declares.
            supported = [mode for mode in THINKING_MODES if mode in efforts]
            requested_index = THINKING_MODES.index(requested_thinking)
            lower = [
                mode
                for mode in supported
                if THINKING_MODES.index(mode) <= requested_index
            ]
            requested_thinking = (
                lower[-1] if lower else supported[0] if supported else "off"
            )


        if requested_thinking == "off":
            provider_options["enable_thinking"] = False
        elif isinstance(actual, bool):
            provider_options["enable_thinking"] = actual
        elif isinstance(actual, str) and actual.casefold() in {"true", "false"}:
            provider_options["enable_thinking"] = actual.casefold() == "true"
        else:
            raise ModelCapabilityError(
                "enable_thinking mappings must resolve to true or false"
            )
    elif parameter == "thinking_budget":
        provider_options["enable_thinking"] = requested_thinking != "off"
        if requested_thinking != "off":
            if not isinstance(actual, int) or isinstance(actual, bool) or actual < 1:
                raise ModelCapabilityError(
                    "The selected thinking mode has no valid positive token budget"
                )
            provider_options["thinking_budget"] = actual
    elif parameter == "thinking":
        if actual is not None:
            provider_options["thinking"] = actual
        elif requested_thinking == "off":
            provider_options["thinking"] = {"type": "disabled"}

    if (
        disable_thinking_fallback
        and resolved.get("protocol_family") == PROTOCOL_FAMILY_DASHSCOPE
        and requested_thinking == "off"
        and actual is None
        and parameter in {"reasoning_effort", "reasoning.effort", "thinking"}
    ):
        # ``off`` was requested and is inexpressible through the declared
        # parameter, so the request would otherwise carry no thinking field at
        # all and the upstream would keep its own default (thinking on). Batch
        # callers opt into this fallback so "fast mode" really means fast.
        if parameter == "thinking":
            provider_options["thinking"] = {"type": "disabled"}
        else:
            provider_options[DISABLE_THINKING_PARAMETER] = False

    requested_route = search_route or resolved.get("default_search_route") or "auto"
    if requested_route not in SEARCH_ROUTES:
        raise ModelCapabilityError("Unsupported search route")
    if requested_route == "auto":
        requested_route = (
            "model_native"
            if resolved.get("hosted_web_search") is True
            else "external"
        )
    native_web_search = requested_route == "model_native"
    if native_web_search and resolved.get("hosted_web_search") is not True:
        raise ModelCapabilityError(
            "The selected model has no verified hosted_web_search capability"
        )
    return ModelCallOptions(
        thinking_mode=requested_thinking,
        actual_reasoning_effort=actual,
        reasoning_parameter=parameter,
        search_route=requested_route,
        native_web_search=native_web_search,
        provider_options=provider_options,
    )


def _context_tokens(value: Any) -> int | None:
    """Parse a usable context value; provider ``0``/null means unknown."""
    if isinstance(value, bool):
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if 8_000 <= parsed <= 10_000_000 else None


def _normalize_context_tokens(
    payload: dict[str, Any],
) -> tuple[int, int, str]:
    provider_window = _context_tokens(payload.get("context_window_tokens"))
    declared_source = str(payload.get("context_window_source") or "").strip()
    catalog_window = _context_tokens(
        unified_model_defaults(
            str(payload.get("model_id") or ""),
            provider_type=str(payload.get("provider_family") or ""),
        ).get("context_window_tokens")
    )
    window = provider_window or catalog_window or UNKNOWN_MODEL_CONTEXT_TOKENS
    provider_limit = _context_tokens(payload.get("context_limit_tokens"))
    limit = min(provider_limit or window, window)
    source = (
        declared_source
        if provider_window and declared_source
        else "provider"
        if provider_window
        else "official_catalog"
        if catalog_window
        else "conservative_default"
    )
    return window, limit, source


def validate_model_capability_update(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate the user-confirmed portion of a per-model capability snapshot."""

    efforts = payload.get("reasoning_efforts", [])
    if not isinstance(efforts, list) or any(item not in THINKING_MODES[1:] for item in efforts):
        raise ModelCapabilityError("reasoning_efforts may only contain low/medium/high/xhigh/max")
    mapping = payload.get("thinking_mapping", {})
    if not isinstance(mapping, dict) or any(key not in THINKING_MODES for key in mapping):
        raise ModelCapabilityError("thinking_mapping contains an unknown LearnGraph mode")
    if any(
        value is not None
        and (
            not isinstance(value, (str, int, bool))
            or (isinstance(value, str) and not value.strip())
            or (isinstance(value, int) and not isinstance(value, bool) and value < 1)
        )
        for value in mapping.values()
    ):
        raise ModelCapabilityError(
            "thinking_mapping values must be strings, positive integers, booleans, or null"
        )
    default_mode = payload.get("default_thinking_mode", "off")
    if default_mode not in THINKING_MODES:
        raise ModelCapabilityError("default_thinking_mode is invalid")
    if default_mode != "off" and default_mode not in efforts:
        raise ModelCapabilityError("default_thinking_mode is not listed in reasoning_efforts")
    thinking_required = payload.get("thinking_required") is True
    if thinking_required and default_mode == "off":
        raise ModelCapabilityError(
            "thinking-only models require a non-off default_thinking_mode"
        )
    default_route = payload.get("default_search_route", "auto")
    if default_route not in SEARCH_ROUTES:
        raise ModelCapabilityError("default_search_route is invalid")
    if default_route == "model_native" and payload.get("hosted_web_search") is not True:
        raise ModelCapabilityError("model_native requires hosted_web_search=true")
    parameter = payload.get("reasoning_parameter", "reasoning_effort")
    if parameter not in {
        "reasoning_effort",
        "reasoning.effort",
        "enable_thinking",
        "thinking_budget",
        "thinking",
    }:
        raise ModelCapabilityError("reasoning_parameter is unsupported")
    image_input_mode = payload.get("image_input_mode", "auto")
    if image_input_mode not in IMAGE_INPUT_MODES:
        raise ModelCapabilityError(
            "image_input_mode must be native, external_vision, or auto"
        )
    supports_image_input = payload.get("supports_image_input") is True
    if image_input_mode == "native" and not supports_image_input:
        # Declaring native image transport without confirming image input is a
        # configuration error — callers would otherwise hit a hard 409 mid-turn.
        raise ModelCapabilityError(
            "image_input_mode=native requires supports_image_input=true"
        )
    max_output_tokens = int(payload.get("max_output_tokens") or DEFAULT_MAX_OUTPUT_TOKENS)
    context_window_tokens, context_limit_tokens, context_source = _normalize_context_tokens(
        payload
    )
    context_confidence = str(payload.get("context_window_confidence") or "").strip() or (
        "confirmed" if context_source in {"provider", "official_catalog"} else "unknown"
    )
    try:
        chat_compaction_ratio = float(payload.get("chat_compaction_ratio", 0.9))
        agent_compaction_ratio = float(payload.get("agent_compaction_ratio", 0.9))
    except (TypeError, ValueError) as exc:
        raise ModelCapabilityError("compaction ratios must be numeric") from exc
    if context_window_tokens < 8_000 or context_window_tokens > 10_000_000:
        raise ModelCapabilityError(
            "context_window_tokens must be between 8,000 and 10,000,000"
        )
    if context_limit_tokens < 8_000 or context_limit_tokens > context_window_tokens:
        raise ModelCapabilityError(
            "context_limit_tokens must be between 8,000 and context_window_tokens"
        )
    if max_output_tokens < 1 or max_output_tokens > 1_000_000:
        raise ModelCapabilityError(
            "max_output_tokens must be between 1 and 1,000,000"
        )
    if not 0.1 <= chat_compaction_ratio <= 1.0:
        raise ModelCapabilityError("chat_compaction_ratio must be between 0.1 and 1.0")
    if not 0.1 <= agent_compaction_ratio <= 1.0:
        raise ModelCapabilityError("agent_compaction_ratio must be between 0.1 and 1.0")
    return {
        "reasoning_efforts": list(dict.fromkeys(efforts)),
        "thinking_mapping": dict(mapping),
        "default_thinking_mode": default_mode,
        "reasoning_parameter": parameter,
        "thinking_required": thinking_required,
        "hosted_web_search": payload.get("hosted_web_search", True) is True,
        "hosted_web_fetch": payload.get("hosted_web_fetch") is True,
        "hosted_image_search": payload.get("hosted_image_search") is True,
        "default_search_route": default_route,
        "supports_image_input": supports_image_input,
        "supports_video_input": payload.get("supports_video_input") is True,
        "supports_audio_input": payload.get("supports_audio_input") is True,
        "supports_structured_output": payload.get("supports_structured_output") is True,
        "supports_agent_tools": payload.get("supports_agent_tools") is True,
        "image_input_mode": image_input_mode,
        "capability_source": payload.get("capability_source", "user_declared"),
        "context_window_tokens": context_window_tokens,
        "context_limit_tokens": context_limit_tokens,
        "context_window_source": context_source,
        "context_window_confidence": context_confidence,
        "max_output_tokens": max_output_tokens,
        "chat_compaction_ratio": chat_compaction_ratio,
        "agent_compaction_ratio": agent_compaction_ratio,
    }


# Mirrors the frontend's blank capability form: the baseline a catalog record
# is merged over so the persisted snapshot is always complete.
_CATALOG_BASE_CAPABILITIES: dict[str, Any] = {
    "reasoning_efforts": [],
    "thinking_mapping": {"off": None},
    "default_thinking_mode": "off",
    "reasoning_parameter": "reasoning_effort",
    "thinking_required": False,
    "hosted_web_search": True,
    "hosted_web_fetch": False,
    "hosted_image_search": False,
    "supports_image_input": False,
    "supports_video_input": False,
    "supports_structured_output": False,
    "supports_agent_tools": True,
    "image_input_mode": "auto",
    "default_search_route": "auto",
    "capability_source": "official_catalog",
    "context_window_tokens": UNKNOWN_MODEL_CONTEXT_TOKENS,
    "context_limit_tokens": 204_000,
    "context_window_source": "conservative_default",
    "context_window_confidence": "unknown",
    "max_output_tokens": DEFAULT_MAX_OUTPUT_TOKENS,
    "chat_compaction_ratio": 0.9,
    "agent_compaction_ratio": 0.9,
}


def catalog_capability_snapshot(
    model_id: str,
    *,
    provider_type: str | None = None,
    dashscope_hosted: bool | None = None,
) -> dict[str, Any]:
    """Official catalog defaults normalized into a savable capability snapshot.

    Catalog records are partial and occasionally self-inconsistent (for
    example a thinking-only model without a default mode); this repairs them
    so the result always passes ``validate_model_capability_update``.

    ``dashscope_hosted`` answers whether the endpoint actually speaks the
    DashScope wire dialect.  The reviewed Qwen catalogue describes the
    DashScope hosting (``enable_search``, ``enable_thinking``,
    ``preserve_thinking``); applying those claims to a third-party
    OpenAI-compatible relay by model name alone fabricates capabilities the
    relay rejects with ``UNKNOWN_FIELD``.  When the origin is not DashScope,
    the DashScope-only claims are forced off and the search route repair below
    falls back to ``auto``.
    """

    merged: dict[str, Any] = {
        **_CATALOG_BASE_CAPABILITIES,
        "thinking_mapping": dict(_CATALOG_BASE_CAPABILITIES["thinking_mapping"]),
        "reasoning_efforts": list(_CATALOG_BASE_CAPABILITIES["reasoning_efforts"]),
    }
    merged.update(
        unified_model_defaults(
            model_id,
            provider_type=provider_type,
            dashscope_hosted=bool(dashscope_hosted),
        )
    )
    # Unknown IDs remain editable, but are not advertised as confirmed effort
    # support. Users can opt in to any of the five tiers in advanced settings.
    if merged.get("models_dev_known") is False:
        merged.update(reasoning_efforts=[], thinking_mapping={"off": None},
                      default_thinking_mode="off", reasoning_parameter="reasoning_effort",
                      thinking_required=False)
    if dashscope_hosted is False:
        keep_hosted_web_search = merged.get("hosted_web_search")
        strip_dashscope_private_capabilities(merged)
        if keep_hosted_web_search is not None:
            merged["hosted_web_search"] = keep_hosted_web_search
    efforts = [
        item
        for item in (merged.get("reasoning_efforts") or [])
        if item in THINKING_MODES[1:]
    ]
    merged["reasoning_efforts"] = efforts
    raw_mapping = merged.get("thinking_mapping")
    merged["thinking_mapping"] = {
        key: value
        for key, value in (raw_mapping.items() if isinstance(raw_mapping, dict) else [])
        if key in THINKING_MODES
    }
    default_mode = merged.get("default_thinking_mode", "off")
    if default_mode != "off" and default_mode not in efforts:
        default_mode = "off"
    if default_mode == "off" and merged.get("thinking_required") is True:
        if efforts:
            default_mode = "medium" if "medium" in efforts else efforts[0]
        else:
            merged["thinking_required"] = False
    merged["default_thinking_mode"] = default_mode
    if (
        merged.get("default_search_route") == "model_native"
        and merged.get("hosted_web_search") is not True
    ):
        merged["default_search_route"] = "auto"
    if (
        merged.get("image_input_mode") == "native"
        and merged.get("supports_image_input") is not True
    ):
        merged["image_input_mode"] = "auto"
    merged["capability_source"] = "official_catalog"
    merged["model_id"] = model_id
    merged["provider_family"] = provider_type or ""
    window = int(merged.get("context_window_tokens") or UNKNOWN_MODEL_CONTEXT_TOKENS)
    limit = int(merged.get("context_limit_tokens") or window)
    merged["context_window_tokens"] = window
    merged["context_limit_tokens"] = min(limit, window)
    merged.setdefault("context_window_source", "official_catalog")
    merged.setdefault("context_window_confidence", "confirmed")
    output = int(merged.get("max_output_tokens") or DEFAULT_MAX_OUTPUT_TOKENS)
    merged["max_output_tokens"] = clamp_max_output_tokens(output, window)
    merged["chat_compaction_ratio"] = min(
        1.0, max(0.1, float(merged.get("chat_compaction_ratio", 0.9)))
    )
    merged["agent_compaction_ratio"] = min(
        1.0, max(0.1, float(merged.get("agent_compaction_ratio", 0.9)))
    )
    merged.pop("legacy_thinking_mapping", None)
    return merged


def resolve_image_input_mode(
    capabilities: dict[str, Any],
    model_id: str,
    *,
    vision_available: bool,
) -> ImageInputMode | None:
    """Decide how images attached to a chat turn should reach a model.

    Returns:
      - ``"native"``: send image parts on the primary model transport
      - ``"external_vision"``: describe images via a vision companion first
      - ``None``: no usable path (caller should raise a typed unavailable error)

    ``auto`` prefers a confirmed native capability, uses an enabled vision
    Provider for catalog-confirmed text-only models, and returns ``"native"``
    for unknown private models until a runtime observation proves otherwise.
    """

    resolved = _model_capabilities(capabilities, model_id)
    mode = resolved.get("image_input_mode") or "auto"
    if mode not in IMAGE_INPUT_MODES:
        mode = "auto"
    supports_native = resolved.get("supports_image_input") is True
    runtime_support = resolved.get("runtime_image_input_support")
    if mode == "native":
        return "native" if supports_native else None
    if mode == "external_vision":
        return "external_vision" if vision_available else None
    # auto
    if runtime_support is True or supports_native:
        return "native"
    if runtime_support is False:
        return "external_vision" if vision_available else None
    if resolved.get("models_dev_known") is not True:
        # No catalog declaration exists. Probe the selected model itself once;
        # ChatService persists the outcome and falls back to external vision on
        # a classified unsupported-image response.
        return "native"
    if vision_available:
        return "external_vision"
    return None
