import importlib.util
from pathlib import Path
import socket


def host_module():
    spec=importlib.util.spec_from_file_location('lg_desktop_port_test',Path(__file__).resolve().parents[3]/'desktop/host/desktop_host.py')
    module=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_portable_credentials_follow_profile_and_are_separate_from_install(tmp_path):
    host = host_module()
    first = tmp_path / 'first'
    second = tmp_path / 'second'
    first.mkdir()
    second.mkdir()
    service = host.portable_keyring_service(first)
    assert service.startswith('LearnGraph-Portable-')
    assert host.portable_keyring_service(second) != service
    moved = first.rename(tmp_path / 'moved')
    assert host.portable_keyring_service(moved) == service


def test_profile_port_is_reused_without_a_global_fixed_port(tmp_path):
    host=host_module()
    with socket.socket() as first:
        host.bind_local_socket(first,tmp_path,0)
        port=first.getsockname()[1]
    with socket.socket() as second:
        host.bind_local_socket(second,tmp_path,0)
        assert second.getsockname()[1]==port
    assert (tmp_path/'desktop-port.txt').read_text()==str(port)


def test_occupied_profile_port_is_never_adopted(tmp_path):
    host=host_module()
    with socket.socket() as other:
        other.bind(('127.0.0.1',0))
        other.listen()
        occupied=other.getsockname()[1]
        (tmp_path/'desktop-port.txt').write_text(str(occupied))
        with socket.socket() as own:
            host.bind_local_socket(own,tmp_path,0)
            assert own.getsockname()[1]!=occupied


def test_desktop_boundary_logs_rejection_reason(capsys):
    import asyncio

    host=host_module()
    async def ok_app(scope,receive,send):
        await send({'type':'http.response.start','status':200,'headers':[]})
        await send({'type':'http.response.body','body':b'ok'})

    boundary=host.DesktopBoundary(ok_app,authority='127.0.0.1:18762',ticket='t'*43,make_session=lambda:{})
    sent=[]
    async def receive():
        return {'type':'http.request','body':b'','more_body':False}
    async def send(msg):
        sent.append(msg)
    scope={
        'type':'http',
        'method':'POST',
        'path':'/api/v1/sessions/s1/messages/m1/cancel',
        'headers':[(b'host',b'127.0.0.1:18762'),(b'origin',b'http://127.0.0.1:18762')],
        'query_string':b'',
    }
    asyncio.run(boundary(scope,receive,send))
    assert sent[0]['status']==403
    assert sent[1]['body']==b'LearnGraph Desktop'
    err=capsys.readouterr().err
    assert 'DesktopBoundary rejected POST /api/v1/sessions/s1/messages/m1/cancel -> 403 (cookie_missing)' in err
