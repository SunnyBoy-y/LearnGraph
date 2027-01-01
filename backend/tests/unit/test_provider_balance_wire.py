import httpx
import pytest

from app.domain.schemas.management import ProviderBalanceInfoView
from app.providers.remote.balance import ProviderBalanceError, fetch_dashscope_balance


def query(data, *, success=True):
    def reply(request):
        assert request.url.host == 'business.aliyuncs.com'
        assert request.url.params['Action'] == 'QueryAccountBalance'
        return httpx.Response(200, json={'Success': success, 'Code': '200', 'Data': data})

    return fetch_dashscope_balance(access_key_id='fixture-id', access_key_secret='fixture-secret',
                                   transport=httpx.MockTransport(reply))


@pytest.mark.parametrize('currency', ['CNY', 'USD', 'JPY'])
def test_aliyun_reports_cash_not_credit_and_keeps_currency(currency):
    report = query({'AvailableAmount': '0', 'Currency': currency, 'CreditAmount': '1200',
                    'AvailableCashAmount': '-2.75', 'CashAmount': '999'})
    assert not report.is_available
    info = ProviderBalanceInfoView.model_validate(report.infos[0], from_attributes=True)
    assert info.currency == currency and info.total_balance == '0.00'
    assert info.topped_up_balance == '-2.75' and info.granted_balance is None


@pytest.mark.parametrize('data,success', [
    ({'AvailableAmount': '12.34'}, False), ({'AvailableAmount': 'NaN'}, True),
    ({'AvailableAmount': 'Infinity'}, True), ({'AvailableAmount': '12.34', 'Currency': 'unknown'}, True),
    ({'CreditAmount': '10'}, True),
])
def test_aliyun_does_not_cache_failed_or_invalid_amount(data, success):
    with pytest.raises(ProviderBalanceError):
        query(data, success=success)
