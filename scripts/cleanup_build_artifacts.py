"""Plan/apply cleanup of old generated UI payloads, preserving their QA metadata."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import time
from uuid import uuid4

PAYLOADS = ('assets', 'code-trainer', 'fluent-emoji')
GENERATED_DIRS = {*PAYLOADS, 'graph-covers', 'previews', 'licenses'}
PROTECTED_NAME = re.compile(r'(?:^|[-_])(source|profile|evidence|reference|release|before|after)(?:$|[-_])', re.I)
UI_BUNDLE = re.compile(r'-ui(?:[-_].*)?$|-preview(?:[-_].*)?$', re.I)


def _link(path: Path) -> bool:
    return path.is_symlink() or getattr(path, 'is_junction', lambda: False)()


def _signature(path: Path) -> dict:
    digest = hashlib.sha256()
    size = count = latest = 0
    if _link(path):
        raise ValueError('Linked paths are not cleanup candidates')
    for parent, directories, files in os.walk(path, followlinks=False):
        directories.sort()
        for name in directories:
            if _link(Path(parent) / name):
                raise ValueError('Linked trees are not cleanup candidates')
        for name in sorted(files):
            file = Path(parent) / name
            if _link(file):
                raise ValueError('Linked files are not cleanup candidates')
            version = file.stat()
            digest.update(json.dumps([file.relative_to(path).as_posix(), version.st_size,
                                      version.st_mtime_ns], ensure_ascii=True).encode())
            size += version.st_size
            count += 1
            latest = max(latest, version.st_mtime_ns)
    return {'fingerprint': digest.hexdigest(), 'logical_bytes': size,
            'files': count, 'latest_mtime_ns': latest}


def process_references() -> list[str]:
    if os.name == 'nt':
        script = ('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); '
                  'Get-CimInstance Win32_Process | Select-Object ExecutablePath,CommandLine | ConvertTo-Json -Compress')
        result = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
                                check=True, capture_output=True, encoding='utf-8')
        records = json.loads(result.stdout)
        if isinstance(records, dict):
            records = [records]
        return [' '.join(str(row.get(key) or '') for key in ('ExecutablePath', 'CommandLine'))
                for row in records]
    references = []
    for process in Path('/proc').glob('[0-9]*'):
        try:
            references.append((process / 'cmdline').read_bytes().replace(b'\0', b' ').decode(errors='replace'))
            references.append(str((process / 'cwd').resolve(strict=True)))
        except OSError:
            continue
    return references


def _normalized(value) -> str:
    return str(value).replace('\\', '/').casefold()


def _inspect(workspace: Path, root: Path, bundle: Path, cutoff_ns: int, processes: list[str]):
    if (_link(bundle) or bundle.resolve().parent != root or not UI_BUNDLE.search(bundle.name)
            or PROTECTED_NAME.search(bundle.name)):
        return None, 'protected name or path'
    needles = [_normalized(bundle), _normalized(bundle.relative_to(workspace))]
    for reference in processes:
        reference = _normalized(reference)
        if any(needle in reference for needle in needles) or bundle.name.casefold() in reference:
            return None, 'referenced by an active process'
        # A server with an implicit root has no reliable cwd on Windows. Fail
        # closed instead of assuming that it serves the current frontend.
        if 'node' in reference and 'vite' in reference and 'vitest' not in reference and ' build' not in reference:
            return None, 'active Vite server with an unverified root'
    top = list(bundle.iterdir())
    if any(_link(item) for item in top):
        return None, 'linked bundle entry'
    if any(item.is_dir() and item.name not in GENERATED_DIRS for item in top):
        return None, 'contains source, profile, or an unknown directory'
    if any(item.is_file() and item.suffix.lower() not in {'.html', '.json', '.svg', '.js', '.txt', '.ico', '.png', '.webmanifest'} for item in top):
        return None, 'contains an unknown non-generated file'
    index = bundle / 'index.html'
    if not index.is_file():
        return None, 'not a generated UI bundle'
    entry = index.read_text(encoding='utf-8')
    if 'type="module"' not in entry or '/assets/' not in entry:
        return None, 'not a Vite production entry'
    tracked = subprocess.run(['git', '-C', str(workspace), 'ls-files', '--', bundle.relative_to(workspace).as_posix()],
                             capture_output=True, text=True, check=True).stdout
    if tracked.strip():
        return None, 'contains tracked files'
    version = _signature(bundle)
    if version['latest_mtime_ns'] >= cutoff_ns:
        return None, 'recently written'
    targets = {name: _signature(bundle / name) for name in PAYLOADS if (bundle / name).is_dir()}
    if not targets:
        return None, 'no disposable payload remains'
    return {'name': bundle.name, 'version': version, 'targets': targets}, None


def plan_workspace(workspace: Path, days: int = 7, processes: list[str] | None = None) -> dict:
    workspace = workspace.resolve(strict=True)
    root = workspace / 'desktop' / 'build'
    if root.resolve().parent != (workspace / 'desktop').resolve() or not root.resolve().is_relative_to(workspace) or _link(root):
        raise ValueError('Build root must be a real directory inside the workspace')
    if days < 1:
        raise ValueError('Retention must be at least one day')
    references = process_references() if processes is None else processes
    cutoff = time.time_ns() - days * 86_400 * 1_000_000_000
    candidates, preserved = [], []
    for bundle in sorted(root.iterdir()) if root.is_dir() else []:
        if not bundle.is_dir() or bundle.name.startswith('.'):
            continue
        try:
            candidate, reason = _inspect(workspace, root, bundle, cutoff, references)
        except (OSError, ValueError) as error:
            candidate, reason = None, str(error)
        if candidate:
            candidates.append(candidate)
        else:
            preserved.append({'name': bundle.name, 'reason': reason})
    return {'version': 1, 'workspace': str(workspace), 'build_root': str(root.resolve()),
            'retention_days': days, 'created_at': datetime.now(timezone.utc).isoformat(),
            'candidates': candidates, 'preserved': preserved}


def _remove_readonly(function, path, _error):
    os.chmod(path, stat.S_IREAD | stat.S_IWRITE)
    function(path)


def apply_plan(plan: dict, workspace: Path, processes: list[str] | None = None) -> dict:
    workspace = workspace.resolve(strict=True)
    root = workspace / 'desktop' / 'build'
    if (plan.get('version') != 1 or Path(plan['workspace']).resolve() != workspace
            or Path(plan['build_root']).resolve() != root.resolve()
            or _link(root) or not root.resolve().is_relative_to(workspace)):
        raise ValueError('Cleanup plan does not belong to this build root')
    references = process_references() if processes is None else processes
    cutoff = time.time_ns() - plan['retention_days'] * 86_400 * 1_000_000_000
    trash = root / '.cleanup-trash'
    if _link(trash) or trash.resolve().parent != root.resolve():
        raise ValueError('Unsafe cleanup staging directory')
    archive = workspace / 'artifacts' / 'performance-cleanup' / 'retired-ui-metadata'
    if (not archive.resolve().is_relative_to(workspace)
            or any(_link(parent) for parent in [archive, archive.parent, archive.parent.parent])):
        raise ValueError('Unsafe metadata archive directory')
    result = {'removed': [], 'preserved': [], 'metadata_archives': [],
              'logical_bytes_removed': 0, 'files_removed': 0}
    for candidate in plan['candidates']:
        name = candidate['name']
        if Path(name).name != name or (root / name).resolve().parent != root.resolve():
            raise ValueError('Cleanup candidates must be immediate build children')
        bundle = root / name
        current, reason = _inspect(workspace, root.resolve(), bundle, cutoff, references)
        if current != candidate:
            result['preserved'].append({'name': name, 'reason': reason or 'changed after planning'})
            continue
        moves = []
        metadata = archive / (name + '-' + uuid4().hex)
        try:
            trash.mkdir(exist_ok=True)
            archive.mkdir(parents=True, exist_ok=True)
            for part, version in current['targets'].items():
                target = trash / (name + '-' + part + '-' + uuid4().hex)
                original = bundle / part
                original.rename(target)
                moves.append((original, target, version))
                if _signature(target) != version:
                    raise ValueError('Payload changed while staging cleanup')
            # Keep entry HTML, input records, covers and previews together.
            # Removing the retired bundle from build/ also prevents a future
            # packager from accidentally selecting its now-missing assets.
            bundle.rename(metadata)
        except Exception:
            if metadata.is_dir() and not bundle.exists():
                metadata.rename(bundle)
            for original, target, _version in reversed(moves):
                target.rename(original)
            raise
        for _original, target, version in moves:
            if target.resolve().parent != trash.resolve() or _link(target):
                raise ValueError('Unsafe staged cleanup target')
            shutil.rmtree(target, onerror=_remove_readonly)
            result['logical_bytes_removed'] += version['logical_bytes']
            result['files_removed'] += version['files']
        marker = {'cleaned_at': datetime.now(timezone.utc).isoformat(), 'payloads': list(current['targets']),
                  'preserved': 'Entry HTML, input JSON, graph covers and preview/evidence metadata remain here.'}
        marker['original_build_directory'] = str(bundle)
        (metadata / 'BUILD_ARTIFACTS_CLEANED.json').write_text(json.dumps(marker, indent=2) + '\n', encoding='utf-8')
        result['removed'].append(name)
        result['metadata_archives'].append({'name': name, 'path': str(metadata)})
    if trash.is_dir() and not any(trash.iterdir()):
        trash.rmdir()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument('--plan', type=Path, help='Write a reviewable plan; never delete while planning')
    group.add_argument('--apply', type=Path, help='Apply an unchanged plan from this workspace')
    parser.add_argument('--days', type=int, default=7)
    arguments = parser.parse_args()
    workspace = Path(__file__).resolve().parents[1]
    if arguments.apply:
        result = apply_plan(json.loads(arguments.apply.read_text(encoding='utf-8')), workspace)
        output = arguments.apply.with_suffix('.result.json')
    else:
        result = plan_workspace(workspace, arguments.days)
        output = arguments.plan
    if output:
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    if arguments.apply:
        print(json.dumps(result, ensure_ascii=False))
    else:
        print(json.dumps({'candidates': len(result['candidates']), 'preserved': len(result['preserved']),
                          'logical_bytes': sum(item['logical_bytes'] for candidate in result['candidates'] for item in candidate['targets'].values()),
                          'plan': str(output) if output else None}, ensure_ascii=False))


if __name__ == '__main__':
    main()
