

def test_standalone_image_revision_discards_old_query_resources():
    from app.services.stream_ui import compile_command, merge_resource_results

    mount = compile_command({'op': 'mount', 'block_id': 'preview', 'component': 'image_block',
                             'props': {'title': '示意图', 'query': 'old'}}).model_dump(mode='json')
    mount.update(media=[{'url': 'https://example.org/old.png'}], resource_state='ready', resource_reason='ready')
    patched = compile_command({'op': 'patch', 'block_id': 'preview', 'base_revision': mount['revision'],
                               'props': {'query': 'new'}}, mount)
    result = merge_resource_results(patched, mount)
    assert result.props.query == 'new'
    assert result.resource_state == 'pending' and not result.media
