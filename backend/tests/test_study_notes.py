import base64
import json
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.errors import AppError
from app.domain.models import NoteSuggestion, StudyNote
from app.services.agent_runtime import AgentToolRuntime
from app.services.study_notes import Notes


@pytest.fixture
def notes():
    engine = create_engine('sqlite://')
    StudyNote.__table__.create(engine)
    NoteSuggestion.__table__.create(engine)
    with Session(engine) as db:
        db.add(StudyNote(id='n', workspace_id='w', owner_id='u', blocks=[
            {'id': 'p', 'type': 'paragraph', 'content': [
                {'type': 'text', 'text': 'aBC', 'styles': {'bold': True}},
                {'type': 'link', 'href': 'https://example.org', 'content': [
                    {'type': 'text', 'text': 'De', 'styles': {}},
                ]},
            ]},
            {'id': 'b', 'type': 'drawing', 'props': {'ink': json.dumps([
                {'color': '#202733', 'points': [[100, 20], [70, 50]]},
            ])}},
        ]))
        db.commit()
        yield Notes(db, 'w', 'u')


def test_owner_workspace_and_conflict(notes):
    for workspace, user in [('other', 'u'), ('w', 'other')]:
        other = Notes(notes.db, workspace, user)
        assert other.index() == []
        with pytest.raises(AppError):
            other.get('n')
    notes.write('n', 1, title='saved')
    notes.db.commit()
    with pytest.raises(AppError):
        notes.write('n', 1, title='stale')
    assert notes.get('n').title == 'saved'


def test_agent_read_and_review(notes):
    runtime = AgentToolRuntime(workspace_id='w', actor_id='u', search_provider=None,
                               extensions=SimpleNamespace(db=notes.db), sandbox=None,
                               sandbox_authorized=False, settings=get_settings())

    def call(name, **kwargs):
        output, meta, _ = runtime.execute({'function': {'name': name, 'arguments': json.dumps(kwargs)}},
                                          allowed_domains=[], chat_session_id='chat', model_supports_image_input=True)
        assert meta['status'] == 'completed', output
        return json.loads(output), meta['model_image_parts']

    assert call('list_study_notes')[0]['notes'][0]['id'] == 'n'
    result, images = call('read_study_note', note_id='n')
    assert result['blocks'][0]['text'] == 'aBCDe'
    assert base64.b64decode(images[0]['image_url'].split(',')[1]).startswith(b'\x89PNG')
    args = dict(note_id='n', block_id='p', original='BCD', comment='check')
    rejected, _ = call('suggest_study_note', **args, replacement='other')
    notes.review('n', rejected['suggestion_id'], 1, False)
    accepted, _ = call('suggest_study_note', **args, replacement='X')
    assert call('read_study_note', note_id='n')[0]['blocks'][0]['text'] == 'aBCDe'
    assert notes.index()[0]['pending'] == 1
    note = notes.review('n', accepted['suggestion_id'], 1, True)
    runs = note.blocks[0]['content']
    assert runs[1]['text'] == 'X' and runs[1]['styles']['bold']
    assert runs[2]['content'][0]['text'] == 'e'
    assert notes.index()[0]['pending'] == 0
    with pytest.raises(AppError):
        notes.review('n', accepted['suggestion_id'], 1, True)
    highlight, _ = call('suggest_study_note', note_id='n', block_id='p', original='X', comment='important')
    note = notes.review('n', highlight['suggestion_id'], 2, True)
    assert note.blocks[0]['content'][1]['styles']['backgroundColor'] == 'yellow'
