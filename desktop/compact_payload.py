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
