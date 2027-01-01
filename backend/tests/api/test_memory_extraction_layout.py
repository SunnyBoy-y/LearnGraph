"""Cursor selection must precede payload resolution on the fixed SQLite layout."""
from uuid import uuid4

from app.core.database import SessionLocal
from app.domain.models import MemoryExtractionState, Message, utc_now
from app.services.memory_enhancement import _new_messages_since


def test_extraction_seeks_before_resolving_sharded_bodies(client, register_user, auth_headers):
    token, workspace, *_ = register_user("cursor")
    response = client.post("/api/v1/sessions", headers=auth_headers(token,workspace), json={"title":"cursor"})
    assert response.status_code == 201
    session, at = response.json()["id"], utc_now()
    keys = sorted(str(uuid4()) for _ in range(243))
    with SessionLocal() as db:
        db.add_all(Message(id=key, workspace_id=workspace, session_id=session, role="user", status="completed",
            created_at=at, content=f"cursor-body-{i}", provider_trace={"voice_final":i != 161})
            for i,key in enumerate(keys))
        db.commit()
    state = MemoryExtractionState(workspace_id=workspace, session_id=session, last_message_id=keys[159], last_message_at=at)
    with SessionLocal() as db:
        connection = db.connection()
        raw = connection.connection.driver_connection
        original, reads = connection.info["lg_store"].read, []

        def capture(key):
            result = original(key)
            if isinstance(result, str) and result.startswith("cursor-body-"):
                reads.append(int(result.split("-")[-1]))
            return result

        raw.create_function("lg_value", 1, capture)
        try:
            pending = _new_messages_since(db, workspace, session, state)
            assert [item.id for item in pending] == [keys[160], *keys[162:241]]
            assert sorted(reads) == list(range(160, 241))
            state.last_message_id = keys[240]
            reads.clear()
            assert [item.id for item in _new_messages_since(db, workspace, session, state)] == keys[241:]
            assert sorted(reads) == [241, 242]
            state.last_message_id = keys[-1]
            reads.clear()
            assert not _new_messages_since(db, workspace, session, state) and not reads
        finally:
            raw.create_function("lg_value", 1, original)
