"""Desktop pruning must keep executable modules, licenses and offline resources."""
import importlib.util
from pathlib import Path
from zipfile import ZipFile

import pytest


SPEC = importlib.util.spec_from_file_location(
    'desktop_compact_payload', Path(__file__).resolve().parents[3] / 'desktop/compact_payload.py')
payload = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(payload)


def put(root, name, content=b'preserved'):
    file = root / name
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(content)
    return file


def test_pruning_keeps_runtime_modules_resources_and_licenses(tmp_path, monkeypatch):
    host = tmp_path / 'host'
    site = host / 'python/Lib/site-packages'
    put(host, 'desktop_host.py')
    removed = ['Crypto/SelfTest/test_aes.py', 'numpy/f2py/tests/test_api.py',
               'greenlet/tests/test_greenlet.py', 'firecrawl/__tests__/test_client.py',
               'pymupdf/mupdf-devel/include/mupdf/fitz.h', 'pymupdf/mupdf-devel/lib/mupdf.lib']
    kept = ['Crypto/Cipher/AES.py', 'numpy/testing/__init__.py', 'pandas/_testing/__init__.py',
            'pandas/testing.py', 'greenlet/_greenlet.pyd', 'pymupdf/mupdfcpp64.dll',
            'pymupdf/libmupdf.dylib', 'pymupdf/mupdf-devel/LICENSE',
            'pymupdf/mupdf-devel/new-resource.dat', 'PyMuPDF.dist-info/LICENSE',
            'pytz/zoneinfo/Asia/Shanghai', 'playwright/driver/node.exe']
    for name in removed + kept:
        put(site, name)
    monkeypatch.setattr(payload.sysconfig, 'get_path', lambda _: str(site))
    payload.compact(host)
    payload.compact(host)
    assert not any((site / name).exists() for name in removed)
    assert all((site / name).read_bytes() == b'preserved' for name in kept)


def test_resource_archives_remain_readable_and_repeated_compaction_is_safe(tmp_path, monkeypatch):
    host = tmp_path / 'host'
    site = host / 'python/Lib/site-packages'
    put(host, 'desktop_host.py')
    put(site, 'tzdata/zoneinfo/Asia/Shanghai', b'timezone')
    put(site, 'lark_oapi/__init__.py', b'sdk')
    put(host, 'ui/fluent-emoji/smile.webp', b'image')
    monkeypatch.setattr(payload.sysconfig, 'get_path', lambda _: str(site))
    payload.compact(host)
    payload.compact(host)
    for archive, name, expected in [
        (site / 'tzdata.zip', 'tzdata/zoneinfo/Asia/Shanghai', b'timezone'),
        (site / 'lark_oapi.zip', 'lark_oapi/__init__.py', b'sdk'),
        (host / 'fluent-emoji.zip', 'fluent-emoji/smile.webp', b'image'),
    ]:
        with ZipFile(archive) as zipped:
            assert zipped.testzip() is None
            assert zipped.read(name) == expected
    assert (site / 'lark_oapi.pth').read_text() == 'lark_oapi.zip\n'


def test_refuses_to_prune_the_development_interpreter(tmp_path):
    host = tmp_path / 'host'
    put(host, 'desktop_host.py')
    with pytest.raises(RuntimeError, match='staged desktop Python'):
        payload.compact(host)
