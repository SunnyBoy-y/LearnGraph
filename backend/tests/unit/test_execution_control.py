from types import SimpleNamespace as NS
import hashlib
import json
import pytest
from app.core.errors import AppError
from app.providers.ports.model import ProviderStreamEvent as Event
from app.services.execution_control import Control, check_digest, recent_paths, model_result
from app.services.tagged_output import answer_projection, route_tagged_output
from app.services.tool_results import ToolResultStore


@pytest.mark.parametrize('text,want', [
    ('甲<thinking>X<think>Y</think>Z</thinking>乙', '甲乙'),
    ('`<think>`<THINK>Y</THINK>ok', '`<think>`ok'),
    ('```\n<think>x</think>\n```', '```\n<think>x</think>\n```'),
    ('ok<think>unfinished', 'ok'), ('a < b', 'a < b'),
])
def test_stream(text,want):
    end = Event('completed')
    for width in range(1, len(text)+1):
        events = [Event('text_delta', content=text[i:i+width]) for i in range(0,len(text),width)]
        result = list(route_tagged_output([*events, end]))
        assert result[-1] is end
        assert ''.join(e.content for e in result[:-1]) == want


def test_projection():
    parts = [NS(part_type='text', status='completed', data={'kind':k}, content=c) for k,c in
             [('plan_narration','planning'), ('final_answer','answer'),('answer_continuation','!')]]
    assert answer_projection(parts,'stale') == 'answer!'
    assert answer_projection(parts[:1],'planning') == ''


def test_control():
    paths = ['project/index.html']
    c = Control('不要优化了，直接发我单文件，快点。',paths)
    assert c.mode == 'transform' and c.entry == paths[0]
    assert c.block('sandbox_write_file',{'path':'other.html'})
    assert c.block('sandbox_publish_file',{'path':'output.html'})
    c.observe('sandbox_read_file', {'path':paths[0]}, '{}', True)
    assert not c.block('sandbox_publish_file',{'path':'output.html'})
    assert Control('发我',paths).mode == 'deliver'
    assert not Control('重新做',paths).block('desktop_write_file',{'path':paths[0]})
    assert Control('先不要发我',paths).mode == 'normal'


def test_query():
    import sqlalchemy as sa
    from sqlalchemy.orm import Session
    with Session(sa.create_engine('sqlite://')) as db:
        for q in ['messages (id,workspace_id,session_id,role,version,created_at)',
                  'message_versions (id,message_id,workspace_id,version)',
                  'message_parts (message_version_id,workspace_id,ordinal,part_type,status,data)']:
            db.execute(sa.text('create table '+q))
        db.execute(sa.text("insert into messages values ('m','w','s','assistant',1,1), ('u','w','s','user',1,2)"))
        db.execute(sa.text("insert into message_versions values ('v','m','w',1)"))
        db.execute(sa.text("insert into message_parts values ('v','w',1,'tool_call','completed',:d)"),
                   {'d':json.dumps({'tool_name':'sandbox_write_file','input':{'path':'app/index.html'}})})
        assert recent_paths(db,'w','s','u') == ['app/index.html']
        assert not recent_paths(db,'w','other')


def test_loops():
    c = Control('')
    def observe(i, result):
        return c.observe('desktop_shell_exec',{'command':'x'*100+' '+str(i)},json.dumps({'output':result,'latency_ms':i}),True)
    warnings = [observe(i, 'same') for i in range(5)]
    assert not warnings[1] and 'Similar' in warnings[2] and 'Stop' in warnings[4]
    assert 'Stop' not in observe(6, 'different')


def test_binding():
    d = hashlib.sha256(b'entry').hexdigest()
    assert check_digest(b'entry',d)['delivery_match'] == 'matched'
    assert check_digest(b'other',None)['delivery_match'] == 'not_verified'
    with pytest.raises(AppError):
        check_digest(b'other',d)


@pytest.mark.parametrize('name,data,hint', [
    ('desktop_wait_commands', {'running_ids':['p'], 'timed_out':True}, 'running_ids'),
    ('desktop_apply_patch', {'error':'native_code_changed'}, 'desktop_read_file'),
    ('desktop_shell_exec', {'exit_code':1, 'output':'CommandNotFoundException'}, 'desktop_grep'),
    ('desktop_shell_exec', {'exit_code':1, 'output':'patch does not apply'}, 'desktop_apply_patch'),
    ('desktop_grep', {'matches':[]}, 'Similar'),
])
def test_recovery_preserves_json(name, data, hint):
    service = NS(_turn_control=Control(''))
    for _ in range(3):
        result = json.loads(model_result(service, 's', {'function':{'name':name}}, json.dumps(data), {}))
    assert hint in result.pop('harness_hint')
    assert result == data


def test_background_optional_nulls(monkeypatch):
    from app.services import desktop_coding as coding
    monkeypatch.setattr(coding.desktop_shell, 'is_native_host', lambda _: True)
    monkeypatch.setattr(coding.desktop_shell, 'enabled', lambda _: True)
    runtime = NS(settings=None, _require_workspace_session=lambda _: None,
                 _success=lambda result, *_: result, _failure=lambda code, *_: code)
    monkeypatch.setattr(coding.desktop_processes, 'status', lambda _, pid, **kw: {'running':False, 'exit_code':0})
    args = dict(process_id='p', offset=None, wait_seconds=None)
    assert coding.execute(runtime, coding.GET, args, 's')['exit_code'] == 0
    for invalid in (dict(args, unknown=None), dict(args, process_id=None)):
        assert coding.execute(runtime, coding.GET, invalid, 's') == 'desktop_coding_invalid'


def test_recover(tmp_path):
    store = ToolResultStore(tmp_path,'w','a','s')
    service = NS(_turn_control=Control(''),_tool_result_store=lambda s:store)
    output = 'x'*6000
    preview = model_result(service,'s',{'function':{'name':'analyze_image'}}, output,{})
    assert len(preview)<len(output)
    assert output in json.dumps(store.read(json.loads(preview)['result_ref'], field='raw'))
