"""Keep native acceptance fixtures trusted and away from live installations."""
import importlib.util
from pathlib import Path
import ssl

import httpx
import pytest

from app.services import desktop_download


path = Path(__file__).resolve().parents[3] / 'desktop/host/smoke_inapp_update.py'
spec = importlib.util.spec_from_file_location('native_update_acceptance', path)
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def test_native_fixture_uses_verified_tls_ranges_and_real_download_digest(tmp_path):
    package = tmp_path / 'LearnGraph-Portable-1.0.0-x64.zip'
    package.write_bytes(bytes(range(256)) * 4)
    with fixture.releases(tmp_path, [package], '1.0.0') as feed:
        asset = feed['release']['assets'][0]
        context = ssl.create_default_context(cafile=feed['certificate'])
        with httpx.Client(verify=context, trust_env=False) as client:
            partial = client.get(asset['browser_download_url'], headers={'Range': 'bytes=10-29'})
            assert partial.status_code == 206
            assert partial.headers['Content-Range'] == 'bytes 10-29/1024'
            assert partial.content == package.read_bytes()[10:30]
            assert client.get(asset['browser_download_url'], headers={'Range': 'bytes=0-5000'}).status_code == 416
            metadata = {'url': asset['browser_download_url'], 'size': asset['size'], 'sha256': asset['digest'][7:]}
            output = tmp_path / 'download.bin'
            assert desktop_download.download(client, metadata, output, None, lambda *_: None) == ('full', 1024)
            assert output.read_bytes() == package.read_bytes()
            with pytest.raises(desktop_download.InvalidPackage, match='SHA-256 mismatch'):
                desktop_download.download(client, {**metadata, 'sha256': '0' * 64}, output, None, lambda *_: None)


def test_native_acceptance_never_seeds_a_local_user_installation(tmp_path, monkeypatch):
    monkeypatch.delenv('GITHUB_ACTIONS', raising=False)
    with fixture.installation_registration(tmp_path / 'program', True) as registration:
        assert registration is None
    monkeypatch.setenv('GITHUB_ACTIONS', 'true')
    monkeypatch.setenv('RUNNER_ENVIRONMENT', 'self-hosted')
    with pytest.raises(RuntimeError, match='disposable hosted runner'):
        with fixture.installation_registration(tmp_path / 'program', True):
            pytest.fail('Live runner registration must never be modified')
