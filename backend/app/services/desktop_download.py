"""Rebuild the original release ZIP using local files and HTTP byte ranges."""
import hashlib
import re
import zipfile
import zlib

import httpx

from app.services.desktop_install import relative_name


class InvalidPackage(ValueError):
    pass


def resolve_asset(client, asset, checksums):
    """Use the API digest, or an actually published same-release checksum file."""
    asset = dict(asset)
    if not asset.get('sha256'):
        candidates = [row for row in checksums if row['name'] in (asset['name'] + '.sha256', 'SHA256SUMS')]
        for row in candidates:
            with client.stream('GET', row['browser_download_url'], headers={'Accept-Encoding': 'identity'}) as response:
                response.raise_for_status()
                if response.url.scheme != 'https':
                    raise InvalidPackage('HTTPS required')
                content = bytearray()
                for block in response.iter_bytes():
                    content.extend(block)
                    if len(content) > 128 * 1024:
                        raise InvalidPackage('Checksum file too large')
            matches = []
            for line in content.decode('ascii').splitlines():
                match = re.fullmatch(r'([0-9a-fA-F]{64})[ \t]+\*?(.+)', line)
                if match and match[2] == asset['name']:
                    matches.append(match[1].lower())
            if len(matches) == 1:
                asset['sha256'] = matches[0]
                break
        if not asset.get('sha256'):
            raise InvalidPackage('Release has no published SHA-256 checksum')
    asset['sha256'] = asset['sha256'].lower()
    if not asset.get('size'):
        with client.stream('GET', asset['url'], headers={'Accept-Encoding': 'identity'}) as response:
            response.raise_for_status()
            if response.url.scheme != 'https':
                raise InvalidPackage('HTTPS required')
            asset['size'] = int(response.headers.get('Content-Length', '0'))
    if type(asset['size']) is not int or not 0 < asset['size'] <= 2**31:
        raise InvalidPackage('Invalid release size')
    return asset


def sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _reuse(entry, source, output, end):
    if entry.compress_type != zipfile.ZIP_DEFLATED or entry.flag_bits & ~0x800:
        return False
    if not source.is_file() or source.stat().st_size != entry.file_size or source.resolve() != source:
        return False
    output.seek(entry.header_offset)
    output.write(entry.FileHeader())
    compressor = zlib.compressobj(6, zlib.DEFLATED, -15)
    crc = 0
    with source.open('rb') as stream:
        while block := stream.read(128 * 1024):
            crc = zlib.crc32(block, crc)
            output.write(compressor.compress(block))
    output.write(compressor.flush())
    return output.tell() == end and entry.CRC == crc


def _ranges(output, root, directory):
    with zipfile.ZipFile(output) as archive:
        entries = archive.infolist()
        if archive.start_dir != directory or not entries or entries[0].header_offset != 0:
            raise InvalidPackage('Unexpected ZIP layout')
    spans = []
    for index, entry in enumerate(entries):
        end = entries[index + 1].header_offset if index + 1 < len(entries) else directory
        start = entry.header_offset
        if not 0 <= start < end <= directory:
            raise InvalidPackage('Invalid offsets')
        if _reuse(entry, root / relative_name(entry), output, end):
            continue
        # Re-fetch small gaps to avoid thousands of requests for tiny files.
        if spans and start - spans[-1][1] <= 128 * 1024:
            spans[-1] = (spans[-1][0], end)
        else:
            spans.append((start, end))
    return spans


def _transfer(client, url, output, size, progress, *, start=0, end=None):
    headers = {'Accept-Encoding': 'identity'}
    if end is not None:
        headers['Range'] = f'bytes={start}-{end - 1}'
    with client.stream('GET', url, headers=headers) as response:
        response.raise_for_status()
        if response.url.scheme != 'https':
            raise InvalidPackage('HTTPS required')
        if end is not None:
            expected = f'bytes {start}-{end - 1}/{size}'
            if response.status_code != 206 or response.headers.get('Content-Range') != expected:
                raise InvalidPackage('Range unavailable')
        else:
            end = size
        output.seek(start)
        for chunk in response.iter_bytes(256 * 1024):
            if output.tell() + len(chunk) > end:
                raise InvalidPackage('Unexpected response size')
            output.write(chunk)
            progress(len(chunk))
        if output.tell() != end:
            raise InvalidPackage('Incomplete download')
        return response.url


def _rebuild(client, asset, path, root, report):
    size = asset['size']
    # package_portable writes a standard ZIP32 with no archive comment.
    with path.open('w+b') as output:
        start = size - 22
        url = _transfer(client, asset['url'], output, size, lambda _: None, start=start, end=size)
        output.seek(start)
        trailer = output.read(22)
        directory = int.from_bytes(trailer[16:20], 'little')
        if not trailer.startswith(b'PK\x05\x06') or not 0 < size - directory <= 32 * 1024**2:
            raise InvalidPackage('Unsupported directory')
        _transfer(client, url, output, size, lambda _: None, start=directory, end=start)
        spans = _ranges(output, root, directory)
        received = size - directory
        total = received + sum(end - start for start, end in spans)
        if total >= size or len(spans) > 256:
            raise InvalidPackage('Prefer full package')

        def advance(count):
            nonlocal received
            received += count
            report('delta', received, total)

        for start, end in spans:
            _transfer(client, url, output, size, advance, start=start, end=end)
        output.truncate(size)
    return total


def download(client, asset, path, root, report):
    size = asset['size']
    if root and size > 22:
        report('scanning', 0, size)
        try:
            total = _rebuild(client, asset, path, root, report)
            if sha256(path) == asset['sha256']:
                return 'delta', total
        except (ValueError, OSError, httpx.HTTPError, zipfile.BadZipFile, NotImplementedError):
            # Older packages, changed compression settings and non-Range mirrors.
            pass
    received = 0

    def advance(count):
        nonlocal received
        received += count
        report('full', received, size)

    advance(0)
    with path.open('wb') as output:
        _transfer(client, asset['url'], output, size, advance)
    if sha256(path) != asset['sha256']:
        raise InvalidPackage('SHA-256 mismatch')
    return 'full', size
