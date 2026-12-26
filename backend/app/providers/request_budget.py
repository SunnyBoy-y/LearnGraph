"""Count final UTF-8 JSON bytes independently of model token estimates."""
import json


def json_request_size(payload):
    return sum(len(part.encode("utf-8")) for part in json.JSONEncoder(
        ensure_ascii=False, separators=(",", ":"), allow_nan=False).iterencode(payload))


def request_byte_limit(capabilities):
    # The common gateway ceiling is overridable by the actual provider/model.
    value = (capabilities or {}).get("max_request_bytes", 64 * 1024 * 1024)
    if value is None:
        value = 64 * 1024 * 1024
    return max(0, int(value))
