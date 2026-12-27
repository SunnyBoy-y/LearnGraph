"""Build and verify LearnGraph's private SQLite runtime using only the standard library."""
import argparse
from contextlib import closing
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
import struct
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile


CONFIG = json.loads(Path(__file__).with_name('runtime.json').read_text(encoding='utf-8'))


def download(key: str, work: Path) -> Path:
    source = CONFIG[key]
    archive = work / key
    with urlopen(source['url'], timeout=90) as response, archive.open('wb') as output:
        shutil.copyfileobj(response, output)
    with archive.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != source['sha256']:
            raise RuntimeError(f'Incorrect SHA-256 for {key}')
    return archive


def build_macos(work: Path, flags: list[str]) -> None:
    # The managed macOS interpreter links _sqlite3 into libpython. Build a package-local
    # extension so the built-in module cannot preempt the pinned library on import.
    version = '.'.join(map(str, sys.version_info[:3]))
    prefix = f'Python-{version}/Modules/_sqlite/'
    with tarfile.open(download('macos_binding', work)) as archive:
        for member in archive:
            if member.isfile() and member.name.startswith(prefix) and member.name.endswith(('.h', '.c')):
                archive.extract(member, work, filter='data')
    sources = sorted((work / prefix).glob('*.c'))
    if not sources:
        raise RuntimeError(f'Missing CPython {version} SQLite binding sources')
    package = Path(sysconfig.get_path('stdlib')) / 'sqlite3'
    wrapper = package / 'dbapi2.py'
    code = wrapper.read_text(encoding='utf-8')
    if 'from _sqlite3 import ' not in code:
        raise RuntimeError('Unexpected CPython sqlite3 wrapper')
    module = package / ('_sqlite3' + sysconfig.get_config_var('EXT_SUFFIX'))
    subprocess.run([
        'xcrun', 'clang', '-bundle', '-undefined', 'dynamic_lookup', '-mmacosx-version-min=12.0',
        '-O2', '-fvisibility=hidden', '-DNDEBUG', '-I', sysconfig.get_path('include'), '-I', str(work),
        *flags, *sources, 'sqlite3.c', '-o', module,
    ], cwd=work, check=True)
    subprocess.run(['codesign', '--force', '--sign', '-', module], check=True)
    wrapper.write_text('# LearnGraph uses its bundled SQLite extension.\n' +
                       code.replace('from _sqlite3 import ', 'from ._sqlite3 import '), encoding='utf-8')


def build(work: Path) -> None:
    flags = ['-DSQLITE_' + option for option in CONFIG['options']]
    with ZipFile(download('amalgamation', work)) as archive:
        for name in ('sqlite3.c', 'sqlite3.h'):
            member, = [path for path in archive.namelist() if path.endswith('/' + name)]
            (work / name).write_bytes(archive.read(member))
    if sys.platform == 'win32':
        subprocess.run([
            'cl.exe', '/nologo', '/O2', '/MT', '/LD', '/DSQLITE_API=__declspec(dllexport)',
            *flags, 'sqlite3.c', '/link', '/MACHINE:' + ('X86' if struct.calcsize('P') == 4 else 'X64'), '/OUT:sqlite3.dll',
        ], cwd=work, check=True)
        shutil.copyfile(work / 'sqlite3.dll', Path(sys.prefix) / 'DLLs' / 'sqlite3.dll')
    elif sys.platform == 'darwin':
        build_macos(work, flags)
    elif sys.platform == 'linux':
        subprocess.run([
            'gcc', '-O2', '-fPIC', '-shared', '-Wl,-soname,libsqlite3.so.0', *flags,
            'sqlite3.c', '-lm', '-ldl', '-pthread', '-o', '/libsqlite3.so.0',
        ], cwd=work, check=True)
    else:
        raise RuntimeError(f'Unsupported platform {sys.platform}')


def verify() -> None:
    import sqlite3

    with TemporaryDirectory() as folder, closing(sqlite3.connect(Path(folder) / 'check.db')) as db:
        version, source = db.execute('SELECT sqlite_version(), sqlite_source_id()').fetchone()
        if version != CONFIG['version'] or source != CONFIG['source_id']:
            raise RuntimeError(f'Expected SQLite {CONFIG["version"]}, loaded {version} ({source})')
        options = {row[0] for row in db.execute('PRAGMA compile_options')}
        missing = set(CONFIG['options']) - options
        if missing:
            raise RuntimeError(f'Missing SQLite options: {sorted(missing)}')
        if db.execute('PRAGMA journal_mode=WAL').fetchone()[0] != 'wal':
            raise RuntimeError('SQLite WAL unavailable')
        db.execute('PRAGMA synchronous=FULL')
        db.execute('CREATE VIRTUAL TABLE search USING fts5(body)')
        db.execute("INSERT INTO search VALUES ('LearnGraph')")
        db.commit()
        result = db.execute("SELECT count(*), json_valid('{}') FROM search WHERE search MATCH 'LearnGraph'").fetchone()
        if result != (1, 1) or db.execute('PRAGMA synchronous').fetchone()[0] != 2:
            raise RuntimeError('SQLite functional check failed')
        print(f'Verified SQLite {version} ({source}) with WAL, FULL, FTS5 and JSON')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['build', 'verify'])
    args = parser.parse_args()
    if args.action == 'verify':
        verify()
    else:
        if sys.platform in ('darwin', 'win32') and Path(sys.prefix).resolve().parent.name != 'desktop-host':
            raise RuntimeError('Run with the staged desktop Python interpreter')
        with TemporaryDirectory() as folder:
            build(Path(folder))
