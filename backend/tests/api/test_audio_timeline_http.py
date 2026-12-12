from __future__ import annotations

from sqlalchemy import select


def test_optional_provider_timeline_roundtrips_without_changing_legacy_rows(client, register_user, auth_headers):
    from app.core.database import SessionLocal
    from app.domain.models import AudioTranscription, User
    from app.providers.ports.transcription import TranscriptionResult, TranscriptionSegment, transcription_timeline_trace

    token, workspace, username, _ = register_user("audio_timeline")
    headers = auth_headers(token, workspace)
    uploaded = client.post("/api/v1/files", headers=headers, files={"file": ("fixture.wav", b"fixture-audio", "audio/wav")})
    assert uploaded.status_code == 201, uploaded.text
    file_id = uploaded.json()["id"]
    trace = transcription_timeline_trace(TranscriptionResult("A timed sentence.", duration_seconds=5, segments=(TranscriptionSegment(0.5, 2.2, "A timed sentence."),)))
    with SessionLocal() as db:
        owner = db.scalar(select(User.id).where(User.username == username))
        assert owner
        for suffix, provider_trace in [("timed", trace), ("legacy", {"usage": {"seconds": 5}})]:
            db.add(AudioTranscription(
                id=f"fixture-{suffix}", workspace_id=workspace, file_id=file_id,
                provider_id="fixture-provider", model_id="fixture-model", language="en", status="completed",
                transcript="A timed sentence.", duration_seconds=5, provider_trace=provider_trace,
                idempotency_key_hash=suffix * 8, request_hash="r" * 64, created_by=owner,
            ))
        db.commit()
    response = client.get(f"/api/v1/files/{file_id}/transcriptions", headers=headers)
    assert response.status_code == 200, response.text
    rows = {row["id"]: row for row in response.json()}
    assert rows["fixture-timed"]["provider_trace"] == trace
    assert rows["fixture-legacy"]["provider_trace"] == {"usage": {"seconds": 5}}
    assert rows["fixture-legacy"]["transcript"] == "A timed sentence."
    other_token, other_workspace, _, _ = register_user("audio_scope")
    denied = client.get(f"/api/v1/files/{file_id}/transcriptions", headers=auth_headers(other_token, other_workspace))
    assert denied.status_code == 404
