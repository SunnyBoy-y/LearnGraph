"""Refresh shared models.dev prices daily without modifying workspace overrides."""

from __future__ import annotations

import asyncio
import logging

from app.core.database import SessionLocal
from app.core.process_lock import acquire_advisory_lock, release_advisory_lock
from app.providers.models_dev import refresh_snapshot, snapshot_status
from app.providers import litellm_prices

logger = logging.getLogger(__name__)
POLL_SECONDS = 60
RETRY_SECONDS = 15 * 60
LOCK_NAME = "models-dev-price-refresh"


def refresh_if_due() -> None:
    _refresh_source(LOCK_NAME, lambda: snapshot_status()["stale"], refresh_snapshot)


def _refresh_source(name, stale, refresh) -> None:
    if not stale():
        return
    with SessionLocal() as db:
        token = acquire_advisory_lock(db, name, ttl_seconds=120)
    if token is None:
        return
    try:
        if stale():
            refresh()
            logger.info("%s completed", name)
    finally:
        with SessionLocal() as db:
            release_advisory_lock(db, name, token)


async def model_pricing_sync_worker(stop: asyncio.Event) -> None:
    # Catch up on startup; an unavailable source retains the last good cache.
    while not stop.is_set():
        delay = POLL_SECONDS
        for name, sync in (
            ("models.dev", refresh_if_due),
            ("LiteLLM", lambda: _refresh_source("litellm-price-refresh", litellm_prices.stale, litellm_prices.refresh)),
        ):
            if stop.is_set():
                return
            try:
                await asyncio.to_thread(sync)
            except Exception:
                logger.exception("%s refresh failed; retaining the last successful prices", name)
                delay = RETRY_SECONDS
        try:
            await asyncio.wait_for(stop.wait(), timeout=delay)
        except asyncio.TimeoutError:
            pass
