BASE = '/api/v1'


def test_personal_preferences_are_durable_and_isolated(client, register_user, auth_headers):
    token, workspace, _, _ = register_user()
    other_token, other_workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    other = auth_headers(other_token, other_workspace)
    display = BASE + '/user-preferences/chat-display'
    assert client.get(display, headers=headers).json() == {'value': {'stream_stats': True, 'cache_hit': True}, 'revision': 0}
    assert client.patch(display, headers=headers, json={'stream_stats': True}).status_code == 200
    assert client.patch(display, headers=headers, json={'cache_hit': True}).json()['value'] == {'stream_stats': True, 'cache_hit': True}
    assert client.get(display, headers=headers).json() == {'value': {'stream_stats': True, 'cache_hit': True}, 'revision': 2}
    assert client.get(display, headers=other).json() == {'value': {'stream_stats': True, 'cache_hit': True}, 'revision': 0}
    assert client.patch(display, headers=headers, json={'cache_hit': 'true'}).status_code == 422
    composer = BASE + '/user-preferences/memory-composer'
    model = {'model': {'provider_id': 'provider', 'model_id': 'model'}}
    before = client.get(BASE + '/settings', headers=headers).json()
    assert client.put(composer, headers=headers, json=model).json()['value'] == model
    assert client.get(composer, headers=other).json()['value'] == {'model': None}
    assert client.get(BASE + '/settings', headers=headers).json() == before


def test_workbench_preserves_tab_references_and_rejects_stale_order(client, register_user, auth_headers):
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    path = BASE + '/user-preferences/workbench-tabs'
    tabs = [
        {'id': 'artifact:a', 'kind': 'artifact', 'resource_id': 'a', 'alias': '成果', 'pinned': True},
        {'id': 'file:f', 'kind': 'file', 'resource_id': 'f', 'alias': '资料', 'pinned': False},
    ]
    assert client.put(path, headers=headers, json={'expected_revision': 0, 'tabs': tabs}).status_code == 200
    assert client.put(path, headers=headers, json={'expected_revision': 0, 'tabs': list(reversed(tabs))}).status_code == 409
    assert client.get(path, headers=headers).json() == {'value': tabs, 'revision': 1}
    updated = client.put(path, headers=headers, json={'expected_revision': 1, 'tabs': list(reversed(tabs))})
    assert updated.status_code == 200
    assert updated.json() == {'value': list(reversed(tabs)), 'revision': 2}


def test_workspace_preference_patches_merge_on_the_server(client, register_user, auth_headers):
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    path = BASE + '/settings/ui.preferences'
    assert client.put(path, headers=headers, json={'value': {'sidebar_project_folders': {'p': True}}}).status_code == 200
    assert client.patch(path, headers=headers, json={'sidebar_project_sort': 'title_asc'}).status_code == 200
    assert client.patch(path, headers=headers, json={'theme': 'dark'}).json()['value'] == {
        'sidebar_project_folders': {'p': True}, 'sidebar_project_sort': 'title_asc', 'theme': 'dark',
    }
    assert client.patch(path, headers=headers, json={'sidebar_project_sort': 'invalid'}).status_code == 422
    for enabled in (True, False):
        saved = client.patch(path, headers=headers, json={'winterTheme': enabled})
        assert saved.status_code == 200
        assert saved.json()['value'] == {
            'sidebar_project_folders': {'p': True}, 'sidebar_project_sort': 'title_asc',
            'theme': 'dark', 'winterTheme': enabled,
        }
    assert client.patch(path, headers=headers, json={'winterTheme': 'false'}).status_code == 422


def test_workspace_locale_patch_persists_without_overwriting_other_preferences(client, register_user, auth_headers):
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    path = BASE + '/settings/ui.preferences'
    assert client.patch(path, headers=headers, json={'theme': 'dark'}).status_code == 200

    for locale in ('en-US', 'zh-CN', 'system'):
        saved = client.patch(path, headers=headers, json={'locale': locale})
        assert saved.status_code == 200
        assert saved.json()['value'] == {'theme': 'dark', 'locale': locale}

    assert client.patch(path, headers=headers, json={'locale': 'invalid'}).status_code == 422
    assert client.patch(path, headers=headers, json={'unexpected': True}).status_code == 422
    settings = client.get(BASE + '/settings', headers=headers).json()
    preferences = next(setting['value'] for setting in settings if setting['key'] == 'ui.preferences')
    assert preferences == {'theme': 'dark', 'locale': 'system'}
