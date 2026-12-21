from __future__ import annotations

from datetime import datetime

from sqlalchemy import func, select
from sqlalchemy.orm import Session


from app.core.errors import AppError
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


def _usage_accounting(events: list[UsageEvent]) -> dict:
    from app.core.money import sum_amounts

    reads, writes, invalid = [], [], 0
    amounts: dict[str, list[str]] = {}
    reported = []
    itemized = 0
    for event in events:
        units = event.usage_units or {}
        if event.cost_status == "provider_reported":
            reported.append(event.cost_amount)
        parts = (event.pricing_snapshot or {}).get("cost_components")
        if event.cost_status == "priced" and isinstance(parts, dict):
            itemized += 1
            for name, price in parts.items():
                kind = name.split(":", 1)[0]
                amounts.setdefault(kind, []).append(price)
        if event.cost_status in {"non_billable", "legacy_unknown"}:
            continue
        read, written = event.cached_input_tokens, event.cache_creation_input_tokens
        if (
            units.get("cache_status") == "invalid"
            or min(read, written) < 0
            or read + written > event.input_tokens
            or units.get("uncached_input_tokens", event.input_tokens - read - written)
            != event.input_tokens - read - written
        ):
            invalid += 1
            continue
        if event.input_tokens <= 0:
            continue
        if (
            units.get("cache_status") != "not_reported"
            and type(units.get("cached_input_tokens")) is int
            and units["cached_input_tokens"] == read
        ):
            reads.append(event)
        if (
            type(units.get("cache_creation_input_tokens")) is int
            and units["cache_creation_input_tokens"] == written
        ):
            writes.append(written)
    return dict(
        cache_reported_requests=len(reads),
        cache_hit_requests=sum(e.cached_input_tokens > 0 for e in reads),
        cache_input_tokens=sum(e.input_tokens for e in reads),
        cache_read_tokens=sum(e.cached_input_tokens for e in reads),
        cache_write_tokens=sum(writes),
        cache_write_reports=len(writes),
        cache_invalid_requests=invalid,
        cost_components={key: sum_amounts(values) for key, values in amounts.items()},
        component_requests=itemized,
        provider_reported_amount=sum_amounts(reported),
        provider_reported_requests=len(reported),
    )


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
        from app.core.money import currency_code, sum_amounts

        currency = currency_code(currency)
        args = dict(
            provider_id=provider_id, model_id=model_id, feature=feature, start_at=start_at, end_at=end_at
        )
        records = list(
            self.db.scalars(
                self._filtered_query(currency=currency, **args).where(UsageEvent.record_stage != "released")
            ).all()
        )
        events = [event for event in records if event.record_stage == "settled"]
        tokens = {
            name: sum(getattr(event, name) for event in events)
            for name in (
                "input_tokens",
                "cached_input_tokens",
                "cache_creation_input_tokens",
                "output_tokens",
                "reasoning_tokens",
                "total_tokens",
            )
        }
        unknown = self.db.scalar(
            self._filtered_query(currency=None, **args)
            .where(UsageEvent.record_stage == "settled", UsageEvent.cost_status != "non_billable")
            .with_only_columns(func.count(UsageEvent.id))
        )
        breakdown = {}
        for dimension in ("provider_id", "model_id", "feature", "day"):
            groups = {}
            for event in events:
                label = (
                    event.created_at.date().isoformat() if dimension == "day" else getattr(event, dimension)
                )
                groups.setdefault(label, []).append(event)
            breakdown[dimension] = [
                dict(
                    label=label,
                    cost_amount=sum_amounts(event.cost_amount for event in members),
                    attempts=len(members),
                    total_tokens=sum(event.total_tokens for event in members),
                    unknown_events=sum(event.cost_amount is None for event in members),
                )
                for label, members in sorted(groups.items())
            ]
        provider_names = self.resolve_provider_names(
            {event.provider_id for event in records if event.provider_id}
        )
        return UsageSummary(
            workspace_id=self.workspace_id,
            currency=currency,
            **tokens,
            **_usage_accounting(events),
            attempts=len(events),
            cost_amount=sum_amounts(event.cost_amount for event in events),
            reserved_amount=sum_amounts(event.reserved_amount for event in records),
            unpriced_events=sum(event.cost_amount is None for event in events),
            unknown_currency_events=unknown,
            remote_usage_recorded=any(event.cost_status != "non_billable" for event in events),
            breakdown=breakdown,
            provider_names=provider_names,
        )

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
        provider_id: str | None = None,
        model_id: str | None = None,
        feature: str | None = None,
        start_at: datetime | None = None,
        end_at: datetime | None = None,
    ):
        from app.core.money import currency_code
        from app.services.billing import BillingService

        if start_at and end_at and BillingService._as_utc(start_at) >= BillingService._as_utc(end_at):
            raise AppError(422, "invalid_usage_period", "Period start must precede its exclusive end")
        statement = self.usage.query().where(
            UsageEvent.currency == currency_code(currency) if currency else UsageEvent.currency.is_(None)
        )
        for name, value in (("provider_id", provider_id), ("model_id", model_id), ("feature", feature)):
            if value:
                statement = statement.where(getattr(UsageEvent, name) == value)
        if start_at:
            statement = statement.where(UsageEvent.created_at >= BillingService._as_utc(start_at))
        if end_at:
            statement = statement.where(UsageEvent.created_at < BillingService._as_utc(end_at))
        return statement
