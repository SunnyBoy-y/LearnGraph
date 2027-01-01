"""Compile optional diagram controls to bounded arithmetic, never executable code."""
from __future__ import annotations

import ast
import math
import re

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from typing import Literal


class _Spec(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class _Binding(_Spec):
    target: str = Field(min_length=1, max_length=70)
    attr: Literal["x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry",
                  "width", "height", "opacity", "stroke-width", "visible", "highlight"]
    expr: str = Field(min_length=1, max_length=160)


class _Output(_Spec):
    label: str = Field(min_length=1, max_length=48)
    expr: str = Field(min_length=1, max_length=160)
    digits: int = Field(default=2, ge=0, le=6)
    unit: str = Field(default="", max_length=16)


class _Control(_Spec):
    name: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_]{0,23}$")
    label: str = Field(min_length=1, max_length=48)
    kind: Literal["slider", "number", "toggle", "choice", "steps"]
    value: float = Field(ge=-1e6, le=1e6)
    min: float = Field(default=0, ge=-1e6, le=1e6)
    max: float = Field(default=1, ge=-1e6, le=1e6)
    step: float = Field(default=1, ge=1e-6, le=1e6)
    unit: str = Field(default="", max_length=16)
    options: list[str] = Field(default_factory=list, max_length=12)
    bind: list[_Binding] = Field(default_factory=list, max_length=16)
    output: _Output | None = None


_OPS = {ast.Add: "+", ast.Sub: "-", ast.Mult: "*", ast.Div: "/", ast.Lt: "<", ast.LtE: "<=",
        ast.Gt: ">", ast.GtE: ">=", ast.Eq: "==", ast.NotEq: "!="}


def _formula(source: str, names: set[str]) -> list:
    # A tiny postfix program keeps Python/JS parsing semantics out of the client.
    if not re.fullmatch(r"[a-zA-Z0-9_ .+*/()<>=!-]+", source):
        raise ValueError("Invalid expression")
    result = []

    def emit(node):
        if isinstance(node, ast.Constant) and type(node.value) in (int, float) and abs(node.value) <= 1e9:
            result.append(node.value)
        elif isinstance(node, ast.Name) and node.id in names:
            result.append(node.id)
        elif isinstance(node, ast.Name) and node.id == "pi":
            result.append(math.pi)
        elif isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            result.append(0)
            emit(node.operand)
            result.append("-")
        elif isinstance(node, ast.BinOp) and type(node.op) in _OPS:
            emit(node.left)
            emit(node.right)
            result.append(_OPS[type(node.op)])
        elif isinstance(node, ast.Compare) and len(node.ops) == 1 and type(node.ops[0]) in _OPS:
            emit(node.left)
            emit(node.comparators[0])
            result.append(_OPS[type(node.ops[0])])
        else:
            raise ValueError("Unsupported formula")

    emit(ast.parse(source.strip(), mode="eval").body)
    if len(result) > 48:
        raise ValueError("Formula too complex")
    return result


def compile_control(raw: object, nodes: dict, names: set[str]) -> dict | None:
    if len(names) >= 6:
        return None
    try:
        control = _Control.model_validate(raw)
        if control.name in names or control.name == "pi" or not control.label.strip():
            return None
        if control.kind in ("choice", "steps"):
            if len(control.options) < 2 or any(not s.strip() or len(s) > 48 for s in control.options):
                return None
            control.min, control.max, control.step = 0, len(control.options) - 1, 1
        elif control.kind == "toggle":
            control.min, control.max, control.step = 0, 1, 1
        ticks = (control.value - control.min) / control.step
        if (not control.min <= control.value <= control.max or not math.isclose(ticks, round(ticks), abs_tol=1e-7)
                or not 1 <= (control.max - control.min) / control.step <= 1e6
                or not (control.bind or control.output)):
            return None
        data = control.model_dump(exclude_none=True)
        available = names | {control.name}
        for binding in data["bind"]:
            if binding["target"] not in nodes:
                return None
            binding["expr"] = _formula(binding["expr"], available)
        if output := data.get("output"):
            output["expr"] = _formula(output["expr"], available)
        return data
    except (ValidationError, ValueError, SyntaxError, RecursionError, OverflowError):
        return None
