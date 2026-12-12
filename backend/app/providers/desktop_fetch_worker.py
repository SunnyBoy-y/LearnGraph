"""Bounded native HTTP and HTML extraction in the desktop's own process tree."""
from dataclasses import asdict
import json
import os
from pathlib import Path
import sys


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from app.providers.desktop_fetch import DesktopFetchProvider
    from app.providers.remote.fetch import FetchProviderTimeout, UnsafeFetchURL

    try:
        raw = sys.stdin.buffer.readline(2 * 1024 * 1024 + 1)
        if len(raw) > 2 * 1024 * 1024:
            raise ValueError("Oversized fetch request")
        payload = json.loads(raw)
        environment = payload.get("network_environment", {})
        if any(key.upper() not in {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"}
               or not isinstance(value, str) or "\0" in value for key, value in environment.items()):
            raise ValueError("Invalid network environment")
        os.environ.update(environment)
        provider = DesktopFetchProvider(allowed_domains=payload["allowed_domains"], allow_all=payload["allow_all"],
            timeout_seconds=payload["timeout_seconds"], max_bytes=payload["max_bytes"],
            max_content_chars=payload["max_content_chars"])
        document = provider._fetch_http(payload["url"])
        result = {"ok": True, "value": asdict(document), "size": 0}
    except UnsafeFetchURL:
        result = {"ok": False, "status": 422, "code": "fetch_url_blocked", "message": "The page URL is outside desktop network policy"}
    except FetchProviderTimeout:
        result = {"ok": False, "status": 504, "code": "fetch_provider_timeout", "message": "Desktop web fetch timed out"}
    except Exception:
        result = {"ok": False, "status": 502, "code": "fetch_provider_failed", "message": "Desktop web fetch failed"}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
