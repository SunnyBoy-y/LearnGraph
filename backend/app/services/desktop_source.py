"""Bounded project source operations. Loaded only by the supervised Windows code worker."""
from contextlib import ExitStack
import difflib
import fnmatch
import hashlib
import os
from pathlib import Path
import re
import stat
import tempfile


EXCLUDE = {'node_modules', 'dist', '__pycache__', 'venv', 'build', 'target', 'coverage', 'secrets'}


def search(root, request, helpers):
    fail = helpers['FileFailure']
    name = helpers['relative_name'](request.get('path', ''), allow_root=True)
    base = helpers['target_in'](root, name)
    if not base.is_dir():
        raise fail('native_directory_missing', 'Choose a project directory', 404)
    grep = request['action'] == 'grep'
    glob = request.get('glob', '*').replace('\\', '/').casefold()
    if grep:
        pattern = request['pattern']
        try:
            regex = re.compile(pattern if request.get('regex') else re.escape(pattern),
                               0 if request.get('case_sensitive', True) else re.IGNORECASE)
        except (re.error, OverflowError) as exc:
            raise fail('native_regex_invalid', 'Invalid search expression', 422) from exc
    context = request.get('context_lines', 0)
    limit = request.get('max_matches', 30)
    offset = request.get('offset', 0)
    pending, matches = [base], []
    seen = scanned = skipped = read = visited = 0
    more = bounded = False
    while pending and not (more or bounded):
        directory = pending.pop()
        try:
            helpers['target_in'](root, directory.relative_to(root).as_posix())
            children = []
            with os.scandir(directory) as entries:
                for item in entries:
                    visited += 1
                    if visited > 30000:
                        bounded = True
                        break
                    if item.name.startswith('.') or item.name.casefold() in EXCLUDE:
                        continue
                    children.append(item)
        except (OSError, fail):
            skipped += 1
            continue
        for item in sorted(children, key=lambda e: e.name.casefold()):
            path = Path(item.path)
            rel = path.relative_to(root).as_posix()
            try:
                info = item.stat(follow_symlinks=False)
                if item.is_symlink() or getattr(info, 'st_file_attributes', 0) & (0x400 | 2):
                    continue
                helpers['relative_name'](rel)
                if stat.S_ISDIR(info.st_mode):
                    if len(path.relative_to(base).parts) <= 32:
                        pending.append(path)
                    else:
                        bounded = True
                    continue
                if not stat.S_ISREG(info.st_mode):
                    continue
                local = path.relative_to(base).as_posix().casefold()
                if not (fnmatch.fnmatchcase(local, glob) or
                        glob.startswith('**/') and fnmatch.fnmatchcase(local, glob[3:])):
                    continue
                scanned += 1
                if grep:
                    if info.st_size > 2 * 1024 * 1024:
                        skipped += 1
                        continue
                    read += info.st_size
                    if read > 64 * 1024 * 1024:
                        bounded = True
                        break
                    _, data = helpers['snapshot'](root, rel, 2 * 1024 * 1024)
                    if b'\0' in data:
                        skipped += 1
                        continue
                    lines = data.decode('utf-8-sig').split('\n')
                    indices = (i for i, line in enumerate(lines) if regex.search(line.rstrip('\r')))
                else:
                    indices = [0]
                for index in indices:
                    if seen < offset:
                        seen += 1
                        continue
                    if len(matches) >= limit:
                        more = True
                        break
                    row = {'path': rel}
                    if grep:
                        row.update(line=index + 1, text=lines[index].rstrip('\r')[:500])
                        if context:
                            start = max(0, index - context)
                            row.update(context_start=start + 1, context=[s.rstrip('\r')[:240]
                                       for s in lines[start:index + context + 1]])
                    matches.append(row)
                if more:
                    break
            except (OSError, UnicodeError, fail):
                skipped += 1
    return {'matches': matches, 'has_more': more, 'next_offset': offset + len(matches) if more else None,
            'scanned': scanned, 'skipped': skipped, 'scan_truncated': bounded}


def patch(root, request, helpers, lock_class):
    """Preflight all edits and stage sibling files. Roll back only unchanged writes on I/O failure."""
    fail = helpers['FileFailure']
    plans = []
    keys = set()
    for change in request['files']:
        name = helpers['relative_name'](change['path'])
        target = helpers['target_in'](root, name)
        key = hashlib.sha256(os.path.normcase(str(target)).encode()).hexdigest()
        if key in keys:
            raise fail('native_code_invalid', 'Supply each file only once', 422)
        keys.add(key)
        plans.append((name, target, change))
    with ExitStack() as stack:
        for key in sorted(keys):
            stack.enter_context(lock_class(Path(tempfile.gettempdir()) / 'learngraph-code-locks' / (key + '.lock')))
        results, staged, applied = [], [], []
        for name, target, change in plans:
            meta, old = helpers['snapshot'](root, name, 1024 * 1024)
            if meta['sha256'] != change['expected_sha256']:
                raise fail('native_code_changed', f'Read {name} again before applying the patch')
            try:
                original = text = old.decode('utf-8-sig')
            except UnicodeError as exc:
                raise fail('native_code_encoding', f'Expected UTF-8: {name}', 422) from exc
            for edit in change['edits']:
                before, after = edit['old_text'], edit['new_text']
                if '\r\n' in text:
                    before = before.replace('\r\n', '\n').replace('\n', '\r\n')
                    after = after.replace('\r\n', '\n').replace('\n', '\r\n')
                pos = text.find(before)
                if pos < 0 or text.find(before, pos + 1) >= 0:
                    raise fail('native_code_target_ambiguous', f'Expected one match in {name}', 422)
                text = text.replace(before, after, 1)
            data = text.encode('utf-8-sig' if old.startswith(b'\xef\xbb\xbf') else 'utf-8')
            if len(data) > 1024 * 1024:
                raise fail('native_code_too_large', f'Patched file exceeds 1 MiB: {name}', 413)
            digest = hashlib.sha256(data).hexdigest()
            row = {'path': name, 'sha256': digest, 'size_bytes': len(data)}
            results.append(row)
            if request.get('dry_run'):
                diff = difflib.unified_diff(original.splitlines(), text.splitlines(), name, name, lineterm='')
                row['diff'] = '\n'.join(diff)[:4096]
                continue
            mode = stat.S_IMODE(target.stat().st_mode)
            temps = []
            for content in (old, data):
                with tempfile.NamedTemporaryFile(dir=target.parent, prefix='.learngraph-edit-', delete=False) as f:
                    tmp = Path(f.name)
                    stack.callback(tmp.unlink, missing_ok=True)
                    f.write(content)
                    f.flush()
                    os.fsync(f.fileno())
                os.chmod(tmp, mode)
                temps.append(tmp)
            staged.append((name, target, meta['sha256'], digest, *temps))
        try:
            for name, target, previous, digest, backup, replacement in staged:
                if helpers['snapshot'](root, name, 1024 * 1024)[0]['sha256'] != previous:
                    raise fail('native_code_changed', f'File changed during patch: {name}')
                os.replace(replacement, target)
                applied.append((name, target, digest, backup))
        except Exception:
            conflicts = []
            for name, target, digest, backup in reversed(applied):
                try:
                    if helpers['snapshot'](root, name, 1024 * 1024)[0]['sha256'] == digest:
                        os.replace(backup, target)
                    else:
                        conflicts.append(name)
                except (OSError, fail):
                    conflicts.append(name)
            if conflicts:
                raise fail('native_patch_partial', 'Review concurrent changes: ' + ', '.join(conflicts))
            raise
        return {'files': results, 'dry_run': bool(request.get('dry_run'))}
