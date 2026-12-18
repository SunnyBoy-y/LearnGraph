"""Fixed stdio bootstrap; the parent assigns its Job Object before releasing it."""
import json
import os
import subprocess
import sys


if __name__ == '__main__':
    # Read only the envelope. Buffered readline could swallow subsequent RPC bytes.
    raw = bytearray()
    while len(raw) <= 128*1024:
        byte = os.read(sys.stdin.fileno(), 1)
        if byte == b'\n':
            break
        if not byte:
            raise SystemExit(1)
        raw.extend(byte)
    else:
        raise SystemExit(1)
    argv = json.loads(raw)
    if os.name == 'nt':
        raise SystemExit(subprocess.call(argv, stdin=sys.stdin.buffer, stdout=sys.stdout.buffer,
            stderr=sys.stderr.buffer, shell=False,
            creationflags=subprocess.CREATE_NO_WINDOW))
    # Replace this bootstrap with the MCP server so stopping the launched
    # process terminates the server itself, not just a wrapper.
    os.execv(argv[0], argv)
