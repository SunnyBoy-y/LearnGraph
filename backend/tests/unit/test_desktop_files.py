from pathlib import Path
from types import SimpleNamespace as NS

import pytest

from app.core.errors import AppError
from app.services import desktop_files as files, desktop_projects, desktop_shell


@pytest.fixture
def native(tmp_path,monkeypatch):
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    monkeypatch.setattr(desktop_projects,'session_project_root',lambda *args,**kwargs:tmp_path)
    runtime=NS(extensions=NS(db=None),settings=NS(),workspace_id='admin-workspace')
    return runtime,tmp_path


def test_directory_reads_are_shallow_sorted_and_include_empty_folders(native,monkeypatch):
    runtime,root=native
    (root/'empty').mkdir()
    (root/'src').mkdir()
    (root/'src'/'inside.txt').write_text('inside')
    (root/'notes.txt').write_text('notes')
    (root/'.env').write_text('synthetic-only')
    monkeypatch.setattr(files.os,'walk',lambda *args,**kwargs:pytest.fail('No recursive traversal'))
    result=files.list_directory(runtime,'chat')
    assert [row['name'] for row in result['entries']]==['empty','src','notes.txt']
    assert result['entries'][0]['kind']=='directory'
    assert not result['has_more']
    assert [row['path'] for row in files.list_directory(runtime,'chat','src')['entries']]==['src/inside.txt']
    assert '.env' in [row['name'] for row in files.list_directory(runtime,'chat',show_hidden=True)['entries']]


def test_large_directory_pages_instead_of_failing(native):
    runtime,root=native
    for index in range(12):(root/f'{index:03}.txt').touch()
    first=files.list_directory(runtime,'chat',limit=5)
    second=files.list_directory(runtime,'chat',offset=first['next_offset'],limit=5)
    assert len(first['entries'])==5 and first['has_more']
    assert not set(row['path'] for row in first['entries']) & set(row['path'] for row in second['entries'])


@pytest.mark.parametrize('path',['../secret','C:/Windows','C:Windows','/etc','..\\secret','a/../../secret'])
def test_native_paths_cannot_escape_the_root(native,path):
    runtime,_=native
    with pytest.raises(AppError):files.list_directory(runtime,'chat',path)


def test_reads_windows_paths_and_bom_text_with_limits(native):
    runtime,root=native
    (root/'sub').mkdir()
    (root/'sub'/'readme.txt').write_bytes('Windows text'.encode('utf-16'))
    assert files.read_text(runtime,'chat','sub\\readme.txt')['content']=='Windows text'
    (root/'legacy.txt').write_bytes('\u4e2d\u6587'.encode('gb18030'))
    with pytest.raises(AppError,match='encoding'):files.read_text(runtime,'chat','legacy.txt')
    assert files.read_text(runtime,'chat','legacy.txt',encoding='gb18030')['content']=='\u4e2d\u6587'
    (root/'big.txt').write_text('x'*50000)
    result=files.read_text(runtime,'chat','big.txt')
    assert result['truncated'] and len(result['content'])==40000
    (root/'binary.bin').write_bytes(b'abc\x00xyz')
    with pytest.raises(AppError,match='binary'):files.read_text(runtime,'chat','binary.bin')


def test_web_or_revoked_session_has_no_native_access(native,monkeypatch):
    runtime,_=native
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:False)
    with pytest.raises(AppError) as error:files.list_directory(runtime,'chat')
    assert error.value.code=='native_files_unavailable'
    with pytest.raises(AppError):files.open_directory(runtime,'chat')


def test_open_directory_only_explores_authorized_folders(native,monkeypatch):
    runtime,root=native
    folder=root/'nested'
    folder.mkdir()
    (root/'script.cmd').write_text('echo never-execute')
    opened=[]
    monkeypatch.setattr(files.os,'startfile',lambda *args:opened.append(args),raising=False)
    assert files.open_directory(runtime,'chat','nested')=={'opened':True}
    assert opened==[(str(folder),'explore')]
    for path in ('../outside','C:/Windows','script.cmd','missing'):
        with pytest.raises(AppError):files.open_directory(runtime,'chat',path)
    assert opened==[(str(folder),'explore')]
    assert not (root/'missing').exists()


def test_explorer_failure_is_reported_without_a_shell_fallback(native,monkeypatch):
    runtime,_=native
    def fail(*args):raise OSError('Explorer unavailable')
    monkeypatch.setattr(files.os,'startfile',fail,raising=False)
    with pytest.raises(AppError) as error:files.open_directory(runtime,'chat')
    assert error.value.code=='native_directory_open_failed'


def test_redirected_entries_are_not_followed(native,tmp_path):
    runtime,root=native
    outside=root.parent/f'{root.name}-outside'
    outside.mkdir()
    (outside/'private.txt').write_text('not-readable')
    try:(root/'linked').symlink_to(outside,target_is_directory=True)
    except OSError:pytest.skip('Symlink creation not available')
    assert not files.list_directory(runtime,'chat')['entries']
    with pytest.raises(AppError):files.read_text(runtime,'chat','linked/private.txt')
