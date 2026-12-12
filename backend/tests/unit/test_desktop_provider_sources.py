import hashlib
import json
import sqlite3
from types import SimpleNamespace as NS

import pytest

from app.core.errors import AppError
from app.services import desktop_shell
from app.services.desktop_provider_sources import local_sources
from app.services.provider_config_import import sources_for
from app.services.provider_config_sources import NativeConfigSource,read_source,source_path


@pytest.fixture
def owner(tmp_path,monkeypatch):
    from pathlib import Path
    monkeypatch.setattr(Path,'home',lambda:tmp_path)
    monkeypatch.delenv('CODEX_HOME',raising=False)
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    return NS(settings=NS(deployment_profile='personal_desktop'),db=None,workspace_id='admin-workspace',actor_id='bootstrap-admin'),tmp_path


def test_codex_config_and_auth_are_read_without_modifying_the_source(owner):
    service,home=owner
    root=home/'.codex'
    root.mkdir()
    (root/'config.toml').write_text('model="local-model"\nmodel_provider="relay"\n[model_providers.relay]\nbase_url="https://relay.example/v1"\nwire_api="responses"\n')
    (root/'auth.json').write_text(json.dumps({'OPENAI_API_KEY':'test-synthetic-key'}))
    before=hashlib.sha256((root/'auth.json').read_bytes()).hexdigest()
    source=next(item for item in local_sources(service) if item['kind']=='codex')
    items,notes,_=read_source(source)
    assert not notes and items[0]['api_key']=='test-synthetic-key'
    assert items[0]['provider_type']=='openai_responses' and items[0]['model_ids']==['local-model']
    assert hashlib.sha256((root/'auth.json').read_bytes()).hexdigest()==before


def test_ccswitch_database_is_read_only_and_never_exports_credentials_as_metadata(owner):
    service,home=owner
    folder=home/'.cc-switch'
    folder.mkdir()
    path=folder/'cc-switch.db'
    with sqlite3.connect(path) as db:
        db.execute('CREATE TABLE providers (id TEXT,app_type TEXT,name TEXT,settings_config TEXT)')
        db.execute('INSERT INTO providers VALUES (?,?,?,?)',('one','claude','Synthetic',json.dumps({'env':{'ANTHROPIC_BASE_URL':'https://relay.example','ANTHROPIC_AUTH_TOKEN':'test-not-real'}})))
    before=path.read_bytes()
    source=next(item for item in local_sources(service) if item['kind']=='ccswitch')
    items,notes,_=read_source(source)
    assert not notes and items[0]['name']=='Synthetic'
    assert path.read_bytes()==before
    assert 'test-not-real' not in json.dumps(source)


def test_subscription_refresh_tokens_are_not_silently_copied(owner):
    service,home=owner
    folder=home/'.codex'
    folder.mkdir()
    (folder/'auth.json').write_text(json.dumps({'tokens':{'access_token':'private-test-access','refresh_token':'private-test-refresh'}}))
    items,notes,_=read_source(local_sources(service)[0])
    assert not items and any('单独授权' in note for note in notes)
    assert 'private-test' not in json.dumps(notes)


def test_server_sources_never_scan_the_users_home(owner,monkeypatch):
    service,_=owner
    service.settings.deployment_profile='self_hosted_team'
    monkeypatch.setenv('LEARNGRAPH_PROVIDER_IMPORT_SOURCES','[]')
    monkeypatch.setattr('app.services.desktop_provider_sources.local_sources',lambda _:pytest.fail('No desktop discovery from server'))
    assert sources_for(service)==[]


def test_only_host_constructed_sources_may_use_native_roots(owner,monkeypatch):
    _,home=owner
    (home/'source.json').write_text('{}')
    monkeypatch.setenv('LEARNGRAPH_PROVIDER_IMPORT_ROOT',str(home/'server-import-root'))
    source=NativeConfigSource(home,path='source.json')
    assert source_path(source)==home/'source.json'
    with pytest.raises(OSError):source_path(dict(source))
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:False)
    with pytest.raises(AppError):local_sources(owner[0])
