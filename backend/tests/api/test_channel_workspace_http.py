from app.core.database import SessionLocal
from app.domain.models import ChatSession
from app.domain.models import Message
from app.prompts.channel_ui import channel_ui_context


def test_ledger_persists_exact_money_and_retries_without_duplicates(client, register_user, auth_headers):
    token, ws, *_ = register_user('channelbook')
    h = auth_headers(token, ws)
    url = '/api/v1/im/hub/workbench/ledger'
    entry = {'request_id': 'card:one', 'amount': '18.20', 'category': '学习', 'note': '书', 'date': '2026-12-21', 'kind': 'expense'}
    first = client.put(url, headers=h, json=entry)
    assert first.status_code == 200, first.text
    assert first.json()['amount'] == '18.20'
    again = client.put(url, headers=h, json=entry)
    assert again.json() == first.json()
    assert client.put(url, headers=h, json={**entry, 'amount': '18.2'}).json() == first.json()
    assert len(client.get(url, headers=h).json()['entries']) == 1
    assert client.put(url, headers=h, json={**entry, 'amount': '19.20'}).status_code == 409
    other_token, other_ws, *_ = register_user('channelbookpeer')
    assert client.get(url, headers=auth_headers(other_token, other_ws)).json()['entries'] == []
    assert client.delete(url + '/' + first.json()['id'], headers=auth_headers(other_token, other_ws)).status_code == 404
    assert client.delete(url + '/' + first.json()['id'], headers=h).status_code == 200
    assert client.get(url, headers=h).json()['entries'] == []


def test_ledger_validates_amount_date_category_and_auth(client, register_user, auth_headers):
    token, ws, *_ = register_user('channelvalidation')
    h = auth_headers(token, ws)
    url = '/api/v1/im/hub/workbench/ledger'
    entry = {'request_id': 'x', 'amount': '10.50', 'category': '餐饮', 'date': '2026-12-21'}
    for extra in [{'amount': '0'}, {'amount': '-2'}, {'amount': '1.001'}, {'amount': 'NaN'}, {'date': '2026-99-99'}, {'kind': 'unknown'}, {'category': '  '}]:
        assert client.put(url, headers=h, json={**entry, **extra}).status_code == 422
    assert client.get(url).status_code in (401, 422)
    assert client.put(url, json=entry).status_code in (401, 422)


def test_companion_session_is_durable_independent_and_prompt_is_scoped(client, register_user, auth_headers):
    token, ws, *_ = register_user('channelcompanion')
    h = auth_headers(token, ws)
    url = '/api/v1/im/hub/workbench/assistant'
    first = client.post(url, headers=h)
    assert first.status_code == 200, first.text
    assert client.post(url, headers=h).json() == first.json()
    with SessionLocal() as db:
        session = db.get(ChatSession, first.json()['session_id'])
        assert session.workspace_id == ws
        assert session.title == '小愣'
        assert '你是小愣' in channel_ui_context(session)
        assert '小愣' not in channel_ui_context(ChatSession(context_capsule={}), web_channel=True)
        assert session.context_capsule['channel_workspace'] is True
        assert 'ledger.save' in channel_ui_context(session)
        assert '<card' in channel_ui_context(session)
        assert not channel_ui_context(ChatSession(context_capsule={}, title='普通对话'))
    peer, peer_ws, *_ = register_user('channelcompanionpeer')
    assert client.post(url, headers=auth_headers(peer, peer_ws)).json() != first.json()
    assert client.post(url).status_code in (401, 422)


def test_companion_keeps_history_and_custom_session_title(client, register_user, auth_headers):
    token, ws, *_ = register_user('channelrename')
    headers = auth_headers(token, ws)
    url = '/api/v1/im/hub/workbench/assistant'
    original = client.post(url, headers=headers).json()
    session_id = original['session_id']
    with SessionLocal() as db:
        db.get(ChatSession, session_id).title = 'Muse · 渠道助手'
        message = Message(workspace_id=ws, session_id=session_id, role='user', content='上次的学习计划')
        db.add(message)
        db.commit()
        message_id = message.id
    assert client.post(url, headers=headers).json() == original
    with SessionLocal() as db:
        session = db.get(ChatSession, session_id)
        assert session.title == '小愣'
        assert db.get(Message, message_id).session_id == session.id
        session.title = '复习日记'
        db.commit()
    assert client.post(url, headers=headers).json() == original
    with SessionLocal() as db:
        assert db.get(ChatSession, session_id).title == '复习日记'


def test_card_drafts_are_versioned_and_submissions_cannot_be_reopened(client, register_user, auth_headers):
    token, ws, *_ = register_user('channelcards')
    headers = auth_headers(token, ws)
    session_id = client.post('/api/v1/im/hub/workbench/assistant', headers=headers).json()['session_id']
    with SessionLocal() as db:
        message = Message(workspace_id=ws, session_id=session_id, role='assistant', content='<card title="测试"/>')
        db.add(message)
        db.commit()
        message_id = message.id
    url = '/api/v1/im/hub/workbench/cards/' + message_id + '/part-0'
    assert client.get(url, headers=headers).json() == {'version': 0, 'records': {}}
    draft = {'expected_version': 0, 'records': {'0': {'status': 'open', 'values': {'note': '草稿'}}}}
    assert client.put(url, headers=headers, json=draft).json()['version'] == 1
    assert client.get(url, headers=headers).json()['records']['0']['values']['note'] == '草稿'
    assert client.put(url, headers=headers, json={**draft, 'records': {'0': {'status': 'open', 'values': {'note': '过时'}}}}).status_code == 409
    done = {'expected_version': 1, 'records': {'0': {'status': 'done', 'values': {'note': '已确认'}, 'result': {'action': {'action': 'continue'}, 'values': {'note': '已确认'}}}}}
    assert client.put(url, headers=headers, json=done).json()['version'] == 2
    assert client.put(url, headers=headers, json=done).json()['version'] == 2
    assert client.put(url, headers=headers, json={**draft, 'expected_version': 2}).status_code == 409
    peer, other_ws, *_ = register_user('channelcardspeer')
    assert client.get(url, headers=auth_headers(peer, other_ws)).status_code == 404
    assert client.put(url, headers=headers, json={'expected_version': 2, 'records': {'0': 5}}).status_code == 422


def test_card_im_fallback_is_readable_and_does_not_change_plain_text():
    from app.prompts.channel_ui import channel_card_plaintext

    assert channel_card_plaintext('普通回复，含 **重点**。') == '普通回复，含 **重点**。'
    fallback = channel_card_plaintext('开始<card title="预算"><stat label="本月支出" value="¥ 18.20"/><input name="amount"/><button primary submit>提交</button></card>结束')
    assert '预算' in fallback and '本月支出 · ¥ 18.20' in fallback
    assert '请在 LearnGraph 渠道页填写卡片并确认' in fallback
    assert '<card' not in fallback and '<input' not in fallback


def test_ledger_context_never_leaks_to_regular_chat(client, register_user, auth_headers):
    token, ws, *_ = register_user('channelcontext')
    headers = auth_headers(token, ws)
    client.put('/api/v1/im/hub/workbench/ledger', headers=headers, json={'request_id': 'context', 'amount': '12.30', 'kind': 'expense', 'date': '2026-12-21', 'category': '学习', 'note': 'scope-check'})
    session_id = client.post('/api/v1/im/hub/workbench/assistant', headers=headers).json()['session_id']
    with SessionLocal() as db:
        companion = db.get(ChatSession, session_id)
        assert 'scope-check' in channel_ui_context(companion, db=db)
        assert '12.30' in channel_ui_context(companion, db=db)
        regular = ChatSession(title='普通对话', workspace_id=ws, context_capsule={})
        assert channel_ui_context(regular, db=db) == ''
