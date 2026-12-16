"""Short PostgreSQL transactions coordinate admission across API and job workers."""
from __future__ import annotations

import logging
import threading
import time
from uuid import uuid4

from sqlalchemy import text

logger = logging.getLogger(__name__)
# The database clock is authoritative even when hosts disagree about wall time.
_TTL = 60


class ClusterAdmission:
    def __init__(self, engine, settings):
        self.engine = engine
        self.settings = settings
        self._lock = threading.Lock()
        self._tokens = set()
        self._worker = None
        self._initialized = False
        self.budget = None

    def claim(self):
        token = uuid4().hex
        with self.engine.begin() as connection:
            connection.exec_driver_sql("SET LOCAL lock_timeout = '2s'")
            connection.exec_driver_sql("SELECT pg_advisory_xact_lock(1280067405, 73109)")
            if not self._initialized:
                connection.exec_driver_sql("""CREATE TABLE IF NOT EXISTS lg_stream_leases (
                    token varchar(32) PRIMARY KEY, expires_at timestamptz NOT NULL
                )""")
            connection.exec_driver_sql("DELETE FROM lg_stream_leases WHERE expires_at <= clock_timestamp()")
            available, used = connection.exec_driver_sql("""
                SELECT current_setting('max_connections')::int
                     - current_setting('superuser_reserved_connections')::int
                     - coalesce(current_setting('reserved_connections', true)::int, 0),
                       count(*) FROM lg_stream_leases
            """).one()
            slots = (available - self.settings.agent_stream_pool_reserve) // self.settings.agent_stream_connections_per_stream
            self.budget = max(0, slots)
            if used >= self.budget:
                return None
            connection.execute(text("""INSERT INTO lg_stream_leases VALUES
                (:token, clock_timestamp() + make_interval(secs => :ttl))"""), {"token": token, "ttl": _TTL})
        self._initialized = True
        with self._lock:
            self._tokens.add(token)
            if self._worker is None:
                self._worker = threading.Thread(target=self._renew, name="generation-lease", daemon=True)
                self._worker.start()
        return token

    def _renew(self):
        while True:
            time.sleep(_TTL / 3)
            with self._lock:
                tokens = list(self._tokens)
                if not tokens:
                    self._worker = None
                    return
            try:
                with self.engine.begin() as connection:
                    result = connection.execute(text("""UPDATE lg_stream_leases
                        SET expires_at = clock_timestamp() + make_interval(secs => :ttl)
                        WHERE token = ANY(:tokens) AND expires_at > clock_timestamp()"""),
                        {"tokens": tokens, "ttl": _TTL})
                    if result.rowcount < len(tokens):
                        logger.warning("Some generation leases were released or expired during renewal")
            except Exception:
                logger.exception("Could not renew generation leases")

    def release(self, token):
        with self._lock:
            self._tokens.discard(token)
        try:
            with self.engine.begin() as connection:
                connection.execute(text("DELETE FROM lg_stream_leases WHERE token = :token"), {"token": token})
        except Exception:
            logger.exception("Generation lease pending expiry")
