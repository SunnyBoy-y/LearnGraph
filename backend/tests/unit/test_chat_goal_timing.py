from datetime import datetime, timezone

import pytest

from app.services.chat_goal_timing import normalized_time


def test_only_database_timestamps_may_use_the_explicit_naive_utc_convention():
    value = datetime(2026, 1, 1, 0, 0, 2)
    assert normalized_time(value) is None
    assert normalized_time(value, allow_naive_utc=True) == "2026-01-01T00:00:02.000000+00:00"
    assert normalized_time(value.replace(tzinfo=timezone.utc)) == "2026-01-01T00:00:02.000000+00:00"


@pytest.mark.parametrize("value", [None, 3, {}, "not-a-time"])
def test_invalid_times_do_not_get_an_invented_fallback(value):
    assert normalized_time(value) is None
