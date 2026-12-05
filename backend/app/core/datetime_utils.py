"""Normalize UTC timestamps read from timezone-aware and SQLite columns."""

from datetime import datetime, timezone
from typing import overload


@overload
def normalize_utc(value: datetime) -> datetime: ...


@overload
def normalize_utc(value: None) -> None: ...


def normalize_utc(value: datetime | None) -> datetime | None:
    """Treat a naive database value as UTC and preserve missing timestamps."""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)
