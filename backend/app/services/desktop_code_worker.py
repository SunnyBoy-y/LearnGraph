"""Atomic UTF-8 file edits in the supervised native I/O worker."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import stat
import sys
import tempfile


def run(payload):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from app.core.file_lock import InterProcessFileLock

    helpers = runpy.run_path(str(Path(__file__).with_name('desktop_file_worker.py')))
    fail = helpers['FileFailure']
    root = helpers['checked_root'](payload['root'], required=True)
    if payload['action'] in ('glob', 'grep', 'patch'):
        from app.services import desktop_source
        if payload['action'] == 'patch':
            return desktop_source.patch(root, payload, helpers, InterProcessFileLock)
        return desktop_source.search(root, payload, helpers)
    name = helpers['relative_name'](payload['path'])
    target = helpers['target_in'](root, name)
    lock_key = hashlib.sha256(os.path.normcase(str(target)).encode()).hexdigest()
    lock = Path(tempfile.gettempdir()) / 'learngraph-code-locks' / (lock_key + '.lock')
    temporary = None
    with InterProcessFileLock(lock):
        exists = target.exists()
        old = b''
        mode = None
        if exists:
            metadata, old = helpers['snapshot'](root, name, 1024 * 1024)
            if payload.get('expected_sha256') != metadata['sha256']:
                raise fail('native_code_changed', 'Read the current file and supply its sha256 before replacing it')
            mode = stat.S_IMODE(target.stat().st_mode)
        elif payload.get('expected_sha256') is not None or payload['action'] == 'edit':
            raise fail('native_code_changed', 'The file no longer matches the version that was read')
        if payload['action'] == 'edit':
            bom = b'\xef\xbb\xbf' if old.startswith(b'\xef\xbb\xbf') else b''
            try:
                content = old[len(bom):].decode('utf-8')
            except UnicodeError as error:
                raise fail('native_code_encoding', 'Use a native shell for code files with a different encoding', 422) from error
            before = payload['old_text']
            after = payload['new_text']
            if before not in content and '\r\n' in content:
                before = before.replace('\r\n', '\n').replace('\n', '\r\n')
            if content.count(before) != 1:
                raise fail('native_code_target_ambiguous', 'The old text must match exactly one span', 422)
            if '\r\n' in content and '\r' not in after:
                after = after.replace('\n', '\r\n')
            data = bom + content.replace(before, after, 1).encode('utf-8')
        elif payload['action'] == 'save_text':
            if not exists or b'\0' in old or '\0' in payload['content']:
                raise fail('native_code_encoding', 'Only UTF-8 text files can be edited', 422)
            try:
                original = old.decode('utf-8-sig')
            except UnicodeError as error:
                raise fail('native_code_encoding', 'Only UTF-8 text files can be edited', 422) from error
            text = payload['content'].replace('\r\n', '\n').replace('\r', '\n')
            if '\r\n' in original:
                text = text.replace('\n', '\r\n')
            elif '\r' in original and '\n' not in original:
                text = text.replace('\n', '\r')
            data = text.encode('utf-8-sig' if old.startswith(b'\xef\xbb\xbf') else 'utf-8')
        elif payload['action'] == 'write':
            data = payload['content'].encode('utf-8')
        else:
            raise fail('native_code_invalid', 'Unknown code edit operation', 422)
        if len(data) > 1024 * 1024:
            raise fail('native_code_too_large', 'Use a native shell for code files larger than 1 MiB', 413)
        helpers['create_input_parents'](root, target.parent)
        helpers['target_in'](root, name)
        try:
            with tempfile.NamedTemporaryFile(dir=target.parent, prefix='.learngraph-edit-', suffix='.tmp', delete=False) as output:
                temporary = Path(output.name)
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
            if mode is not None:
                os.chmod(temporary, mode)
            helpers['target_in'](root, name)
            if exists:
                current, _ = helpers['snapshot'](root, name, 1024 * 1024)
                if current['sha256'] != payload['expected_sha256']:
                    raise fail('native_code_changed', 'The file changed before the edit could be saved')
                os.replace(temporary, target)
            elif os.name == 'nt':
                os.rename(temporary, target)
            else:
                os.link(temporary, target)
                temporary.unlink()
            return {'path': name, 'sha256': hashlib.sha256(data).hexdigest(), 'size_bytes': len(data), 'created': not exists}
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)


if __name__ == '__main__':
    try:
        raw = sys.stdin.buffer.readline(2 * 1024 * 1024 + 1)
        if len(raw) > 2 * 1024 * 1024:
            raise ValueError('Code edit payload is too large')
        result = {'ok': True, 'value': run(json.loads(raw)), 'size': 0}
    except Exception as error:
        result = {'ok': False, 'status': getattr(error, 'status', 409),
            'code': getattr(error, 'code', 'native_code_failed'),
            'message': getattr(error, 'message', 'The native code edit could not be saved')}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode('utf-8') + b'\n')
    sys.stdout.buffer.flush()
