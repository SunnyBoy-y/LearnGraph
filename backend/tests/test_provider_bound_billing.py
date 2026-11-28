from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.database import Base
from app.domain.models import ProviderConfig, Workspace
from app.providers import models_dev
from app.providers.remote.anthropic import AnthropicMessagesProvider
from app.providers.remote.deepseek import DeepSeekChatProvider
from app.providers.remote.openai import OpenAIResponsesProvider
from app.services.billing import BillingQuote, BillingService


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
            'cache_write_tokens_details': {'30m': 20, '12h': 30}}}})
    event = settle(billing, decision, usage)
    assert event.cost_amount == '0.000584'
    assert event.pricing_snapshot['cost_components']['cache_write:12h'] == '0.0003'
    assert event.pricing_snapshot['cost_components']['cache_write:30m'] == '0.0001'
    another = quote(billing, 'openai', 'gpt-5.6-sol')
    assert settle(billing, another, {**usage, 'cache_creation_input_tokens': 49}).cost_status == 'unpriced_units'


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


def test_gemini_context_and_no_direct_rates_on_relay(billing):
    add_provider(billing, 'google', 'https://generativelanguage.googleapis.com/v1beta/openai')
    add_provider(billing, 'relay', 'https://relay.invalid/v1')
    model = 'gemini-3.1-pro-preview'
    d = quote(billing, 'google', model, 200000)
    assert d.input_per_million == '2'
    assert settle(billing, d, {'input_tokens': 200001, 'output_tokens': 1}).cost_amount == '0.800022'
    assert quote(billing, 'relay', model).price_version_id is None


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
