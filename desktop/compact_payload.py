"""Pack small, read-only resources in a freshly staged desktop bundle."""
from pathlib import Path
import shutil
import sys
import sysconfig
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile


def pack(destination: Path, directories: list[Path], compression: int) -> None:
    with ZipFile(destination, 'x', compression=compression) as archive:
        for directory in directories:
            for file in sorted(directory.rglob('*')):
                if file.is_file() and '__pycache__' not in file.parts:
                    archive.write(file, file.relative_to(directory.parent).as_posix())
    with ZipFile(destination) as archive:
        if not archive.namelist() or archive.testzip() is not None:
            raise RuntimeError(f'Invalid resource archive: {destination}')
    for directory in directories:
        shutil.rmtree(directory)


def compact(host: Path) -> None:
    site = Path(sysconfig.get_path('purelib')).resolve()
    if not site.is_relative_to((host / 'python').resolve()) or not (host / 'desktop_host.py').is_file():
        raise RuntimeError('Run with the staged desktop Python interpreter')
    # These packages ship their complete test suites in production wheels.
    # Prune only known test trees; package data and dist-info remain intact.
    for name in ('numpy/tests', 'numpy/_core/tests', 'numpy/core/tests', 'numpy/lib/tests',
                 'numpy/fft/tests', 'numpy/linalg/tests', 'numpy/random/tests',
                 'numpy/polynomial/tests', 'numpy/typing/tests', 'numpy/ma/tests',
                 'numpy/f2py/tests', 'numpy/testing/tests', 'numpy/matrixlib/tests',
                 'numpy/_pyinstaller/tests', 'pandas/tests', 'lxml/tests', 'PIL/tests',
                 'Crypto/SelfTest', 'tld/tests', 'firecrawl/__tests__', 'greenlet/tests',
                 'regex/tests', 'jsonschema/tests', 'croniter/tests', 'referencing/tests',
                 'colorama/tests', 'win32ctypes/tests', 'jsonschema_specifications/tests'):
        folder = site / name
        if folder.is_dir() and not folder.is_symlink():
            shutil.rmtree(folder)
    # MuPDF's C/C++ development kit is not used by the prebuilt Python bindings.
    # Keep runtime DLLs/dylibs, Python sources and distribution licenses. Delete
    # only known build-file types, retaining any new resources for review.
    development = site / 'pymupdf' / 'mupdf-devel'
    if development.is_dir() and not development.is_symlink():
        for file in development.rglob('*'):
            if file.is_file() and file.suffix in {'.h', '.lib'} and not file.is_symlink():
                file.unlink()
    for name in ('include', 'Include', 'libs'):
        folder = host / 'python' / name
        if folder.is_dir() and not folder.is_symlink():
            shutil.rmtree(folder)
    emoji = host / 'ui' / 'fluent-emoji'
    if emoji.is_dir():
        pack(host / 'fluent-emoji.zip', [emoji], ZIP_STORED)

    # Keep pytz on disk. Its first lookup opens every zone to check availability.
    # A separate archive keeps tzdata resource lookups independent of the SDK size.
    for package in ('tzdata', 'lark_oapi'):
        if (site / package).is_dir():
            pack(site / f'{package}.zip', [site / package], ZIP_DEFLATED)
            (site / f'{package}.pth').write_text(f'{package}.zip\n', encoding='ascii')


if __name__ == '__main__':
    compact(Path(sys.argv[1]).resolve())
