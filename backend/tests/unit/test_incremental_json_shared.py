import json

import pytest

from app.services.streamed_ui import UIArgumentStream
from app.services.streamed_magic_card import MagicCardArgumentStream


@pytest.mark.parametrize('stream_type', [UIArgumentStream, MagicCardArgumentStream])
@pytest.mark.parametrize('ascii_only', [False, True])
def test_unicode_escapes_and_nested_values_survive_arbitrary_chunk_boundaries(stream_type, ascii_only):
    value = {'text': '你好😀 "quoted" \\ escaped\nnext line', 'nested': [True, None, -1.25, {'ok': 3}]}
    source = json.dumps(value, ensure_ascii=ascii_only)
    for width in range(1, 9):
        stream = stream_type()
        for offset in range(0, len(source), width):
            stream.feed(source[offset:offset + width])
        assert not stream.disabled
        assert stream.root == value


@pytest.mark.parametrize(('stream_type', 'limit'), [(UIArgumentStream, 24), (MagicCardArgumentStream, 16)])
def test_each_preview_retains_its_original_nesting_limit(stream_type, limit):
    valid = stream_type()
    valid.feed('{"value":' + '[' * (limit - 1) + '0' + ']' * (limit - 1) + '}')
    assert not valid.disabled
    invalid = stream_type()
    invalid.feed('{"value":' + '[' * limit + '0' + ']' * limit + '}')
    assert invalid.disabled


@pytest.mark.parametrize('stream_type', [UIArgumentStream, MagicCardArgumentStream])
def test_duplicate_keys_and_invalid_surrogates_remain_rejected(stream_type):
    for invalid in ['{"text":"one","text":"two"}', '{"text":"\\ud800"}']:
        stream = stream_type()
        assert stream.feed(invalid) is None
        assert stream.disabled
    stream = stream_type()
    assert stream.feed('x' * (stream.max_bytes + 1)) is None
    assert stream.disabled
