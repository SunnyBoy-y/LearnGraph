from copy import deepcopy

from app.providers.model_directory import apply_catalogue_refresh, reconcile_directory


def test_empty_discovery_does_not_retire_pinned_or_custom_models():
    caps = {
        "manual_model_ids": ["manual"], "remote_model_ids": ["custom"],
        "models": {"custom": {"capability_source": "user_declared"}}, "default_model": "custom",
    }
    before = deepcopy(caps)
    assert reconcile_directory(caps, []) == []
    assert caps == before


def test_directory_filters_implicit_duplicates_and_keeps_user_choices():
    caps = {
        "hidden_model_ids": ["hidden"], "manual_model_ids": ["pinned"],
        "remote_model_ids": ["existing", "pinned"], "discovered_model_ids": ["existing"],
        "model_states": {"existing": False, "pinned": True}, "models": {"pinned": {}},
    }
    ids, known, states, added = apply_catalogue_refresh(
        caps, ["existing", " first ", "hidden", "first", "second"], mark_new_models=True,
    )
    assert ids == caps["discovered_model_ids"] == ["existing", "first", "second"]
    assert caps["discovered_model_count"] == 3
    assert known == ["existing", "first", "second", "pinned"]
    assert states == {"existing": False, "first": False, "second": False, "pinned": True}
    assert added == caps["new_model_ids"] == ["first", "second"]
    caps["model_states"]["first"] = True
    _, _, states, added = apply_catalogue_refresh(caps, ids, mark_new_models=False)
    assert states["first"] is True
    assert added == ["second"]


def test_reappearing_models_restore_manual_overrides_but_not_stale_catalogue_values():
    custom = {"capability_source": "user_declared", "context_limit_tokens": 50000}
    caps = {
        "remote_model_ids": ["custom", "official"], "default_vision_model_id": "custom",
        "models": {"custom": custom, "official": {"capability_source": "official_catalog"}},
    }
    reconcile_directory(caps, ["other"])
    assert caps["retired_model_overrides"] == {"custom": custom}
    assert "default_vision_model_id" not in caps
    reconcile_directory(caps, ["custom", "official", "other"])
    assert caps["models"] == {"custom": custom}
    assert caps["retired_model_overrides"] == {}
    assert caps["retired_model_ids"] == []


def test_route_revision_changes_only_when_the_saved_route_changes():
    caps = {"copilot_endpoints": {"a": "chat"}, "connection_revision": "old"}
    reconcile_directory(caps, {"a": "chat"})
    assert caps["connection_revision"] == "old"
    reconcile_directory(caps, {"a": "responses"})
    revision = caps["connection_revision"]
    assert revision != "old"
    reconcile_directory(caps, {"a": "responses"})
    assert caps["connection_revision"] == revision
