# Windows Desktop verification

- This branch changes only `desktop/`; Web deployment files are unchanged.
- `host/smoke_windows.py` uses the packaged CPython, bundled assets, and two launches of the real FastAPI app with isolated SQLite storage. It checks authenticated owner, API access, one-use launch ticket, and logout on process restart.
- The Windows Release executable, clean-device WebView2 requirement, and interactive native terminal are separate verification steps. Do not infer their status from the host smoke test.
