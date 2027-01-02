"""Exact, bounded-memory usage rollups without per-event result transport."""
import json
from collections import OrderedDict, defaultdict
from dataclasses import asdict
from datetime import date, timedelta
from decimal import Decimal
from functools import lru_cache
from threading import Lock
from weakref import WeakKeyDictionary

from sqlalchemy import Text, case, cast, func, literal, select

from app.core.money import decimal_amount, exact_money
from app.core.usage_days import usage_days_installed
from app.domain.models import UsageEvent

E = UsageEvent.__table__.c


def usage_feature_filter(column, feature: str):
    # A reporting group only. Settlement, tariff and budget scopes use the raw feature.
    if feature == "memory":
        # The memory worker's rolling summary predates the memory_ namespace.
        return column.in_(("memory", "context_summarization")) | (func.substr(column, 1, 7) == "memory_")
    return column == feature


class _ReportDays:
    def __init__(self):
        self.lock = Lock()
        self.versions = None
        self.rows = []


_engines = WeakKeyDictionary()
_engines_lock = Lock()


def _changed_days(days):
    # ISO date strings also include legacy rows written without fractional
    # seconds at midnight. Use a range for the index, retaining the exact
    # bucket test for non-contiguous changes and nonstandard legacy dates.
    buckets = func.substr(E.created_at, 1, 10).in_(days)
    try:
        first, last = min(days), max(days)
        end = (date.fromisoformat(last) + timedelta(days=1)).isoformat()
    except (ValueError, OverflowError):
        return buckets
    if len(first) != 10 or len(last) != 10 or last >= end:
        return buckets
    return (E.created_at >= first) & (E.created_at < end) & buckets


def _cached_rows(db, query, cache_factory, key):
    conn = db.connection()
    driver = conn.connection.driver_connection
    schema = driver.execute("PRAGMA main.schema_version").fetchone()[0]
    installed = conn.info.get("lg_usage_schema")
    if installed is None or installed[0] != schema:
        installed = conn.info["lg_usage_schema"] = (schema, usage_days_installed(conn))
    if not installed[1]:
        return _rollup(db, query, cache_factory)

    with _engines_lock:
        entries = _engines.setdefault(conn.engine, OrderedDict())
        entry = entries.setdefault(key, _ReportDays())
        entries.move_to_end(key)
        if len(entries) > 8:
            entries.popitem(last=False)

    def versions():
        return dict(driver.execute(
            "SELECT day,token FROM main._lg_usage_days WHERE workspace_id=? LIMIT 4097", (key[0],)
        ))

    # Only identical committed reads wait for one another. Writers, budget
    # reservations and explicit transactions never use this lock or cache.
    with entry.lock:
        current = versions()
        if len(current) > 4096:
            return _rollup(db, query, cache_factory)
        if entry.versions == current:
            return entry.rows
        dirty = set()
        if entry.versions is not None:
            dirty = {day for day in entry.versions.keys() | current.keys()
                     if entry.versions.get(day) != current.get(day)}
        partial = 0 < len(dirty) <= 64 and len(dirty) < len(current)
        if partial:
            rows = [row for row in entry.rows if row["day"] not in dirty]
            rows.extend(_rollup(db, query.where(_changed_days(dirty)), cache_factory))
        else:
            rows = _rollup(db, query, cache_factory)
        if current != versions():
            # Never combine old cached days with a concurrently changed ledger.
            return _rollup(db, query, cache_factory) if partial else rows
        if len(rows) <= 1024 and len(json.dumps(rows)) <= 512 * 1024:
            entry.versions, entry.rows = current, rows
        return rows


@exact_money
def usage_aggregates(db, query, cache_factory, *, committed_key=None):
    rows = (_cached_rows(db, query, cache_factory, committed_key) if committed_key is not None
            else _rollup(db, query, cache_factory))
    components = defaultdict(Decimal)
    for row in rows:
        for name, value in row["components"].items():
            components[name] += decimal_amount(value)
    return rows, dict(components)


def _rollup(db, query, cache_factory):
    sqlite = db.get_bind().dialect.name == "sqlite"
    keys = (
        E.provider_id, E.model_id,
        case((usage_feature_filter(E.feature, "memory"), "memory"), else_=E.feature).label("feature"),
        (func.substr(E.created_at, 1, 10) if sqlite else func.date(E.created_at)).label("day"),
        E.record_stage, E.cost_status, E.cost_amount, E.reserved_amount,
        E.input_tokens, E.cached_input_tokens, E.cache_creation_input_tokens,
        cast(E.usage_units, Text).label("units"),
        case((E.cost_status == "priced", cast(E.pricing_snapshot["cost_components"], Text))).label("parts"),
    )
    scoped = query.where(E.record_stage != "released")
    fold_prices = True
    if sqlite:
        # Sample at most 256 narrow rows. Folding a high-cardinality ledger by
        # price/JSON sorts almost every record without reducing the workload.
        sample = scoped.with_only_columns(E.cost_amount.label("amount"), E.input_tokens.label("inputs"),
            func.substr(cast(E.usage_units, Text), 1, 256).label("units")).limit(256).subquery()
        distinct = db.execute(select(*(func.count(func.distinct(sample.c[name]))
                                      for name in ("amount", "inputs", "units")))).one()
        fold_prices = max(distinct) <= 128
    if fold_prices:
        statement = scoped.with_only_columns(*keys, func.count().label("count"),
            func.sum(E.output_tokens).label("output"), func.sum(E.reasoning_tokens).label("thoughts"),
            func.sum(E.total_tokens).label("tokens")).group_by(*keys)
    else:
        statement = scoped.with_only_columns(*keys, literal(1).label("count"),
            E.output_tokens.label("output"), E.reasoning_tokens.label("thoughts"), E.total_tokens.label("tokens"))

    # Component amounts frequently repeat the same ledger amount. Keep this
    # cache request-local and bounded; validation and Decimal precision stay exact.
    cached_amount = lru_cache(maxsize=512)(decimal_amount)
    def parse_amount(value):
        return cached_amount(str(value))

    class Rollup:
        def __init__(self):
            self.row = None
            self.cache = cache_factory()
            self.components = defaultdict(Decimal)

        def step(self, provider, model, feature, day, stage, status, amount, reservation,
                 inputs, read, written, units, parts, count, output, thoughts, tokens):
            if self.row is None:
                self.row = dict(zip(("provider_id", "model_id", "feature", "day", "record_stage"),
                                    (provider, model, feature, str(day), stage)))
                self.row.update({name: 0 for name in ("count", "missing", "reports", "itemized", "remote",
                    "input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens",
                    "reasoning_tokens", "total_tokens")})
                self.row.update(cost=Decimal(0), reserved=Decimal(0), reported=Decimal(0))
            row = self.row
            if reservation is not None:
                row["reserved"] += parse_amount(reservation) * count
            if stage != "settled":
                return
            cost = parse_amount(amount) * count if amount is not None else Decimal(0)
            row["cost"] += cost
            row["count"] += count
            row["missing"] += count if amount is None else 0
            row["input_tokens"] += inputs * count
            row["cached_input_tokens"] += read * count
            row["cache_creation_input_tokens"] += written * count
            row["output_tokens"] += output
            row["reasoning_tokens"] += thoughts
            row["total_tokens"] += tokens
            row["remote"] |= status != "non_billable"
            if status == "provider_reported":
                row["reported"] += cost
                row["reports"] += count
            prices = json.loads(parts) if parts else None
            if isinstance(prices, dict):
                row["itemized"] += count
                for name, value in prices.items():
                    self.components[name.split(":", 1)[0]] += parse_amount(value if value is not None else 0) * count
            if status not in {"non_billable", "legacy_unknown"}:
                self.cache.add(count, (json.loads(units) or {}) if units else {}, inputs, read, written)

        def data(self):
            row = dict(self.row)
            row.update(asdict(self.cache))
            for name in ("cost", "reserved", "reported"):
                row[name] = str(row[name])
            row["components"] = {name:str(value) for name,value in self.components.items()}
            return row

        def finalize(self):
            return json.dumps(self.data(), separators=(",", ":"))

    if sqlite:
        # Accumulators retain totals and component names, never event rows. Final
        # totals cross the sqlite3 cursor; price/JSON cardinality cannot multiply
        # ORM rows or DBAPI result iteration. Equal ledger rows still fold first.
        db.connection().connection.driver_connection.create_aggregate("lg_usage_rollup", 17, Rollup)
        folded = statement.subquery()
        result = db.execute(select(func.lg_usage_rollup(*folded.c)).group_by(*list(folded.c)[:5]))
        rows = [json.loads(payload) for payload, in result]
    else:
        # PostgreSQL streams projected rows; no SQLite callback or float SUM.
        groups = {}
        for row in db.execute(statement.execution_options(yield_per=500)):
            key = tuple(row[:5])
            if key not in groups:
                groups[key] = Rollup()
            group = groups[key]
            group.step(*row)
        rows = [group.data() for group in groups.values()]
    return rows
