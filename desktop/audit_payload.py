"""Attribute a release ZIP's raw/compressed sizes without extracting or executing it."""
import argparse
from collections import defaultdict
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile


def component(name):
    parts = name.split('/')
    if 'site-packages' in parts:
        index = parts.index('site-packages')
        return 'python/site-packages/' + parts[index + 1]
    if 'desktop-host' in parts:
        parts = parts[parts.index('desktop-host') + 1:]
        if parts[0] in {'ui', 'runtime-libs', 'python'}:
            return '/'.join(parts[:2])
        return 'host/' + parts[0]
    return parts[-1] if len(parts) == 2 else '/'.join(parts[1:3])


def audit(path):
    groups = defaultdict(lambda: dict(raw_bytes=0, compressed_bytes=0, files=0))
    possible_duplicates = defaultdict(list)
    with ZipFile(path) as archive:
        entries = [entry for entry in archive.infolist() if not entry.is_dir()]
        for entry in entries:
            group = groups[component(entry.filename)]
            group['raw_bytes'] += entry.file_size
            group['compressed_bytes'] += entry.compress_size
            group['files'] += 1
            if entry.file_size >= 4096:
                possible_duplicates[entry.file_size, entry.CRC].append(entry)
        duplicates = []
        for candidates in possible_duplicates.values():
            if len(candidates) < 2:
                continue
            exact = defaultdict(list)
            for entry in candidates:
                exact[hashlib.sha256(archive.read(entry)).hexdigest()].append(entry)
            for matching in exact.values():
                if len(matching) > 1:
                    duplicates.append(dict(
                        raw_bytes=matching[0].file_size,
                        repeated_raw_bytes=sum(entry.file_size for entry in matching[1:]),
                        repeated_compressed_bytes=sum(entry.compress_size for entry in matching[1:]),
                        paths=[entry.filename for entry in matching]))
    return dict(
        archive=str(path), archive_bytes=path.stat().st_size,
        raw_bytes=sum(entry.file_size for entry in entries), files=len(entries),
        # ZIP headers and the central directory are separate from member bytes.
        zip_overhead_bytes=path.stat().st_size - sum(entry.compress_size for entry in entries),
        components=dict(sorted(groups.items(), key=lambda item: item[1]['compressed_bytes'], reverse=True)),
        duplicates=sorted(duplicates, key=lambda item: item['repeated_compressed_bytes'], reverse=True))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    result = json.dumps(audit(args.archive), ensure_ascii=False, indent=2) + '\n'
    if args.output:
        args.output.write_text(result, encoding='utf-8')
    else:
        print(result, end='')
