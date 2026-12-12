"""Create a standalone ZIP without marking or launching the installer payload."""
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile


def package_portable(source: Path, launcher: Path, output: Path) -> None:
    prefix = Path('LearnGraph')
    reserved = {'learngraph.portable', 'learngraphdata', 'learngraph.db', 'startup.log',
                'desktop-requirements.txt', 'frontend-build', launcher.name.lower()}
    with NamedTemporaryFile(dir=output.parent, delete=False) as temporary:
        target = Path(temporary.name)
    try:
        with ZipFile(target, 'w', ZIP_DEFLATED, compresslevel=6) as archive:
            for item in source.rglob('*'):
                relative = item.relative_to(source)
                if relative.parts[0].lower() in reserved or item.is_symlink() or item.is_junction():
                    raise ValueError(f'Expected a clean release directory, found {relative}')
                if item.is_file():
                    archive.write(item, prefix / relative)
            archive.writestr('LearnGraph/learngraph.portable', 'LearnGraph portable profile\r\n')
            archive.write(launcher, prefix / launcher.name)
        target.replace(output)
    finally:
        target.unlink(missing_ok=True)


if __name__ == '__main__':
    package_portable(*(Path(arg) for arg in sys.argv[1:]))
