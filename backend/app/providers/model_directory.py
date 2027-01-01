"""Reconcile an upstream model directory with workspace pins, overrides and enablement."""

from uuid import uuid4


def apply_catalogue_refresh(
    capabilities: dict, discovered: list[str] | dict[str, str], *, mark_new_models: bool,
) -> tuple[list[str], list[str], dict[str, bool], list[str]]:
    """Apply a user-visible refresh, counting only visible, deduplicated models.

    Connectivity probes instead retain the provider's raw count. Compute the
    diff before replacing the old directory so existing opt-outs survive.
    """
    ids = reconcile_directory(capabilities, discovered)
    known = known_model_ids(capabilities, ids)
    states, added = merge_discovered_model_states(capabilities, ids, mark_new_models=mark_new_models)
    capabilities["discovered_model_ids"] = list(ids)
    capabilities["discovered_model_count"] = len(ids)
    capabilities["model_states"] = states
    set_new_model_ids(capabilities, added)
    return ids, known, states, added


def reconcile_directory(capabilities: dict, discovered: list[str] | dict[str, str]) -> list[str]:
    """Keep local pins separate from a successful, nonempty vendor snapshot."""
    if isinstance(discovered, dict):
        previous_routes = capabilities.get("copilot_endpoints") or {}
        if any(previous_routes.get(key, "chat") != route for key, route in discovered.items()):
            capabilities["connection_revision"] = uuid4().hex
        capabilities["copilot_endpoints"] = discovered
    hidden = set(capabilities.get("hidden_model_ids") or [])
    ids = list(dict.fromkeys(item.strip() for item in discovered if item.strip() and item.strip() not in hidden))
    if not discovered:
        # An empty response is not enough evidence to discard saved overrides.
        return []
    models = dict(capabilities.get("models") or {})
    previous = set(capabilities.get("remote_model_ids") or [])
    pins = set(capabilities.get("manual_model_ids") or [])
    retired = (set(capabilities.get("retired_model_ids") or []) | previous) - set(ids) - pins
    archived = dict(capabilities.get("retired_model_overrides") or {})
    for key in retired:
        saved = models.pop(key, None)
        if saved and saved.get("capability_source") != "official_catalog":
            archived[key] = saved
    for key in ids:
        if key in archived:
            models.setdefault(key, archived.pop(key))
    capabilities.update(models=models, remote_model_ids=ids, retired_model_ids=sorted(retired),
                        retired_model_overrides=archived)
    for field in ("default_model", "default_embedding_model_id", "default_vision_model_id",
                  "default_image_generation_model_id"):
        if capabilities.get(field) in retired:
            capabilities.pop(field)
    return ids


def known_model_ids(capabilities: dict, discovered: list[str]) -> list[str]:
    """Every model id a workspace may toggle or configure.

    The discovery snapshot is authoritative for what the vendor reported,
    but workspaces also pin models manually through a catalog-defaults sync
    (``capabilities.models`` keys) or a typed default model.  Those must
    stay toggleable even though the vendor never listed them.
    """
    snapshot_keys = [
        str(item).strip()
        for item in (dict(capabilities.get("models") or {}))
        if str(item).strip()
    ]
    default_id = str(capabilities.get("default_model") or "").strip()
    return [
        item
        for item in dict.fromkeys([*discovered, default_id, *snapshot_keys])
        if item
    ]


def merge_discovered_model_states(
    capabilities: dict, model_ids: list[str], *, mark_new_models: bool,
) -> tuple[dict[str, bool], list[str]]:
    previous_discovered = [
        str(item).strip() for item in capabilities.get("discovered_model_ids") or [] if str(item).strip()
    ]
    previous_states = {
        str(key).strip(): value is not False
        for key, value in dict(capabilities.get("model_states") or {}).items()
        if str(key).strip()
    }
    previous_models = dict(capabilities.get("models") or {})
    previous_known = set(known_model_ids(capabilities, previous_discovered)) | set(previous_states.keys())
    had_prior_catalog = bool(previous_discovered or previous_states or previous_models)
    known_ids = known_model_ids(capabilities, model_ids)
    known_set = set(known_ids)
    newly_discovered = (
        [model_id for model_id in model_ids if model_id not in previous_known]
        if mark_new_models and had_prior_catalog else []
    )
    states: dict[str, bool] = {}
    for model_id in known_ids:
        if model_id in previous_states:
            states[model_id] = previous_states[model_id]
        elif model_id in previous_known:
            states[model_id] = True
        else:
            states[model_id] = False
    existing_new_ids = [
        str(item).strip() for item in capabilities.get("new_model_ids") or [] if str(item).strip()
    ]
    surviving_new = [
        model_id for model_id in existing_new_ids
        if model_id in known_set and not states.get(model_id, False)
    ]
    new_model_ids = list(dict.fromkeys([*newly_discovered, *surviving_new])) if mark_new_models else surviving_new
    return states, new_model_ids


def set_new_model_ids(capabilities: dict, new_model_ids: list[str]) -> None:
    cleaned = list(dict.fromkeys(str(item).strip() for item in new_model_ids if str(item).strip()))
    if cleaned:
        capabilities["new_model_ids"] = cleaned
    else:
        capabilities.pop("new_model_ids", None)
