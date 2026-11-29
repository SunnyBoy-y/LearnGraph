import json

import pytest

from app.domain.safe_svg import NATIVE_MAX_SOURCE_BYTES, validate_illustration_svg
from app.services.rich_response import InlineUIParser
from app.services.stream_svg import SvgDeclaration, render_svg_markup


def test_large_svg_streams_300_nodes_and_keeps_trailing_prose():
    parser = InlineUIParser()
    source = '\n'.join([
        ':::svg tall', '{"viewBox":[0,0,720,3200],"title":"长图"}',
        *(json.dumps({"id": f"n{i}", "tag": "rect"}) for i in range(301)),
        ':::', '图后正文',
    ])
    events = [event for i in range(0, len(source), 71) for event in parser.feed(source[i:i + 71])]
    ops = [event.command['_svg'] for event in events if event.type == 'ui_command']
    assert ops[0]['view_box'] == '0 0 720 3200'
    assert len(nodes := [op['node'] for op in ops if op['op'] == 'node']) == 300
    assert ops[-1]['state'] == 'partial'
    markup = render_svg_markup({'view_box': ops[0]['view_box'], 'nodes': nodes})
    assert validate_illustration_svg(markup, native=True) == markup
    with pytest.raises(ValueError):
        validate_illustration_svg(markup)
    assert ''.join(event.content for event in events if event.type == 'text_delta').endswith('图后正文')


@pytest.mark.parametrize(('width', 'height', 'allowed'), [(1920, 3200, True), (480, 3200, True), (1920, 320, True), (479, 3200, False), (1920, 319, False), (1921, 3200, False), (720, 3201, False)])
def test_viewbox_limits(width, height, allowed):
    svg = SvgDeclaration('demo')
    assert bool(svg.feed_line(json.dumps({'viewBox': [0, 0, width, height], 'title': '图'}))) is allowed


def test_utf8_source_soft_and_hard_limits():
    svg = SvgDeclaration('demo')
    svg.feed_line('{"viewBox":[0,0,720,3200],"title":"长图"}')
    nodes = []

    def add(**value):
        for event in svg.feed_line(json.dumps(value, ensure_ascii=False)):
            nodes.append(event['node'])
        return render_svg_markup({'view_box': svg.view_box, 'nodes': nodes}).encode('utf-8')

    add(id='group', tag='g')
    for i in range(40):
        # CJK aria labels ensure the threshold uses UTF-8 bytes, not characters.
        payload = add(id=f'shape{i}', parent_id='group', tag='path', attrs={
            'aria-label': '图' * 240, 'd': 'M0 0' + ' L1000 1000' * 127,
        })
    assert len(nodes) == 41 and 32 * 1024 < len(payload) < NATIVE_MAX_SOURCE_BYTES
    assert svg.finish()['state'] == 'complete'
    for i in range(40, 90):
        payload = add(id=f'shape{i}', tag='path', attrs={'aria-label': '图' * 240, 'd': 'M0 0' + ' L1000 1000' * 127})
    assert len(nodes) < 91
    assert len(payload) == svg.bytes <= NATIVE_MAX_SOURCE_BYTES
    assert svg.finish()['state'] == 'partial'
    assert validate_illustration_svg(payload.decode(), native=True).encode() == payload
