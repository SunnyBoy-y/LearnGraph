"""Start an approved persistent command after the parent assigns its Windows job."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys


def main():
    raw = sys.stdin.buffer.readline(256 * 1024 + 1)
    if len(raw) > 256 * 1024:
        raise ValueError('Native process request is too large')
    payload = json.loads(raw)
    helpers = runpy.run_path(str(Path(__file__).with_name('desktop_file_worker.py')))
    proof = payload['cwd_info']
    root = helpers['checked_root'](proof['root'])
    prepared, _ = helpers['prepare_directory'](root, helpers['relative_name'](proof['path'], allow_root=True),
                                               {'must_exist': True, 'identity': proof['identity']})
    directory = helpers['command_directory'](payload['binary'], prepared['absolute_path'])
    os.chdir(directory)
    command = helpers['command_launch_args'](payload['binary'], payload['arguments'])
    process = subprocess.Popen(command, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=payload['environment'], shell=False, bufsize=0,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    sys.stdout.buffer.write(json.dumps({'ok': True, 'pid': process.pid}).encode('utf-8') + b'\n')
    sys.stdout.buffer.flush()
    while chunk := os.read(process.stdout.fileno(), 8192):
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
    return process.wait()


if __name__ == '__main__':
    try:
        exit_code = main()
    except Exception as error:
        sys.stdout.buffer.write(json.dumps({'ok': False, 'code': getattr(error, 'code', 'desktop_process_failed'),
            'message': getattr(error, 'message', 'Could not launch the native command')}).encode('utf-8') + b'\n')
        sys.stdout.buffer.flush()
        exit_code = 1
    raise SystemExit(exit_code)
