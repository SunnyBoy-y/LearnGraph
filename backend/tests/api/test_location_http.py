import time
from datetime import datetime, timezone

from app.providers import realtime_information as info
from app.services import location


BASE = '/api/v1'


def test_location_preferences_and_weather_are_device_scoped(client, register_user, auth_headers, monkeypatch):
    token, workspace, _, _ = register_user()
    other_token, other_workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    other = auth_headers(other_token, other_workspace)
    phone = BASE + '/user-preferences/location/phone'
    desktop = BASE + '/user-preferences/location/desktop'
    defaults = {'value': {'allow_ip': True, 'allow_device': True, 'manual': None}, 'revision': 0}
    assert client.get(phone, headers=headers).json() == defaults
    assert client.patch(phone, headers=headers, json={'allow_ip': False, 'allow_device': False}).status_code == 200
    assert client.get(phone, headers=other).json() == defaults
    assert client.get(desktop, headers=headers).json() == defaults
    session = client.post(BASE + '/sessions', headers=headers, json={'title': '天气'}).json()
    path = f'{BASE}/sessions/{session["id"]}/location/weather'
    payload = {'client_id': 'phone', 'device': {'source': 'browser', 'latitude': 30.274123, 'longitude': 120.155123, 'accuracy_meters': 12, 'timestamp': int(time.time() * 1000)}}
    requests = []

    def source(url, params):
        requests.append((url, params))
        if 'geocoding' in url:
            return {'results': [{'name': '北京', 'latitude': 39.9, 'longitude': 116.4, 'country_code': 'CN'}]}
        return {'timezone': 'UTC', 'current': {'time': datetime.now(timezone.utc).isoformat(), 'temperature_2m': 18},
                'daily': {'time': ['2026-11-28'], 'weather_code': [2], 'temperature_2m_max': [21], 'temperature_2m_min': [12], 'precipitation_probability_max': [20]}}

    monkeypatch.setattr(info, '_json', source)
    info._geocode.cache_clear()
    try:
        assert client.post(path, headers=other, json=payload).status_code in (403, 404)
        missing = client.post(path, headers=headers, json=payload)
        assert missing.status_code == 422
        assert missing.json()['error']['code'] == 'location_required'
        assert not requests
        assert client.patch(phone, headers=headers, json={'device': payload['device']}).status_code == 422
        bad_payload = {**payload, 'device': {**payload['device'], 'latitude': 123.456789}}
        invalid = client.post(path, headers=headers, json=bad_payload)
        assert invalid.status_code == 422
        assert '123.456789' not in invalid.text
        invalid_stream = client.post(f'{BASE}/sessions/{session["id"]}/messages/stream', headers=headers,
                                     json={'client_location': bad_payload})
        assert invalid_stream.status_code == 422
        assert '123.456789' not in invalid_stream.text and '120.155123' not in invalid_stream.text

        device_result = client.post(path, headers=headers, json={**payload, 'client_id': 'desktop'})
        assert device_result.status_code == 200, device_result.text
        assert device_result.json()['location_source'] == 'browser'
        assert device_result.headers['cache-control'] == 'no-store'
        assert requests[-1][1]['latitude'] == 30.27 and requests[-1][1]['longitude'] == 120.16
        assert '30.27' not in device_result.text and '120.16' not in device_result.text

        manual = {'city': '北京', 'country_code': 'CN'}
        result = client.post(path, headers=headers, json={**payload, 'manual': manual})
        assert result.json()['location_source'] == 'manual'
        assert client.get(phone, headers=headers).json()['value']['manual'] is None  # One-off override does not write.
        saved = client.patch(phone, headers=headers, json={'manual': manual})
        assert saved.json()['value'] == {'allow_ip': False, 'allow_device': False, 'manual': manual}
        assert client.post(path, headers=headers, json=payload).json()['location_source'] == 'manual'
        assert client.patch(phone, headers=headers, json={'manual': None}).json()['value']['manual'] is None
    finally:
        info._geocode.cache_clear()


def test_expired_or_denied_device_falls_back_without_exposing_ip(monkeypatch):
    now = int(time.time() * 1000)
    monkeypatch.setattr(location, '_ip_row', lambda ip: '中国|浙江省|杭州市|运营商|CN')
    stale = location.DeviceLocation(source='browser', latitude=1, longitude=2, accuracy_meters=100, timestamp=now - 301_000)
    request = location.LocationRequest(client_id='phone', device=stale)
    resolver = location.LocationResolver(request, location.LocationPreferences(), '1.1.1.1')
    result = info.execute_information_tool('get_user_location', {}, resolver=resolver)['location']
    assert result['source'] == 'ip' and result['city'] == '杭州市'
    assert 'ip' not in result and 'latitude' not in result
    resolver = location.LocationResolver(request, location.LocationPreferences(allow_ip=False), '1.1.1.1')
    assert resolver.resolve() is None


def test_ip2region_parses_v2_and_v3_layouts_and_ignores_private(monkeypatch):
    cases = [
        ('中国|浙江省|杭州市|电信', ('中国', '浙江省', '杭州市', 'CN', 'city')),
        ('中国|0|浙江省|杭州市|电信', ('中国', '浙江省', '杭州市', 'CN', 'city')),
        ('中国|浙江省|杭州市|电信|CN', ('中国', '浙江省', '杭州市', 'CN', 'city')),
        ('中国|香港|0|电讯盈科', ('中国', '香港', None, None, 'country')),
        ('新加坡|0|新加坡|Cloudflare|SG', ('新加坡', None, '新加坡', 'SG', 'city')),
        ('美国|0|加利福尼亚|洛杉矶|0', ('美国', '加利福尼亚', '洛杉矶', None, 'city')),
    ]
    for row, expected in cases:
        monkeypatch.setattr(location, '_ip_row', lambda _ip, r=row: r)
        estimated = location.estimate_ip('1.1.1.1')
        assert estimated is not None, row
        assert (estimated.country, estimated.region, estimated.city, estimated.country_code, estimated.precision) == expected

    for empty_row in ('0|0|0|内网IP|内网IP', '内网IP|0|0|内网IP', ''):
        monkeypatch.setattr(location, '_ip_row', lambda _ip, r=empty_row: r)
        assert location.estimate_ip('1.1.1.1') is None


def test_prefer_device_weather_does_not_overwrite_saved_manual_city(client, register_user, auth_headers, monkeypatch):
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    phone = BASE + '/user-preferences/location/phone'
    manual = {'city': '北京', 'country_code': 'CN'}
    assert client.patch(phone, headers=headers, json={'manual': manual}).status_code == 200
    session = client.post(BASE + '/sessions', headers=headers, json={'title': '天气'}).json()
    path = f'{BASE}/sessions/{session["id"]}/location/weather'
    now = int(time.time() * 1000)

    def source(url, params):
        if 'geocoding' in url:
            return {'results': [{'name': '北京', 'latitude': 39.9, 'longitude': 116.4, 'country_code': 'CN'}]}
        return {'timezone': 'UTC', 'current': {'time': datetime.now(timezone.utc).replace(tzinfo=None).isoformat(), 'temperature_2m': 20},
                'daily': {'time': ['2026-11-28'], 'weather_code': [0], 'temperature_2m_max': [22], 'temperature_2m_min': [11], 'precipitation_probability_max': [10]}}

    monkeypatch.setattr(info, '_json', source)
    info._geocode.cache_clear()
    try:
        res = client.post(path, headers=headers, json={
            'client_id': 'phone',
            'prefer_device': True,
            'device': {'source': 'browser', 'latitude': 31.234, 'longitude': 121.474, 'accuracy_meters': 30, 'timestamp': now},
        })
        assert res.status_code == 200, res.text
        assert res.json()['location_source'] == 'browser'
        assert client.get(phone, headers=headers).json()['value']['manual'] == manual
    finally:
        info._geocode.cache_clear()


def test_agent_runtime_emits_location_request_and_weather_widgets(monkeypatch):
    from app.services.agent_runtime import AgentToolRuntime

    runtime = AgentToolRuntime.__new__(AgentToolRuntime)
    runtime.extensions = None
    runtime.settings = None
    runtime.can_manage_providers = False

    empty_resolver = location.LocationResolver(
        location.LocationRequest(client_id='phone'),
        location.LocationPreferences(allow_ip=False, allow_device=False),
        None,
    )
    _, meta, _ = runtime.execute(
        {'id': 'call-1', 'function': {'name': 'get_weather', 'arguments': '{}'}},
        allowed_domains=[],
        chat_session_id='sess-1',
        assistant_message_id='msg-1',
        assistant_version_id='ver-1',
        location_resolver=empty_resolver,
    )
    assert meta['status'] == 'failed'
    assert meta['native_widget']['widget'] == 'location.request'
    assert meta['native_widget']['resource'] == {'session_id': 'sess-1', 'purpose': 'weather'}

    _, loc_meta, _ = runtime.execute(
        {'id': 'call-2', 'function': {'name': 'get_user_location', 'arguments': '{}'}},
        allowed_domains=[],
        chat_session_id='sess-1',
        assistant_message_id='msg-1',
        assistant_version_id='ver-1',
        location_resolver=empty_resolver,
    )
    assert loc_meta['status'] == 'failed'
    assert loc_meta['native_widget']['widget'] == 'location.request'
    assert loc_meta['native_widget']['resource'] == {'session_id': 'sess-1', 'purpose': 'location'}

    manual_resolver = location.LocationResolver(
        location.LocationRequest(client_id='phone'),
        location.LocationPreferences(manual=location.CitySelection(city='杭州', country_code='CN')),
        None,
    )
    def source(url, params):
        if 'geocoding' in url:
            return {'results': [{'name': '杭州', 'latitude': 30.27, 'longitude': 120.15, 'country_code': 'CN'}]}
        return {'timezone': 'UTC', 'current': {'time': datetime.now(timezone.utc).replace(tzinfo=None).isoformat(), 'temperature_2m': 18},
                'daily': {'time': ['2026-11-28'], 'weather_code': [2], 'temperature_2m_max': [21], 'temperature_2m_min': [13], 'precipitation_probability_max': [20]}}

    monkeypatch.setattr(info, '_json', source)
    info._geocode.cache_clear()
    try:
        _, weather_meta, _ = runtime.execute(
            {'id': 'call-3', 'function': {'name': 'get_weather', 'arguments': '{}'}},
            allowed_domains=[],
            chat_session_id='sess-1',
            assistant_message_id='msg-1',
            assistant_version_id='ver-1',
            location_resolver=manual_resolver,
        )
        assert weather_meta['status'] == 'completed'
        assert weather_meta['native_widget']['widget'] == 'card.service'
        assert weather_meta['native_widget']['snapshot']['kind'] == 'weather'
        assert weather_meta['native_widget']['snapshot']['location_source'] == 'manual'
        assert weather_meta['native_widget']['resource'] == {'session_id': 'sess-1'}
    finally:
        info._geocode.cache_clear()


def test_location_city_search_returns_candidates_with_country_metadata(client, register_user, auth_headers, monkeypatch):
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    assert client.get(BASE + '/location/cities', params={'q': '杭州'}).status_code == 401

    def source(url, params):
        assert 'geocoding' in url
        if params['name'] == '杭州市':
            return {'results': []}
        return {
            'results': [
                {'name': '杭州', 'country_code': 'cn', 'country': '中国', 'admin1': '浙江省', 'latitude': 30.27, 'longitude': 120.15},
                {'name': '杭州', 'country_code': 'CN', 'country': '中国', 'admin1': '浙江省', 'latitude': 30.28, 'longitude': 120.16},
                {'name': '杭州', 'country_code': 'US', 'country': '美国', 'admin1': 'California', 'latitude': 34.0, 'longitude': -118.0},
                {'name': 'X', 'country_code': 'CN', 'country': '中国'},
            ]
        }

    monkeypatch.setattr(info, '_json', source)
    info._search_cities_cached.cache_clear()
    try:
        res = client.get(BASE + '/location/cities', params={'q': '杭州市', 'limit': 5}, headers=headers)
        assert res.status_code == 200, res.text
        assert res.headers['cache-control'] == 'no-store'
        assert res.json() == {
            'items': [
                {'city': '杭州', 'country_code': 'CN', 'country': '中国', 'admin1': '浙江省'},
                {'city': '杭州', 'country_code': 'US', 'country': '美国', 'admin1': 'California'},
            ]
        }
    finally:
        info._search_cities_cached.cache_clear()
