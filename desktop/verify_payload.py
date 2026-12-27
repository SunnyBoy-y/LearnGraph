"""Fail packaging if a native executable has the wrong Windows architecture."""
from pathlib import Path
import struct
import sys


def machine(path):
    with path.open('rb') as stream:
        if stream.read(2) != b'MZ':
            raise ValueError(f'Not a PE executable: {path}')
        stream.seek(0x3c)
        offset = int.from_bytes(stream.read(4), 'little')
        stream.seek(offset)
        if stream.read(4) != b'PE\0\0':
            raise ValueError(f'Invalid PE executable: {path}')
        return int.from_bytes(stream.read(2), 'little')


def verify(root, arch):
    expected = {'x86': 0x14c, 'x64': 0x8664}[arch]
    if struct.calcsize('P') * 8 != (32 if arch == 'x86' else 64):
        raise ValueError('Run verification with the bundled target interpreter')
    binaries = sorted({root / 'learngraph.exe', root / 'desktop-host/python/python.exe',
                       root / 'desktop-host/python/python312.dll', *root.rglob('*.pyd'),
                       *root.rglob('*.dll'), *(p for p in root.rglob('*.exe') if p.name.lower() != 'uninstall.exe')})
    for binary in binaries:
        if machine(binary) != expected:
            raise ValueError(f'Wrong architecture: {binary.relative_to(root)}')
    print(f'Verified {len(binaries)} {arch} native binaries with {struct.calcsize("P") * 8}-bit CPython')


if __name__ == '__main__':
    verify(Path(sys.argv[1]).resolve(), sys.argv[2])
