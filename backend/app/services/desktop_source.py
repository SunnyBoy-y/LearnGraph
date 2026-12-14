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
    grep = request['action'] == 'grep'
    if not base.exists():
        raise fail('native_directory_missing', 'Choose a project directory', 404)
    if base.is_file():
        if not grep:
            glob = request.get('glob', '*').replace('\\', '/').casefold()
            rel = base.relative_to(root).as_posix()
            matched = (
                glob == '*'
                or fnmatch.fnmatchcase(base.name.casefold(), glob)
                or fnmatch.fnmatchcase(rel.casefold(), glob)
            )
            return {
                'matches': [{'path': rel}] if matched and request.get('offset', 0) == 0 else [],
                'has_more': False,
                'next_offset': None,
                'scanned': 1,
                'skipped': 0,
                'scan_truncated': False,
            }
    elif not base.is_dir():
        raise fail('native_directory_missing', 'Choose a project directory', 404)
    glob = request.get('glob', '*').replace('\\', '/').casefold()
    if grep:
        pattern = request['pattern']
        try:
            regex = re.compile(pattern if request.get('regex') else re.escape(pattern),
                               0 if request.get('case_sensitive', True) else re.IGNORECASE)
        except (re.error, OverflowError) as exc:
            raise fail('native_regex_invalid', 'Invalid search expression', 422) from exc
    context = request.get('context_lines', 0)
    remaining = request.get('max_chars', 12000)
    width = request.get('max_line_length', 300)
    generated = {'package-lock.json', 'uv.lock', 'yarn.lock', 'pnpm-lock.yaml', 'pubspec.lock', 'cargo.lock'}
    limit = request.get('max_matches', 30)
    offset = request.get('offset', 0)
    if base.is_file():
        matches = []
        seen = scanned = skipped = 0
        more = False
        rel = base.relative_to(root).as_posix()
        try:
            info = base.stat(follow_symlinks=False)
            if base.is_symlink() or getattr(info, 'st_file_attributes', 0) & (0x400 | 2):
                skipped = 1
            elif info.st_size > 2 * 1024 * 1024:
                skipped = 1
            elif glob != '*' and not (
                fnmatch.fnmatchcase(base.name.casefold(), glob)
                or fnmatch.fnmatchcase(rel.casefold(), glob)
            ):
                skipped = 1
            else:
                scanned = 1
                _, data = helpers['snapshot'](root, rel, 2 * 1024 * 1024)
                if b'\0' in data:
                    skipped = 1
                    scanned = 0
                else:
                    lines = data.decode('utf-8-sig').split('\n')
                    for index, raw_line in enumerate(lines):
                        if not regex.search(raw_line.rstrip('\r')):
                            continue
                        if seen < offset:
                            seen += 1
                            continue
                        if len(matches) >= limit:
                            more = True
                            break
                        line = raw_line.rstrip('\r')
                        column = regex.search(line).start()
                        left = max(0, min(column - width // 3, len(line) - width))
                        row = {'path': rel, 'line': index + 1, 'text': line[left:left + width]}
                        if len(line) > width:
                            row.update(clipped=True, column=column + 1, text_start=left + 1)
                        if context:
                            start = max(0, index - context)
                            row.update(context_start=start + 1, context=[s.rstrip('\r')[:min(240, width)]
                                       for s in lines[start:index + context + 1]])
                        cost = len(rel) + len(row['text']) + sum(map(len, row.get('context', [])))
                        if matches and cost > remaining:
                            more = True
                            break
                        remaining -= cost
                        matches.append(row)
        except (OSError, UnicodeError, fail):
            skipped = 1
        return {'matches': matches, 'has_more': more, 'next_offset': offset + len(matches) if more else None,
                'scanned': scanned, 'skipped': skipped, 'scan_truncated': False}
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
                if grep and request.get('exclude_generated') and (item.name.casefold() in generated
                        or local.endswith(('.min.js', '.min.css', '.map', '.generated.ts'))):
                    skipped += 1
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
                        line = lines[index].rstrip('\r')
                        column = regex.search(line).start()
                        left = max(0, min(column - width // 3, len(line) - width))
                        row.update(line=index + 1, text=line[left:left + width])
                        if len(line) > width:
                            row.update(clipped=True, column=column + 1, text_start=left + 1)
                        if context:
                            start = max(0, index - context)
                            row.update(context_start=start + 1, context=[s.rstrip('\r')[:min(240, width)]
                                       for s in lines[start:index + context + 1]])
                        cost = len(rel) + len(row['text']) + sum(map(len, row.get('context', [])))
                        if matches and cost > remaining:
                            more = True
                            break
                        remaining -= cost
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
                raise fail('native_code_changed', f'Read {name} again before applying the patch (current sha256: {meta["sha256"]})')
            try:
                original = text = old.decode('utf-8-sig')
            except UnicodeError as exc:
                raise fail('native_code_encoding', f'Expected UTF-8: {name}', 422) from exc
            for edit_number, edit in enumerate(change['edits'], 1):
                before, after = edit['old_text'], edit['new_text']
                if '\r\n' in text:
                    before = before.replace('\r\n', '\n').replace('\n', '\r\n')
                    after = after.replace('\r\n', '\n').replace('\n', '\r\n')
                line = edit.get('start_line')
                if line is not None:
                    if type(line) is not int or line < 1 or line > text.count('\n') + 1:
                        raise fail('native_code_invalid', f'Invalid start_line in {name} edit {edit_number}', 422)
                    start = 0
                    for _ in range(line - 1):
                        start = text.index('\n', start) + 1
                    end = text.find('\n', start)
                    end = len(text) if end < 0 else end
                else:
                    start, end = 0, len(text)
                pos = text.find(before, start)
                second = text.find(before, pos + 1) if pos >= 0 else -1
                if pos < 0 or pos > end or 0 <= second <= end:
                    candidate_lines = []
                    scan_pos = start
                    while len(candidate_lines) < 5:
                        found = text.find(before, scan_pos)
                        if found < 0 or found > end:
                            break
                        candidate_lines.append(text.count('\n', 0, found) + 1)
                        scan_pos = found + max(1, len(before))
                    if not candidate_lines:
                        detail = 'found 0 matches; read the file again or check whitespace/line endings'
                    else:
                        lines_str = ', '.join(str(n) for n in candidate_lines)
                        more_suffix = '+' if text.find(before, scan_pos) != -1 and text.find(before, scan_pos) <= end else ''
                        detail = f'found multiple matches at lines {lines_str}{more_suffix}; check start_line or add context'
                    raise fail('native_code_target_ambiguous',
                               f'Expected one match in {name}, edit {edit_number} ({detail})', 422)
                text = text[:pos] + after + text[pos + len(before):]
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
