"""A read-only fixture executed through the real CI logon boundary."""
import ctypes
import json
import sys

from standard_user import integrity_level, verify_standard_user

verify_standard_user()
if sys.argv[1:] == ['--fail']:
    raise SystemExit(19)
print(json.dumps({'admin': bool(ctypes.windll.shell32.IsUserAnAdmin()),
                  'integrity': integrity_level(), 'args': sys.argv[1:]}))
