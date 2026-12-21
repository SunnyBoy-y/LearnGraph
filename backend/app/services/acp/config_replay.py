from __future__ import annotations

import logging
from typing import Any

from acp.exceptions import RequestError

from app.services.acp.transport import ACPTransportError

logger = logging.getLogger(__name__)


def _dump_options(raw_options: Any) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for item in raw_options or []:
        if hasattr(item, "model_dump"):
            result.append(item.model_dump(by_alias=True, exclude_none=True))
        elif isinstance(item, dict):
            result.append(dict(item))
    return result


def _allowed_option_values(option: dict[str, Any]) -> set[str] | None:
    raw = option.get("options")
    if not isinstance(raw, list) or not raw:
        return None
    allowed: set[str] = set()
    for item in raw:
        if isinstance(item, dict) and item.get("value") is not None:
            allowed.add(str(item["value"]))
        elif isinstance(item, dict) and isinstance(item.get("options"), list):
            for nested in item["options"]:
                if isinstance(nested, dict) and nested.get("value") is not None:
                    allowed.add(str(nested["value"]))
    return allowed or None


async def replay_saved_session_config(
    *,
    conn: Any,
    ext_sid: str,
    saved_mode: str | None,
    saved_config_options: list[dict[str, Any]],
    current_mode: str | None,
    current_modes: dict[str, Any],
    current_config_options: list[dict[str, Any]],
) -> tuple[str | None, list[dict[str, Any]]]:
    """Replay previously saved ACP mode/config options onto a newly attached session.

    Returns the effective ``(current_mode, config_options)`` after best-effort replay.
    """
    effective_mode = current_mode
    effective_options = list(current_config_options)
    if not saved_mode and not saved_config_options:
        return effective_mode, effective_options

    saved_by_id: dict[str, str] = {}
    for opt in saved_config_options:
        if not isinstance(opt, dict):
            continue
        cid = opt.get("id")
        val = opt.get("currentValue")
        if cid is not None and val is not None and str(cid) and str(val):
            saved_by_id[str(cid)] = str(val)

    replayed_mode_via_option = False
    for opt in list(effective_options):
        if not isinstance(opt, dict):
            continue
        cid = str(opt.get("id") or "")
        if not cid or cid not in saved_by_id:
            continue
        target_val = saved_by_id[cid]
        cur_val = str(opt.get("currentValue") or "")
        if target_val == cur_val:
            if cid == "mode":
                replayed_mode_via_option = True
            continue
        allowed = _allowed_option_values(opt)
        if allowed is not None and target_val not in allowed:
            logger.debug(
                "Skipping ACP config replay for %s=%s (not in allowed options)",
                cid,
                target_val,
            )
            continue
        try:
            res = await conn.connection.set_config_option(
                config_id=cid,
                session_id=ext_sid,
                value=target_val,
            )
            dumped = _dump_options(getattr(res, "config_options", None))
            if dumped:
                effective_options = dumped
            else:
                effective_options = [
                    {**item, "currentValue": target_val}
                    if isinstance(item, dict) and str(item.get("id") or "") == cid
                    else item
                    for item in effective_options
                ]
            if cid == "mode":
                effective_mode = target_val
                replayed_mode_via_option = True
        except (ACPTransportError, RequestError, ConnectionError, TimeoutError) as exc:
            logger.warning("Failed to replay ACP config option %s=%s: %s", cid, target_val, exc)

    if not replayed_mode_via_option and saved_mode and saved_mode != effective_mode:
        available_modes = current_modes.get("availableModes") if isinstance(current_modes, dict) else None
        allowed_modes = (
            {str(m.get("id")) for m in available_modes if isinstance(m, dict) and m.get("id")}
            if isinstance(available_modes, list)
            else None
        )
        if allowed_modes is None or saved_mode in allowed_modes:
            try:
                await conn.connection.set_session_mode(session_id=ext_sid, mode_id=saved_mode)
                effective_mode = saved_mode
            except (ACPTransportError, RequestError, ConnectionError, TimeoutError) as exc:
                logger.warning("Failed to replay ACP mode %s: %s", saved_mode, exc)

    buf = conn.meta_buffers.setdefault(ext_sid, {})
    if effective_options:
        buf["config_options"] = effective_options
    if effective_mode:
        buf["current_mode"] = effective_mode

    return effective_mode, effective_options
