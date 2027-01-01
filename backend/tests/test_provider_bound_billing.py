from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.config import Settings
from app.core.errors import AppError
from app.domain.models import ProviderConfig, UsageEvent, Workspace
from app.providers import litellm_prices, models_dev
from app.providers.factory import embedding_provider_for_workspace
from app.providers.remote.anthropic import AnthropicMessagesProvider
from app.providers.remote.deepseek import DeepSeekChatProvider
from app.providers.remote.openai import OpenAIResponsesProvider
from app.services.billing import MANUAL_PRICE_SOURCE, BillingQuote, BillingService
from app.services.management import UsageService


NOW = datetime(2026, 11, 23, 5, tzinfo=timezone.utc)  # Monday 13:00 in Beijing


@pytest.fixture
def billing(monkeypatch):
    monkeypatch.setattr(models_dev, 'get_snapshot', lambda: {'_meta': {'origin': 'missing'}})
    engine = create_engine('sqlite://')
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        db.add(Workspace(id='w', name='test', owner_user_id='test'))
        db.commit()
        yield BillingService(db, 'w', 'test')
    engine.dispose()


def add_provider(billing, id, url, **capabilities):
    billing.db.add(ProviderConfig(id=id, workspace_id='w', provider_type='openai_responses',
        base_url=url, display_name=id, capabilities=capabilities, remote_capability=True, enabled=True))
    billing.db.commit()


def quote(billing, provider, model, inp=0, now=NOW, **kwargs):
    return billing.preflight_model_call(provider_id=provider, model_id=model, feature='chat',
        remote_capability=True, estimated_input_tokens=inp, estimated_output_tokens=0, now=now, **kwargs)


def settle(billing, decision, usage):
    return billing.record_usage(decision, input_tokens=usage['input_tokens'], output_tokens=usage['output_tokens'],
        attempt=1, usage_units=usage)


def test_cache_write_is_included_before_reserving_and_status_queries_are_batched(billing):
    from sqlalchemy import event

    add_provider(billing, "relay", "https://relay.invalid/v1")
    billing.upsert_manual_price(provider_id="relay", model_id="m", currency="USD",
                                input_per_million="2", output_per_million="1", cache_write_per_million="8")
    billing.create_budget_policy(name="global", currency="USD", hard_limit="3")
    billing.create_budget_policy(name="model", currency="USD", model_id="m", hard_limit="20")
    billing.create_budget_policy(name="other", currency="CNY", hard_limit="20")
    now = datetime.now(timezone.utc)
    with pytest.raises(AppError) as exc:
        quote(billing, "relay", "m", 1_000_000, now=now)
    assert exc.value.status_code == 402
    decision = quote(billing, "relay", "m", 100_000, now=now)
    assert decision.projected_amount == "0.8"
    settle(billing, decision, {"input_tokens": 100_000, "cache_creation_input_tokens": 100_000, "output_tokens": 0})
    reads = []
    def record(_, __, sql, *args):
        if sql.lstrip().upper().startswith("SELECT"):
            reads.append(sql)
    bind = billing.db.get_bind()
    event.listen(bind, "before_cursor_execute", record)
    try:
        status = {p["name"]: p["spent_amount"] for p in billing.budget_statuses()}
    finally:
        event.remove(bind, "before_cursor_execute", record)
    assert status == {"global": "0.8", "model": "0.8", "other": "0"}
    assert len(reads) == 2


def test_invalid_long_tier_does_not_remove_short_price():
    tiers = litellm_prices.build_entries({"test": {
        "mode": "chat", "litellm_provider": "gemini",
        "input_cost_per_token": "0.000001", "output_cost_per_token": "0.000002",
        "input_cost_per_token_above_200k_tokens": "0.000004",
    }}, "fixture")
    assert len(tiers) == 1 and tiers[0]["conditions"]["max_input_tokens"] == 200_000


def test_litellm_exact_fallback_and_long_prompt(billing, monkeypatch, tmp_path):
    import httpx
    monkeypatch.setattr(litellm_prices, "_path", lambda: tmp_path / "prices.json")
    row = {"litellm_provider": "gemini", "mode": "chat", "input_cost_per_token": "0.000001",
           "output_cost_per_token": "2e-6", "cache_read_input_token_cost": "1e-7",
           "input_cost_per_token_above_200k_tokens": "2e-6", "output_cost_per_token_above_200k_tokens": "4e-6",
           "cache_read_input_token_cost_above_200k_tokens": "2e-7"}
    raw = {"gemini/test": row, "test": row}
    monkeypatch.setattr(litellm_prices.httpx, "get", lambda url, **kw: httpx.Response(
        200, request=httpx.Request("GET", url), json=raw))
    litellm_prices.refresh()
    raw.clear()
    with pytest.raises(ValueError):
        litellm_prices.refresh()
    assert len(litellm_prices.snapshot()["entries"]) == 2
    add_provider(billing, "gem", "https://generativelanguage.googleapis.com/v1")
    add_provider(billing, "relay", "https://relay.invalid/v1")
    assert quote(billing, "relay", "test", reserve=False).price_version_id is None
    assert quote(billing, "gem", "test-1", reserve=False).price_version_id is None
    decision = quote(billing, "gem", "test", 200000)
    assert (decision.source, decision.currency, decision.projected_amount) == ("litellm", "USD", "0.2")
    event = settle(billing, decision, {"input_tokens": 200001, "cached_input_tokens": 1, "output_tokens": 1})
    assert event.cost_amount == "0.4000042"


def test_real_cache_reports_and_manual_token_multiplier(billing):
    add_provider(billing, "relay", "https://relay.invalid/v1")
    billing.upsert_manual_price(provider_id="relay", model_id="m", currency="USD",
        input_per_million="2", output_per_million="10", cached_input_per_million="0.5",
        cache_write_per_million="3", fixed_per_call="0.01", conditions={"token_multiplier": "0.5"})
    for extra in ({"cached_tokens": 40, "cache_write_tokens": 10}, {"cached_tokens": 0}, {},
                  {"cached_tokens": 1000}, {"cached_tokens": 40, "prompt_cache_hit_tokens": 10}):
        usage = OpenAIResponsesProvider._usage_from_response({"usage": {
            "input_tokens": 100, "output_tokens": 10, **extra}})
        decision = quote(billing, "relay", "m", now=datetime.now(timezone.utc))
        event = settle(billing, decision, usage)
        if extra.get("cache_write_tokens"):
            assert event.cost_amount == "0.010125"
        if extra.get("cached_tokens") == 1000 or "prompt_cache_hit_tokens" in extra:
            assert event.cost_amount is None and event.usage_units["cache_status"] == "invalid"
    summary = UsageService(billing.db, "w").summary()
    assert (summary.cache_reported_requests, summary.cache_hit_requests, summary.cache_invalid_requests) == (2, 1, 2)
    assert (summary.cache_input_tokens, summary.cache_read_tokens, summary.cache_write_tokens) == (200, 40, 10)
    assert (summary.cost_components["cache_read"], summary.cost_components["cache_write"]) == ("0.00001", "0.000015")


def test_per_request_upstream_cost_currency_is_scoped(billing):
    usage = OpenAIResponsesProvider._usage_from_response({"usage": {
        "input_tokens": 100, "output_tokens": 2, "cost": "0.01234"}})
    add_provider(billing, "or", "https://openrouter.ai/api/v1")
    add_provider(billing, "relay", "https://relay.invalid/v1")
    event = settle(billing, quote(billing, "or", "m"), usage)
    assert (event.cost_amount, event.currency, event.cost_status) == ("0.01234", "USD", "provider_reported")
    unknown = settle(billing, quote(billing, "relay", "m"), usage)
    assert unknown.cost_amount is None and unknown.currency is None
    assert settle(billing, quote(billing, "relay", "m"), {**usage, "cost_currency": "RMB"}).currency == "CNY"


@pytest.mark.parametrize('estimate,actual,tier,amount', [
    (271999, 272001, 'long', '0.736038'),
    (272001, 272000, 'short', '0.36802'),
])
def test_gpt_actual_total_selects_frozen_tier(billing, estimate, actual, tier, amount):
    add_provider(billing, 'openai', 'https://api.openai.com/v1')
    decision = quote(billing, 'openai', 'gpt-5.6-sol', estimate, durable_reservation=True)
    restored = BillingQuote.from_snapshot(decision.snapshot())
    billing.create_price(provider_id='openai', model_id='gpt-5.6-sol', currency='USD',
        input_per_million='99', output_per_million='99', effective_at=NOW)
    event = settle(billing, restored, {'input_tokens': actual, 'output_tokens': 1, 'cached_input_tokens': 200000})
    assert event.cost_amount == amount
    assert event.pricing_snapshot['tariff_conditions']['context_tier'] == tier
    assert settle(billing, restored, {'input_tokens': 1, 'output_tokens': 1}).id == event.id


def test_openai_mixed_write_ttls_and_bad_totals(billing):
    add_provider(billing, 'openai', 'https://api.openai.com/v1')
    decision = quote(billing, 'openai', 'gpt-5.6-sol', 100)
    usage = OpenAIResponsesProvider._usage_from_response({'usage': {'input_tokens': 100, 'output_tokens': 1,
        'input_tokens_details': {'cached_tokens': 10, 'cache_write_tokens': 50,
            'cache_write_tokens_details': {'ttl_30m_tokens': 20, 'ttl_12h_tokens': 30}}}})
    event = settle(billing, decision, usage)
    assert event.cost_amount == '0.000584'
    assert event.pricing_snapshot['cost_components']['cache_write:12h'] == '0.0003'
    assert event.pricing_snapshot['cost_components']['cache_write:30m'] == '0.0001'
    another = quote(billing, 'openai', 'gpt-5.6-sol')
    assert settle(billing, another, {**usage, 'cache_creation_input_tokens': 49}).cost_status == 'unpriced_units'


@pytest.mark.parametrize('cache_fields,cached,status', [
    ({'prompt_tokens_details': {'cached_tokens': 1024}}, 1024, 'reported_hit'),
    ({'cached_tokens': 0}, 0, 'reported_zero'),
    ({}, 0, 'not_reported'),
])
def test_dashscope_cache_usage_reaches_billing(billing, cache_fields, cached, status):
    import json
    import httpx
    from app.providers.remote.dashscope import DashScopeNativeProvider

    origin = 'https://dashscope.aliyuncs.com/api/v1'
    add_provider(billing, 'bailian', origin, region='cn-beijing')
    def generate(request):
        assert request.url.path.endswith('/generation') and request.headers['X-DashScope-SSE'] == 'enable'
        chunk = {'output': {'choices': [{'message': {'content': 'ok'}, 'finish_reason': 'stop'}]},
                 'usage': {'input_tokens': 1400, 'output_tokens': 4, **cache_fields}}
        return httpx.Response(200, text=f'data: {json.dumps(chunk)}\n\n')

    adapter = DashScopeNativeProvider(provider_id='bailian', model_id='qwen3.8-max', base_url=origin,
                                      api_key='fixture', transport=httpx.MockTransport(generate))
    assert ''.join(adapter.stream_answer('hello')) == 'ok'
    event = settle(billing, quote(billing, 'bailian', 'qwen3.8-max', 1400), adapter.last_usage)
    assert (event.input_tokens, event.cached_input_tokens) == (1400, cached)
    assert event.usage_units['cache_status'] == status
    assert ('cached_input_tokens' in event.usage_units) is (status != 'not_reported')


def test_compatible_cache_creation_aliases_are_not_added_together():
    from app.providers.remote.openai import OpenAICompatibleChatProvider

    usage = OpenAICompatibleChatProvider._usage_from_chat_chunk({
        'prompt_tokens': 2304, 'completion_tokens': 128, 'prompt_tokens_details': {
            'cached_tokens': 0, 'cache_write_tokens': 2048, 'cache_creation_input_tokens': 2048,
            'cache_creation': {'ephemeral_5m_input_tokens': 2048, 'ephemeral_1h_input_tokens': 0},
        },
    })
    assert usage['input_tokens'] == 2304 and usage['cached_input_tokens'] == 0
    assert usage['cache_creation_input_tokens'] == 2048
    assert usage['cache_write_tokens_by_ttl'] == {'5m': 2048, '1h': 0}


@pytest.mark.parametrize('model,inp,tier', [
    ('claude-haiku-5-5', 100000, 'short'), ('claude-haiku-5-5', 100001, 'long'),
    ('claude-sonnet-4-6', 300000, None), ('claude-opus-5-5', 100, None),
])
def test_claude_cumulative_usage_and_model_rates(billing, model, inp, tier):
    add_provider(billing, 'anthropic', 'https://api.anthropic.com/v1')
    native = {'input_tokens': inp - 70, 'cache_read_input_tokens': 20, 'cache_creation_input_tokens': 50,
        'cache_creation': {'ephemeral_5m_input_tokens': 20, 'ephemeral_1h_input_tokens': 30}}
    adapter = AnthropicMessagesProvider.__new__(AnthropicMessagesProvider)
    adapter.last_usage = {}
    adapter._merge_usage(native)
    adapter._merge_usage(native)
    adapter._merge_usage({'output_tokens': 5})
    assert adapter.last_usage['input_tokens'] == inp
    assert adapter.last_usage['cache_write_tokens_by_ttl'] == {'5m': 20, '1h': 30}
    event = settle(billing, quote(billing, 'anthropic', model), adapter.last_usage)
    assert event.cost_status == 'priced'
    assert event.pricing_snapshot['tariff_conditions'].get('context_tier') == tier
    if model == 'claude-opus-5-5':
        assert event.pricing_snapshot['cost_components']['cache_read'] == '0.000004'


def test_deepseek_and_beijing_daily_and_holiday_windows(billing):
    add_provider(billing, 'deepseek', 'https://api.deepseek.com', billing_holiday_calendar_years=[2026],
        billing_holidays=['2026-10-01'])
    add_provider(billing, 'beijing', 'https://dashscope.aliyuncs.com/compatible-mode/v1', region='cn-beijing')
    usage = DeepSeekChatProvider._usage_from_chunk({'prompt_tokens': 100000, 'completion_tokens': 10000,
        'prompt_cache_hit_tokens': 80000, 'prompt_cache_miss_tokens': 20000})
    for provider, model, when, expected in [
        ('deepseek', 'deepseek-flash', NOW, '0.0616'),
        ('deepseek', 'deepseek-flash', NOW.replace(hour=6), '0.1232'),
        ('deepseek', 'deepseek-flash', NOW.replace(hour=4), '0.0616'),
        ('beijing', 'deepseek-v4.1-flash', NOW, '0.1232'),
        ('beijing', 'deepseek-v4.1-flash-1017', datetime(2026, 11, 10, 15, 59, tzinfo=timezone.utc), None),
        ('beijing', 'deepseek-v4.1-flash-1017', datetime(2026, 11, 10, 16, tzinfo=timezone.utc), '0.0616'),
    ]:
        event = settle(billing, quote(billing, provider, model, now=when), usage)
        assert (event.currency, event.cost_amount) == ('CNY', expected)
    # Holiday behavior is independent of the version's effective date.
    holiday = datetime(2026, 10, 1, 2, tzinfo=timezone.utc)
    from types import SimpleNamespace
    assert BillingService._price_multiplier(SimpleNamespace(conditions={
        'time_zone': 'Asia/Shanghai', 'peak_windows': ['09:00-12:00'], 'peak_multiplier': '2',
        'peak_excluded_dates': ['2026-10-01'], 'peak_weekdays': list(range(5)),
    }), holiday) == '1'


def test_gemini_context_and_model_default_on_relay(billing):
    add_provider(billing, 'google', 'https://generativelanguage.googleapis.com/v1beta/openai')
    add_provider(billing, 'relay', 'https://relay.invalid/v1')
    model = 'gemini-3.1-pro-preview'
    d = quote(billing, 'google', model, 200000)
    assert d.input_per_million == '2'
    assert settle(billing, d, {'input_tokens': 200001, 'output_tokens': 1}).cost_amount == '0.800022'
    default = quote(billing, 'relay', model)
    assert default.tariff_conditions['catalog_provider_key'] == 'google'
    assert default.tariff_conditions['model_default'] is True
    assert settle(billing, default, {'input_tokens': 200001, 'output_tokens': 1}).cost_amount == '0.800022'


def test_same_model_fallback_has_its_own_channel_tariff(billing, monkeypatch):
    raw = {'alibaba-cn': {'models': {'shared': {'id': 'shared', 'cost': {'input': 1, 'output': 0}}}},
           'alibaba': {'models': {'shared': {'id': 'shared', 'cost': {'input': 9, 'output': 0}}}}}
    snapshot = models_dev.build_snapshot(raw, origin='test', fetched_at=NOW.isoformat())
    monkeypatch.setattr(models_dev, 'get_snapshot', lambda: snapshot)
    add_provider(billing, 'beijing', 'https://dashscope.aliyuncs.com', pricing_provider_key='qwen')
    add_provider(billing, 'international', 'https://dashscope-intl.aliyuncs.com', pricing_provider_key='qwen')
    add_provider(billing, 'unbound', 'https://relay.invalid', pricing_provider_key='qwen')
    first = quote(billing, 'beijing', 'shared')
    second = quote(billing, 'international', 'shared')
    billing.record_usage(first, input_tokens=0, output_tokens=0, attempt=1, usage_reported=False)
    event = settle(billing, second, {'input_tokens': 1000000, 'output_tokens': 0})
    assert (first.input_per_million, event.provider_id, event.cost_amount) == ('1', 'international', '9')
    assert quote(billing, 'unbound', 'shared').price_version_id is None
    assert models_dev.price_entry_for_model('shared', 0, provider_key='qwen') is None


def test_missing_holiday_calendar_keeps_currency_and_limits_budget_scope(billing):
    add_provider(billing, 'deepseek', 'https://api.deepseek.com')
    billing.create_budget_policy(name='USD cap', currency='USD', hard_limit='0')
    peak = datetime(2028, 11, 20, 6, tzinfo=timezone.utc)
    decision = quote(billing, 'deepseek', 'deepseek-flash', 1000, now=peak)
    assert (decision.currency, decision.price_version_id, decision.projected_amount) == ('CNY', None, None)
    event = settle(billing, decision, {'input_tokens': 1000, 'output_tokens': 10})
    assert (event.currency, event.cost_amount) == ('CNY', None)
    summary = UsageService(billing.db, 'w').summary(currency='CNY')
    assert (summary.unpriced_events, summary.unknown_currency_events) == (1, 0)
    billing.create_budget_policy(name='CNY cap', currency='CNY', hard_limit='10')
    with pytest.raises(AppError) as exc:
        quote(billing, 'deepseek', 'deepseek-flash', 1000, now=peak)
    assert exc.value.code == 'usage_price_required'


def test_relay_astra_stays_on_exact_model_and_uses_actual_tier(billing):
    add_provider(billing, "relay", "https://relay.invalid/v1")
    decision = quote(billing, "relay", "gpt-6.3-astra", 100)
    assert decision.tariff_conditions["catalog_provider_key"] == "openai"
    assert decision.for_input(272000).input_per_million == "8"
    event = settle(billing, decision, {"input_tokens": 272001, "cached_input_tokens": 200000,
        "cache_creation_input_tokens": 1000, "cache_write_tokens_by_ttl": {"12h": 1000}, "output_tokens": 1})
    assert event.cost_amount == "1.336076"
    assert event.pricing_snapshot["tariff_conditions"]["context_tier"] == "long"
    assert quote(billing, "relay", "gpt-6.3-astra-unknown", reserve=False).price_version_id is None


@pytest.mark.parametrize("when,expected", [
    (NOW.replace(hour=1), "0.1232"), (NOW.replace(hour=4), "0.0616"),
    (NOW.replace(hour=6), "0.1232"), (NOW.replace(hour=10), "0.0616"),
    (datetime(2026, 12, 20, 2, tzinfo=timezone.utc), "0.0616"),
    (datetime(2027, 1, 1, 2, tzinfo=timezone.utc), "0.0616"),
])
def test_relay_deepseek_peak_windows_and_holidays(billing, when, expected):
    add_provider(billing, "relay", "https://relay.invalid/v1")
    d = quote(billing, "relay", "deepseek-v4.1-flash", now=when)
    assert d.currency == "CNY"
    assert settle(billing, d, {"input_tokens": 100000, "output_tokens": 10000,
                                "cached_input_tokens": 80000}).cost_amount == expected


def test_model_default_respects_provider_and_currency(billing, monkeypatch):
    name = "deepseek-v4.1-flash"
    add_provider(billing, "relay", "https://relay.invalid/v1", billing_currency="USD")
    d = quote(billing, "relay", name, now=NOW.replace(hour=1))
    assert d.currency == "USD"
    assert settle(billing, d, {"input_tokens": 100000, "output_tokens": 10000,
                               "cached_input_tokens": 80000}).cost_amount == "0.01848"
    raw = {key: {"models": {"gpt-test": {"id": "gpt-test", "cost": {"input": cost, "output": 1}}}}
           for key, cost in (("openai", 8), ("specific", 3), ("unrelated", 1))}
    snapshot = models_dev.build_snapshot(raw, origin="test", fetched_at=NOW.isoformat())
    monkeypatch.setattr(models_dev, "get_snapshot", lambda: snapshot)
    add_provider(billing, "specific", "https://specific.invalid", pricing_provider_key="specific")
    assert quote(billing, "specific", "gpt-test", reserve=False).input_per_million == "3"
    assert quote(billing, "relay", "gpt-test", reserve=False).input_per_million == "8"


def test_backfill_uses_historical_currency_before_current_binding(billing):
    add_provider(billing, "relay", "https://relay.invalid/v1", billing_currency="USD")
    for currency in (None, "USD", "CNY"):
        billing.db.add(UsageEvent(workspace_id="w", provider_id="relay", model_id="deepseek-v4.1-flash",
            feature="chat", created_at=NOW.replace(hour=1), input_tokens=100000, cached_input_tokens=80000,
            output_tokens=10000, total_tokens=110000, currency=currency))
    billing.db.commit()
    assert billing.backfill_prices() == {"updated": 3, "USD": 2, "CNY": 1, "missing_usage": 0, "missing_price": 0}
    usage = UsageService(billing.db, "w")
    assert usage.summary(currency="CNY").cost_amount == "0.1232"
    assert usage.summary(currency="USD").cost_amount == "0.03696"
    assert billing.db.get(ProviderConfig, "relay").capabilities["billing_currency"] == "USD"


def test_price_backfill_updates_aggregates_once_and_preserves_paid_rows(billing):
    add_provider(billing, "relay", "https://relay.invalid/v1")
    billing.create_budget_policy(name="CNY", currency="CNY", hard_limit="20")
    def row(at, **values):
        event = UsageEvent(workspace_id="w", provider_id="relay", model_id="deepseek-v4.1-flash",
            feature="chat", created_at=at, input_tokens=100000, cached_input_tokens=80000, output_tokens=10000,
            total_tokens=110000, **values)
        billing.db.add(event)
        return event
    peak = row(NOW.replace(hour=6), reserved_amount="1", pricing_snapshot={"remote_request_id": "preserve"})
    row(NOW, archived_at=NOW)
    row(NOW, cost_status="interrupted_usage_missing")
    row(NOW, usage_units={"cache_conflict": True})
    row(NOW, pricing_snapshot={"provider_report_issue": "currency_missing"})
    row(NOW, record_stage="reserved")
    paid = row(NOW, cost_amount="3", cost_status="provider_reported", currency="CNY")
    billing.db.commit()
    assert billing.backfill_prices(unknown_currency=True, archived="exclude")["updated"] == 1
    assert peak.reserved_amount is None and peak.pricing_snapshot["remote_request_id"] == "preserve"
    assert peak.pricing_snapshot["tariff_conditions"]["time_band"] == "peak"
    assert billing.backfill_prices()["updated"] == 1
    assert billing.backfill_prices()["updated"] == 0
    assert paid.cost_amount == "3"
    totals = UsageService(billing.db, "w").summary(currency="CNY")
    assert (totals.cost_amount, totals.unknown_currency_events, totals.attempts) == ("3.1848", 3, 3)
    assert billing.budget_statuses(now=NOW)[0]["spent_amount"] == "3.1848"


def test_sub2api_public_group_import_tiers_peak_manual_and_removal(billing, monkeypatch):
    import httpx
    from app.services import sub2api_pricing as upstream
    add_provider(billing, "relay", "https://relay.invalid/v1")
    name = "gpt-6.3-astra"
    def serve(request):
        assert str(request.url) == "https://relay.invalid/api/v1/model-plaza"
        assert "authorization" not in request.headers
        return httpx.Response(200, json={"code": 0, "data": {"groups": [{
            "id": 1, "name": "basic", "rate_multiplier": 0.5, "models": [{
                "name": name, "time_pricing": {"timezone": "Asia/Shanghai", "weekdays_only": True,
                    "periods": [{"start_time": "14:00", "end_time": "18:00", "multiplier": 3}]},
                "pricing": {"billing_mode": "token", "intervals": [
                    {"min_tokens": 0, "max_tokens": 100, "input_price": 0.000002, "output_price": 0.000003},
                    {"min_tokens": 100, "input_price": 0.000004, "output_price": 0.000006}]}}]}]}})
    monkeypatch.setattr(upstream, "PinnedMCPTransport", lambda *a, **kw: httpx.MockTransport(serve))
    assert upstream.sync_prices(billing, "relay", None, "UTC", False)["groups"][0]["id"] == 1
    assert upstream.sync_prices(billing, "relay", 1, "UTC", False)["imported"] == 1
    cards = upstream.imported_prices(billing)
    assert len(cards) == 2 and all("endpoint" not in card["conditions"] for card in cards)
    future = datetime(2027, 1, 4, 6, tzinfo=timezone.utc)
    decision = quote(billing, "relay", name, 100, now=future)
    assert decision.source == "sub2api" and decision.projected_amount == "0.0003"
    assert settle(billing, decision, {"input_tokens": 101, "output_tokens": 1}).cost_amount == "0.000615"
    with pytest.raises(AppError):
        upstream.sync_prices(billing, "relay", 99, "UTC", False)
    assert quote(billing, "relay", name, now=future, reserve=False).source == "sub2api"
    manual = billing.upsert_manual_price(provider_id="relay", model_id=name, currency="USD",
                                        input_per_million="7", output_per_million="9")
    assert quote(billing, "relay", name, now=future, reserve=False).source == MANUAL_PRICE_SOURCE
    billing.remove_manual_price(manual["id"])
    upstream.sync_prices(billing, "relay", None, "UTC", True)
    assert quote(billing, "relay", name, now=future, reserve=False).input_per_million == "8"


def test_sub2api_login_uses_only_confirmed_endpoint_and_user_multiplier(billing, monkeypatch):
    import httpx
    from app.services import sub2api_pricing as upstream
    endpoint = "https://relay.invalid/v1"
    add_provider(billing, "relay", endpoint)
    def serve(request):
        assert str(request.url) == "https://relay.invalid/api/v1/model-plaza"
        assert request.headers["Authorization"] == "Bearer session"
        return httpx.Response(200, json={"code": 0, "data": {"groups": [{
            "id": 1, "name": "tier", "rate_multiplier": 2, "user_rate_multiplier": 0, "models": []}]}})
    monkeypatch.setattr(upstream, "PinnedMCPTransport", lambda *a, **kw: httpx.MockTransport(serve))
    with pytest.raises(AppError, match="服务地址"):
        upstream.sync_prices(billing, "relay", None, "UTC", False, token="session", expected_endpoint="https://old")
    result = upstream.sync_prices(billing, "relay", None, "UTC", False, token="session", expected_endpoint=endpoint)
    assert result["groups"][0]["multiplier"] == "0"


def test_second_precision_midnight_window():
    from app.services.sub2api_pricing import _window
    rule = _window("23:59:30", "00:00:00", "2", "UTC")
    midnight = NOW.replace(hour=0)
    assert BillingService._time_multiplier(rule, midnight) == "1"
    assert BillingService._time_multiplier(rule, NOW.replace(hour=23, minute=59, second=30)) == "2"


def test_beijing_dashscope_embedding_uses_reviewed_cny_card_only_on_direct_endpoint(billing):
    add_provider(billing, 'beijing', 'https://dashscope.aliyuncs.com/compatible-mode/v1')
    add_provider(billing, 'intl', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1')
    add_provider(billing, 'relay', 'https://relay.invalid/v1', pricing_provider_key='alibaba-cn')
    for provider_id, currency, amount in [('beijing', 'CNY', '0.0005'), ('intl', None, None), ('relay', None, None)]:
        decision = billing.preflight_model_call(provider_id=provider_id, model_id='text-embedding-v4',
            feature='memory_embedding', estimated_input_tokens=1000, estimated_output_tokens=0,
            remote_capability=True, now=NOW)
        event = settle(billing, decision, {'input_tokens': 1000, 'output_tokens': 0})
        assert (event.currency, event.cost_amount) == (currency, amount)


@pytest.mark.parametrize('url,model,remote', [
    ('http://127.0.0.1:11434/v1', 'qwen3-embedding:0.6b', False),
    ('http://127.0.0.1:11434/v1', 'embedding:cloud', True),
    ('https://ollama.example/v1', 'qwen3-embedding:0.6b', True),
])
def test_local_ollama_embedding_is_non_billable(billing, url, model, remote):
    billing.db.add(ProviderConfig(id='ollama', workspace_id='w', provider_type='ollama_embedding',
        base_url=url, display_name='Ollama', capabilities={}, remote_capability=True, enabled=True))
    billing.db.commit()
    provider = embedding_provider_for_workspace(billing.db, 'w', Settings(), provider_id='ollama', model_id=model)
    decision = billing.preflight_model_call(provider_id=provider.provider_id, model_id=provider.model_id,
        feature='memory_embedding', estimated_input_tokens=100, estimated_output_tokens=0,
        remote_capability=provider.remote_capability, now=NOW)
    event = settle(billing, decision, {'input_tokens': 100, 'output_tokens': 0})
    assert (event.cost_status, event.cost_amount) == (('unpriced', None) if remote else ('non_billable', '0'))


@pytest.mark.parametrize('raw_amount,raw_currency,currency,issue', [
    ('0.125', None, None, 'currency_missing'),
    ('0.125', 'EUR', None, 'currency_unsupported'),
    ('NaN', 'CNY', 'CNY', 'amount_invalid'),
    (None, 'CNY', 'CNY', 'amount_missing'),
])
def test_incomplete_supplier_report_settles_as_unknown_and_can_be_corrected(billing, raw_amount, raw_currency, currency, issue):
    add_provider(billing, 'search', 'https://search.invalid', billing_currency='USD')
    billing.create_price(provider_id='search', model_id='web-search', feature='web_search',
        currency='USD', input_per_million='0', output_per_million='0', fixed_per_call='0.25',
        effective_at=NOW, source=MANUAL_PRICE_SOURCE)
    decision = billing.preflight_model_call(provider_id='search', model_id='web-search', feature='web_search',
        estimated_input_tokens=0, estimated_output_tokens=0, remote_capability=True, now=NOW)
    assert decision.projected_amount == '0.25'
    event = billing.record_usage(decision, input_tokens=0, output_tokens=0, attempt=1,
        usage_reported=False, provider_reported_cost_amount=raw_amount, provider_reported_currency=raw_currency)
    assert (event.currency, event.cost_amount, event.record_stage, event.reserved_amount) == (currency, None, 'settled', None)
    assert event.pricing_snapshot['provider_report_issue'] == issue
    corrected = billing.record_usage(decision, input_tokens=0, output_tokens=0, attempt=1,
        usage_reported=False, provider_reported_cost_amount='0.125', provider_reported_currency='RMB')
    assert (corrected.id, corrected.currency, corrected.cost_amount) == (event.id, 'CNY', '0.125')
