import json
import math

import pytest

from app.services.stream_svg import SvgDeclaration


def diagram():
    svg = SvgDeclaration("area")
    svg.feed_line('{"viewBox":[0,0,320,240],"title":"圆"}')
    svg.feed_line('{"id":"disk","tag":"circle","attrs":{"r":50}}')
    return svg


def control(**kwargs):
    return json.dumps({"control": {"kind": "slider", "name": "r", "label": "半径", "value": 5,
        "min": 1, "max": 10, "bind": [{"target": "disk", "attr": "r", "expr": "r*10"}], **kwargs}})


def test_controls_are_compiled_once_and_only_see_earlier_variables():
    svg = diagram()
    area = svg.feed_line(control(output={"label": "面积", "expr": "pi*r*r"}))[0]
    assert area["op"] == "control" and area["control"]["output"]["expr"] == [math.pi, "r", "*", "r", "*"]
    assert not svg.feed_line(control())
    steps = svg.feed_line(control(kind="steps", name="s", value=0, options=["观察", "比较"],
        bind=[{"target": "disk", "attr": "highlight", "expr": "r > 4*s"}]))[0]["control"]
    assert steps["max"] == 1 and steps["bind"][0]["expr"] == ["r", 4, "s", "*", ">"]


@pytest.mark.parametrize("overrides", [
    {"value": 12}, {"value": float("nan")}, {"step": 0}, {"kind": "script"}, {"name": "pi"},
    {"bind": [{"target": "missing", "attr": "x", "expr": "r"}]},
    {"bind": [{"target": "disk", "attr": "onclick", "expr": "r"}]},
    *[{"output": {"label": "结果", "expr": expr}} for expr in ("r.__class__", "f(r)", "r**4", "z", "1e999", "r+"*30+"r")],
])
def test_bad_optional_control_keeps_the_complete_static_diagram(overrides):
    svg = diagram()
    assert svg.feed_line(control(**overrides)) == []
    assert svg.finish()["state"] == "complete"
    assert svg.feed_line(control())
