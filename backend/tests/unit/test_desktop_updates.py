from types import SimpleNamespace as NS

import httpx
import pytest

from app.services import desktop_shell,desktop_updates as updates


def release(version,prerelease=False,*,exe=True):
    base=f'https://github.com/{updates.REPOSITORY}/releases/'
    return {'tag_name':f'v{version}','html_url':base+f'tag/v{version}','prerelease':prerelease,'draft':False,'body':'Notes',
            'assets':[{'name':f'LearnGraph-Setup-{version}-x64.exe','size':123,'browser_download_url':base+f'download/v{version}/setup.exe'}] if exe else []}


def test_update_channels_do_not_offer_older_or_server_only_releases():
    rows=[release('0.8.0'),release('0.9.0rc1',True),release('0.6.0'),release('2.0.0',exe=False)]
    assert updates.choose_release(rows,'0.7.0','stable')['version']=='0.8.0'
    assert updates.choose_release(rows,'0.7.0','prerelease')['version']=='0.9.0rc1'
    assert updates.choose_release(rows,'1.0.0','stable') is None


def test_release_downloads_cannot_redirect_to_a_different_repository():
    row=release('0.8.0')
    row['assets'][0]['browser_download_url']='https://attacker.example/setup.exe'
    assert updates.choose_release([row],'0.7.0','stable') is None
    row=release('0.8.0')
    row['html_url']='javascript:alert(1)'
    assert updates.choose_release([row],'0.7.0','stable') is None


@pytest.fixture
def native(tmp_path,monkeypatch):
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    monkeypatch.setattr(desktop_shell,'_login',('login',tmp_path/'terminal-workspace'))
    return NS(workspace_id='admin-workspace',principal=NS(user_id='bootstrap-admin')),NS(app_version='0.7.0',deployment_profile='personal_desktop')


def test_manual_checks_persist_policy_without_any_docker_update(native,monkeypatch):
    context,settings=native
    calls=[]
    monkeypatch.setattr(updates,'fetch_releases',lambda:calls.append(True) or [release('0.8.0')])
    assert not updates.status(context,settings)['auto_check']
    assert not calls
    value=updates.status(context,settings,check=True)
    assert value['has_update'] and value['manual_download'] and not value['auto_install']
    updates.set_policy(context,settings,'prerelease',False)
    assert updates.status(context,settings)['channel']=='prerelease'
    assert updates.status(context,settings)['latest'] is None


def test_failed_check_keeps_existing_update_and_does_not_report_success(native,monkeypatch):
    context,settings=native
    monkeypatch.setattr(updates,'fetch_releases',lambda:[release('0.8.0')])
    updates.status(context,settings,check=True)
    def offline():raise httpx.ConnectError('synthetic offline')
    monkeypatch.setattr(updates,'fetch_releases',offline)
    result=updates.status(context,settings,check=True)
    assert result['has_update'] and result['check_error']
    settings.app_version='0.8.0'
    assert not updates.status(context,settings)['has_update']
