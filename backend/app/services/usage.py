from __future__ import annotations

from collections import OrderedDict, defaultdict
from dataclasses import asdict, dataclass
from datetime import datetime
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.core.money import amount_text, currency_code, decimal_amount, exact_money
from app.domain.models import (
    AuditEvent,
    ProviderConfig,
    UsageEvent,
    utc_now,
)
from app.domain.schemas.management import (
    UsageSummary,
)
from app.repositories.audit import AuditRepository
from app.repositories.domain import (
    UsageRepository,
)
from app.services.usage_aggregation import usage_aggregates, usage_feature_filter


@dataclass(slots=True)
class _Breakdown:
    attempts: int = 0
    total_tokens: int = 0
    unknown_events: int = 0
    cost: Decimal = Decimal(0)

    def add(self, count: int, tokens: int, cost: Decimal, unknown: int) -> None:
        self.attempts += count
        self.total_tokens += tokens
        self.unknown_events += unknown
        self.cost += cost

    def view(self, label: str) -> dict:
        return dict(label=label, attempts=self.attempts, total_tokens=self.total_tokens,
                    unknown_events=self.unknown_events, cost_amount=amount_text(self.cost))


@dataclass(slots=True)
class _CacheCounts:
    cache_reported_requests: int = 0
    cache_hit_requests: int = 0
    cache_input_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    cache_write_reports: int = 0
    cache_invalid_requests: int = 0

    def add(self, count: int, units: dict, inputs: int, read: int, written: int) -> None:
        if (
            units.get("cache_status") == "invalid"
            or min(read, written) < 0
            or read + written > inputs
            or units.get("uncached_input_tokens", inputs - read - written) != inputs - read - written
        ):
            self.cache_invalid_requests += count
            return
        if inputs <= 0:
            return
        if (
            units.get("cache_status") != "not_reported"
            and type(units.get("cached_input_tokens")) is int
            and units["cached_input_tokens"] == read
        ):
            self.cache_reported_requests += count
            self.cache_hit_requests += count if read > 0 else 0
            self.cache_input_tokens += inputs * count
            self.cache_read_tokens += read * count
        if (
            type(units.get("cache_creation_input_tokens")) is int
            and units["cache_creation_input_tokens"] == written
        ):
            self.cache_write_tokens += written * count
            self.cache_write_reports += count


class UsageService:
    def __init__(self, db: Session, workspace_id: str) -> None:
        self.db, self.workspace_id = db, workspace_id
        self.usage = UsageRepository(db, workspace_id)

    def events(
        self,
        *,
        currency: str | None = "USD",
        provider_id: str | None = None,
        model_id: str | None = None,
        feature: str | None = None,
        start_at: datetime | None = None,
        end_at: datetime | None = None,
        archived: str = "exclude",
        offset: int = 0,
        limit: int = 500,
        unknown_currency: bool = False,
        unpriced_only: bool = False,
    ) -> list[UsageEvent]:
        statement = self._filtered_query(
            currency=None if unknown_currency else currency,
            provider_id=provider_id,
            model_id=model_id,
            feature=feature,
            start_at=start_at,
            end_at=end_at,
        )
        statement = statement.where(UsageEvent.record_stage == "settled")
        if unpriced_only and not unknown_currency:
            statement = statement.where(
                UsageEvent.cost_amount.is_(None), UsageEvent.cost_status != "non_billable"
            )
        if archived == "exclude":
            statement = statement.where(UsageEvent.archived_at.is_(None))
        elif archived == "only":
            statement = statement.where(UsageEvent.archived_at.is_not(None))
        return list(
            self.db.scalars(
                statement.order_by(UsageEvent.created_at.desc(), UsageEvent.id)
                .offset(max(0, offset))
                .limit(min(max(1, limit), 2000))
            ).all()
        )

    def resolve_provider_names(self, provider_ids: set[str]) -> dict[str, str]:
        targets = {pid for pid in provider_ids if pid and pid != "*"}
        if not targets:
            return {}
        names: dict[str, str] = {}
        if "local_mock" in targets:
            names["local_mock"] = "本地模拟服务"
        remaining = targets - set(names)
        if remaining:
            for provider_id, display_name in self.db.execute(
                select(ProviderConfig.id, ProviderConfig.display_name).where(
                    ProviderConfig.workspace_id == self.workspace_id,
                    ProviderConfig.id.in_(remaining),
                )
            ):
                if display_name:
                    names[provider_id] = display_name
        missing = targets - set(names)
        if missing:
            for audit in self.db.scalars(
                select(AuditEvent)
                .where(
                    AuditEvent.workspace_id == self.workspace_id,
                    AuditEvent.resource_type == "provider",
                    AuditEvent.resource_id.in_(missing),
                    AuditEvent.action == "provider.delete",
                )
                .order_by(AuditEvent.created_at.desc())
            ).all():
                if audit.resource_id in names:
                    continue
                display_name = (audit.details or {}).get("display_name")
                if isinstance(display_name, str) and display_name.strip():
                    names[audit.resource_id] = display_name.strip()
        return names

    def _sqlite_report_snapshot(self):
        """Cache only committed views on the same physical SQLite connection."""
        if self.db.get_bind().dialect.name != "sqlite" or self.db.new or self.db.dirty or self.db.deleted:
            return None
        conn = self.db.connection()
        driver = conn.connection.driver_connection
        if driver.in_transaction:
            return None
        # data_version tracks other connections; total_changes tracks this one
        # (also rolled-back changes). Neither alone is a valid invalidation key.
        version = (driver.execute("PRAGMA main.data_version").fetchone()[0], driver.total_changes)
        state = conn.info.get("lg_usage_reports")
        if state is None or state[0] != version:
            state = conn.info["lg_usage_reports"] = (version, OrderedDict())
        return state

    @exact_money
    def summary(
        self,
        *,
        currency: str = "USD",
        provider_id: str | None = None,
        model_id: str | None = None,
        feature: str | None = None,
        start_at: datetime | None = None,
        end_at: datetime | None = None,
    ) -> UsageSummary:
        currency = currency_code(currency)
        args = dict(
            provider_id=provider_id, model_id=model_id, feature=feature, start_at=start_at, end_at=end_at
        )
        query = self._filtered_query(currency=currency, _core=True, **args)
        key = (self.workspace_id, currency, provider_id, model_id, feature, start_at, end_at)
        snapshot = self._sqlite_report_snapshot()
        if snapshot is not None and key in snapshot[1]:
            snapshot[1].move_to_end(key)
            return UsageSummary.model_validate_json(snapshot[1][key])
        rows, components = usage_aggregates(
            self.db, query, _CacheCounts, committed_key=key if snapshot is not None else None
        )
        groups = {name: defaultdict(_Breakdown) for name in ("provider_id", "model_id", "feature", "day")}
        totals, cache = _Breakdown(), _CacheCounts()
        providers = set()
        reserved = reported = Decimal(0)
        inputs = reads = writes = outputs = reasoning = itemized = reports = 0
        remote = False
        for row in rows:
            providers.add(row["provider_id"])
            reserved += decimal_amount(row["reserved"] or 0)
            if row["record_stage"] != "settled":
                continue
            cost = decimal_amount(row["cost"] or 0)
            totals.add(row["count"], row["total_tokens"], cost, row["missing"])
            for dimension in groups:
                groups[dimension][str(row[dimension])].add(
                    row["count"], row["total_tokens"], cost, row["missing"])
            inputs += row["input_tokens"]
            reads += row["cached_input_tokens"]
            writes += row["cache_creation_input_tokens"]
            outputs += row["output_tokens"]
            reasoning += row["reasoning_tokens"]
            remote |= bool(row["remote"])
            reported += decimal_amount(row["reported"] or 0)
            reports += row["reports"]
            itemized += row["itemized"]
            for name in cache.__dataclass_fields__:
                setattr(cache, name, getattr(cache, name) + row[name])
        unknown = self.db.scalar(
            self._filtered_query(currency=None, **args)
            .where(UsageEvent.record_stage == "settled", UsageEvent.cost_status != "non_billable")
            .with_only_columns(func.count(UsageEvent.id))
        )
        report = UsageSummary(
            workspace_id=self.workspace_id,
            currency=currency,
            input_tokens=inputs, cached_input_tokens=reads, cache_creation_input_tokens=writes,
            output_tokens=outputs, reasoning_tokens=reasoning, total_tokens=totals.total_tokens,
            **asdict(cache),
            cost_components={key: amount_text(value) for key, value in components.items()},
            component_requests=itemized, provider_reported_amount=amount_text(reported),
            provider_reported_requests=reports,
            attempts=totals.attempts,
            cost_amount=amount_text(totals.cost),
            reserved_amount=amount_text(reserved),
            unpriced_events=totals.unknown_events,
            unknown_currency_events=unknown,
            remote_usage_recorded=remote,
            breakdown={name: [group.view(label) for label, group in sorted(values.items())]
                       for name, values in groups.items()},
            provider_names=self.resolve_provider_names(providers),
        )
        if snapshot is not None and self._sqlite_report_snapshot() is snapshot:
            encoded = report.model_dump_json().encode()
            if len(encoded) <= 128 * 1024:
                reports = snapshot[1]
                reports[key] = encoded
                while len(reports) > 8:
                    reports.popitem(last=False)
        return report

    def clear_events(
        self,
        *,
        actor_id: str,
        currency: str,
        provider_id: str | None = None,
        model_id: str | None = None,
        feature: str | None = None,
        start_at: datetime | None = None,
        end_at: datetime | None = None,
    ) -> dict[str, int]:
        statement = self._filtered_query(
            currency=currency,
            provider_id=provider_id,
            model_id=model_id,
            feature=feature,
            start_at=start_at,
            end_at=end_at,
        )
        records = self.db.scalars(
            statement.where(UsageEvent.record_stage == "settled", UsageEvent.archived_at.is_(None))
        ).all()
        for event in records:
            event.archived_at = utc_now()
        AuditRepository(self.db, self.workspace_id).record(
            actor_id=actor_id,
            action="usage.events.archived",
            resource_type="usage_event",
            resource_id=self.workspace_id,
            details={"currency": currency, "archived_count": len(records)},
        )
        self.db.commit()
        return {"archived_count": len(records)}

    def _filtered_query(
        self,
        *,
        currency: str | None,
        _core: bool = False,
        provider_id: str | None = None,
        model_id: str | None = None,
        feature: str | None = None,
        start_at: datetime | None = None,
        end_at: datetime | None = None,
    ):
        from app.services.billing import BillingService

        if start_at and end_at and BillingService._as_utc(start_at) >= BillingService._as_utc(end_at):
            raise AppError(422, "invalid_usage_period", "Period start must precede its exclusive end")
        columns = UsageEvent.__table__.c if _core else UsageEvent
        statement = (select(UsageEvent.__table__).where(columns.workspace_id == self.workspace_id)
                     if _core else self.usage.query()).where(
            columns.currency == currency_code(currency) if currency else columns.currency.is_(None)
        )
        for name, value in (("provider_id", provider_id), ("model_id", model_id)):
            if value:
                statement = statement.where(getattr(columns, name) == value)
        if feature:
            statement = statement.where(usage_feature_filter(columns.feature, feature))
        if start_at:
            statement = statement.where(columns.created_at >= BillingService._as_utc(start_at))
        if end_at:
            statement = statement.where(columns.created_at < BillingService._as_utc(end_at))
        return statement
