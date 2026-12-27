"""Make every shipped Windows runtime binary match the target architecture."""
import hashlib
import json
from importlib.metadata import distributions
from pathlib import Path
import re
import shutil
import struct
import sys
import sysconfig
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile


NODE_X86 = '22.24.0'
NODE_X86_SHA256 = '84d57b85e8e4feb8331359194863713979278f5d27e1c50a2cd9a83aacfb532d'


def prepare(host, launcher):
    site = Path(sysconfig.get_path('purelib')).resolve()
    if not site.is_relative_to((host / 'python').resolve()):
        raise ValueError('Run with the staged target Python interpreter')
    # Replace uv's generated architecture-dependent, absolute-path launchers
    # with a target-native shim that resolves Python relative to its own path.
    scripts = site / 'bin'
    for distribution in distributions(path=[str(site)]):
        for entry in distribution.entry_points:
            if entry.group not in ('console_scripts', 'gui_scripts') or not re.fullmatch(r'[a-zA-Z0-9_.-]+', entry.name):
                continue
            target = scripts / (entry.name + '.exe')
            if not target.is_file():
                continue
            shutil.copyfile(launcher, target)
            (scripts / (entry.name + '-script.py')).write_text(
                'import sys\nfrom importlib.metadata import distribution\n'
                f'entry = next(e for e in distribution({distribution.metadata["Name"]!r}).entry_points '
                f'if e.group == {entry.group!r} and e.name == {entry.name!r})\n'
                'sys.exit(entry.load()())\n', encoding='utf-8')
    if struct.calcsize('P') != 4:
        return
    # Playwright's win32 Python wheel carries an x64 Node. Its declared Node
    # engine is >=20; the maintained Node 22 LTS distribution supplies x86.
    driver = site / 'playwright/driver'
    engine = json.loads((driver / 'package/package.json').read_text(encoding='utf-8')).get('engines', {}).get('node', '')
    minimum = re.fullmatch(r'>=\s*([0-9]+)(?:\.0(?:\.0)?)?', engine)
    if not minimum or int(minimum[1]) > 22:
        raise ValueError('Review the pinned x86 Node runtime for the new Playwright engine requirement')
    archive_name = f'node-v{NODE_X86}-win-x86.zip'
    with TemporaryDirectory() as scratch:
        archive = Path(scratch) / archive_name
        with urlopen(f'https://nodejs.org/dist/v{NODE_X86}/{archive_name}', timeout=90) as response, archive.open('wb') as output:
            shutil.copyfileobj(response, output)
        with archive.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != NODE_X86_SHA256:
                raise ValueError('Incorrect Node x86 archive checksum')
        with ZipFile(archive) as bundle:
            prefix = f'node-v{NODE_X86}-win-x86/'
            for source, target in [('node.exe', 'node.exe'), ('LICENSE', 'node-LICENSE.txt')]:
                with bundle.open(prefix + source) as content, (driver / target).open('wb') as output:
                    shutil.copyfileobj(content, output)


if __name__ == '__main__':
    prepare(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
