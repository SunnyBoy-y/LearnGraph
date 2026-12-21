import base64
import io
import json
import zipfile
from xml.etree import ElementTree as ET
from types import SimpleNamespace

import pytest
from PIL import Image
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.errors import AppError
from app.domain.models import NoteSuggestion, StudyNote
from app.services.agent_runtime import AgentToolRuntime
from app.services.study_note_export import export_study_note, sanitize_export_filename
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


def test_export_study_note_pdf_and_docx():
    fitz = pytest.importorskip('fitz')
    img_buf = io.BytesIO()
    Image.new('RGB', (40, 20), '#2563eb').save(img_buf, 'PNG')
    png_bytes = img_buf.getvalue()

    note = StudyNote(
        id='export-1',
        workspace_id='w',
        owner_id='u',
        title='微积分/极限: 学习笔记',
        blocks=[
            {'id': 'h1', 'type': 'heading', 'props': {'level': 2}, 'content': [{'type': 'text', 'text': '核心概念', 'styles': {}}]},
            {'id': 'p1', 'type': 'paragraph', 'content': [
                {'type': 'text', 'text': '连续性与', 'styles': {'bold': True}},
                {'type': 'link', 'href': 'https://example.org', 'content': [{'type': 'text', 'text': '参考链接', 'styles': {}}]},
            ]},
            {'id': 'li1', 'type': 'bulletListItem', 'content': [{'type': 'text', 'text': '要点一', 'styles': {}}]},
            {'id': 'tbl1', 'type': 'table', 'content': {'type': 'tableContent', 'rows': [
                {'cells': [[{'type': 'text', 'text': '定理', 'styles': {}}], [{'type': 'text', 'text': '说明', 'styles': {}}]]},
            ]}},
            {'id': 'img1', 'type': 'image', 'props': {'url': 'lg-file:f1', 'caption': '示意图'}},
            {'id': 'draw1', 'type': 'drawing', 'props': {'ink': json.dumps([
                {'color': '#202733', 'points': [[10, 10], [80, 40]]},
            ])}},
            {'id': 'file1', 'type': 'file', 'props': {'name': '讲义.pdf', 'url': 'lg-file:f2'}},
        ],
    )

    def resolve_file(file_id: str):
        if file_id == 'f1':
            return png_bytes, 'image/png', 'diagram.png'
        return None

    pdf_bytes, pdf_mime, pdf_name = export_study_note(note, 'pdf', resolve_file=resolve_file)
    assert pdf_mime == 'application/pdf'
    assert pdf_name == '微积分_极限_ 学习笔记.pdf'
    assert pdf_bytes.startswith(b'%PDF-')
    pdf_doc = fitz.open(stream=pdf_bytes, filetype='pdf')
    pdf_text = ''.join(page.get_text() for page in pdf_doc)
    assert '核心概念' in pdf_text
    assert '连续性与' in pdf_text
    assert '讲义.pdf' in pdf_text

    docx_bytes, docx_mime, docx_name = export_study_note(note, 'docx', resolve_file=resolve_file)
    assert docx_mime == 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    assert docx_name == '微积分_极限_ 学习笔记.docx'
    with zipfile.ZipFile(io.BytesIO(docx_bytes)) as zf:
        names = set(zf.namelist())
        assert {'[Content_Types].xml', 'word/document.xml', 'word/styles.xml', 'word/numbering.xml', 'word/_rels/document.xml.rels'}.issubset(names)
        assert any(name.startswith('word/media/image') and name.endswith('.png') for name in names)
        root = ET.fromstring(zf.read('word/document.xml'))
        doc_text = ''.join(root.itertext())
        assert '微积分/极限: 学习笔记' in doc_text
        assert '核心概念' in doc_text
        assert '连续性与' in doc_text
        assert '参考链接' in doc_text
        assert '讲义.pdf' in doc_text

    assert sanitize_export_filename('', 'pdf') == '学习笔记.pdf'
