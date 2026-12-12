from types import SimpleNamespace

import pytest

from app.core.errors import AppError
from app.services.chat import ChatService


def _goal_service(goal=None, *, unavailable=False):
    service = ChatService.__new__(ChatService)
    service.workspace_id = "workspace"
    service._durable_goal_round = True
    service.turn_origin = {"kind": "goal_continuation", "goal_id": "current-goal", "round": 2}
    service._observed_sandbox_paths = lambda *args: []

    def read(*args, **kwargs):
        if unavailable:
            raise RuntimeError("Database read unavailable")
        return goal

    service.db = SimpleNamespace(scalar=read)
    return service


def test_durable_goal_cannot_drop_its_scope_after_a_failed_state_read():
    service = _goal_service(unavailable=True)
    with pytest.raises(AppError) as error:
        service._rehydration_note_for_session("session")
    assert error.value.code == "chat_goal_context_unavailable"


@pytest.mark.parametrize("goal", [None, SimpleNamespace(id="current-goal", status="cleared"),
                                  SimpleNamespace(id="another-goal", status="running", objective="Another objective")])
def test_durable_goal_cannot_rehydrate_a_missing_or_different_objective(goal):
    service = _goal_service(goal)
    with pytest.raises(AppError) as error:
        service._rehydration_note_for_session("session")
    assert error.value.code == "chat_goal_context_changed"


def test_current_goal_is_restored_whole_and_optional_context_stays_best_effort(monkeypatch):
    monkeypatch.setattr("app.services.chat.goal_input_snapshot", lambda *args: {"messages": [], "fingerprint": "fixture"})
    objective = "Inspect. " + "a" * 1600 + " Do not publish without approval."
    service = _goal_service(SimpleNamespace(id="current-goal", status="running", objective=objective,
                                             summary="Prior progress", rounds_used=1))
    assert objective in service._rehydration_note_for_session("session")
    optional = _goal_service(unavailable=True)
    optional._durable_goal_round = False
    assert optional._rehydration_note_for_session("session") == ""
    with pytest.raises(AppError) as error:
        optional._rehydration_note_for_session("session", strict=True)
    assert error.value.code == "chat_goal_context_unavailable"


def test_unavailable_supplements_cannot_be_silently_dropped(monkeypatch):
    service = _goal_service(SimpleNamespace(id="current-goal", status="running", objective="Original scope"))

    def unavailable(*args):
        raise AppError(503, "chat_goal_inputs_unavailable", "Unavailable source")

    monkeypatch.setattr("app.services.chat.goal_input_snapshot", unavailable)
    with pytest.raises(AppError) as error:
        service._rehydration_note_for_session("session")
    assert error.value.code == "chat_goal_inputs_unavailable"
