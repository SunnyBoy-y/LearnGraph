import json

import pytest

from app.domain.safe_svg import NATIVE_MAX_SOURCE_BYTES, validate_illustration_svg
from app.services.rich_response import InlineUIParser
from app.services.stream_svg import SvgDeclaration, render_svg_markup


@pytest.mark.parametrize('opening', [':::svg', ':::svg 信号与频谱', ':::svg flow  '])
def test_svg_recovers_missing_ids_in_token_stream(opening):
    parser = InlineUIParser()
    source = '\r\n'.join([
        opening, '{"viewBox":[0,0,640,320],"title":"信号"}',
        '{"id":"_auto1","tag":"g"}',
        '{"parent_id":"_auto1","tag":"rect","attrs":{"width":80,"height":30}}',
        '{"tag":"text","text":"信号"}', ':::', '正文',
    ])
    events = [event for char in source for event in parser.feed(char)] + list(parser.finish())
    ops = [e.command['_svg'] for e in events if e.type == 'ui_command']
    assert ops[-1]['state'] == 'complete'
    nodes = [op['node'] for op in ops if op['op'] == 'node']
    assert len({node['id'] for node in nodes}) == 3
    assert nodes[1]['parent_id'] == nodes[0]['id']
    block_id = ops[0]['block_id']
    assert block_id.isascii()
    assert ''.join(e.content for e in events if e.type == 'text_delta') == f'\n[[artifact:block_id:{block_id}]]\n正文'


def test_anonymous_svg_nodes_still_require_safe_attributes_and_valid_parents():
    svg = SvgDeclaration('demo')
    svg.feed_line('{"viewBox":[0,0,640,320],"title":"图"}')
    assert not svg.feed_line('{"tag":"rect","attrs":{"onclick":"run()"}}')
    assert not svg.feed_line('{"tag":"circle","parent_id":"missing"}')
    assert svg.finish()['state'] == 'removed'


@pytest.mark.parametrize('opening, state', [(':::svg', 'partial'), ('svg', 'complete')])
@pytest.mark.parametrize('chunk_size', [1, 19, 1024])
def test_svg_with_no_closer_resumes_markdown_and_recognizes_the_next_diagram(opening, state, chunk_size):
    parser = InlineUIParser()
    source = '\n'.join([
        '图前正文', f'{opening} first', '{"viewBox":[0,0,320,160],"title":"第一张图"}',
        '{"id":"box","tag":"rect"}', '', '{"id":"label","tag":"text","text":"标签"}',
        ':::svg second', '{"viewBox":[0,0,320,160],"title":"第二张图"}',
        '{"id":"dot","tag":"circle"}', '  图后正文',
    ])
    events = [event for i in range(0, len(source), chunk_size) for event in parser.feed(source[i:i + chunk_size])]
    assert not list(parser.finish())
    ops = [event.command['_svg'] for event in events if event.type == 'ui_command']
    assert [op['op'] for op in ops] == ['start', 'node', 'node', 'end', 'start', 'node', 'end']
    assert [op['node']['id'] for op in ops if op['op'] == 'node'] == ['box', 'label', 'dot']
    assert [op['state'] for op in ops if op['op'] == 'end'] == [state, 'partial']
    prose = ''.join(event.content for event in events if event.type == 'text_delta')
    assert prose == ''.join([
        '图前正文\n', *(f"\n[[artifact:block_id:{op['block_id']}]]\n" for op in ops if op['op'] == 'start'),
        '  图后正文',
    ])


@pytest.mark.parametrize('last_line, node_ids', [
    ('{"id":"label","tag":"text","text":"标签"}', ['box', 'label']),
    ('{"id":"label","tag":"text","text":', ['box']),
])
def test_unterminated_svg_final_line_emits_only_a_complete_node(last_line, node_ids):
    parser = InlineUIParser()
    events = list(parser.feed('\n'.join([
        ':::svg last', '{"viewBox":[0,0,320,160],"title":"图"}', '{"id":"box","tag":"rect"}', last_line,
    ]))) + list(parser.finish())
    ops = [event.command['_svg'] for event in events if event.type == 'ui_command']
    assert [op['node']['id'] for op in ops if op['op'] == 'node'] == node_ids
    assert ops[-1]['state'] == 'partial'
    assert not list(parser.finish())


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
