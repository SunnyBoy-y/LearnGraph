"""Build a portable folder or ZIP with its own file-scoped uninstaller."""
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import NamedTemporaryFile, TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile


DESKTOP = Path(__file__).resolve().parent
LAUNCHER = DESKTOP / 'Start-LearnGraph.bat'
MARKER = 'LearnGraph portable profile\r\n'


def package_portable(source: Path, compiler: Path, output: Path | None = None) -> None:
    reserved = {'learngraph.portable', 'learngraphdata', 'learngraph.db', 'startup.log',
                'desktop-requirements.txt', 'frontend-build', 'uninstall.exe', LAUNCHER.name.lower()}
    files = []
    for item in source.rglob('*'):
        relative = item.relative_to(source)
        if relative.parts[0].lower() in reserved or item.is_symlink() or item.is_junction():
            raise ValueError(f'Expected a clean release directory, found {relative}')
        if item.is_file():
            files.append(relative)

    with TemporaryDirectory() as scratch:
        build = Path(scratch)
        manifest = [str(path) for path in files] + [LAUNCHER.name]
        (build / 'files.txt').write_text('\n'.join(manifest), encoding='utf-8')
        subprocess.run([compiler, '/V2', '/INPUTCHARSET', 'UTF8', f'/DBUILD_DIR={build}',
                        DESKTOP / 'portable-uninstaller.nsi'], check=True)
        subprocess.run([build / 'write-uninstaller.exe'], check=True)
        uninstaller = build / 'Uninstall.exe'
        if output is None:
            shutil.copyfile(uninstaller, source / uninstaller.name)
            shutil.copyfile(LAUNCHER, source / LAUNCHER.name)
            (source / 'learngraph.portable').write_bytes(MARKER.encode('ascii'))
            return

        with NamedTemporaryFile(dir=output.parent, delete=False) as temporary:
            target = Path(temporary.name)
        try:
            with ZipFile(target, 'w', ZIP_DEFLATED, compresslevel=6) as archive:
                for relative in files:
                    archive.write(source / relative, Path('LearnGraph') / relative)
                archive.writestr('LearnGraph/learngraph.portable', MARKER)
                archive.write(LAUNCHER, 'LearnGraph/' + LAUNCHER.name)
                archive.write(uninstaller, 'LearnGraph/Uninstall.exe')
            target.replace(output)
        finally:
            target.unlink(missing_ok=True)


if __name__ == '__main__':
    package_portable(*(Path(arg) for arg in sys.argv[1:]))
