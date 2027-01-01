"""Static Python metrics for check-architecture.mjs. Never import application code."""

import ast
import importlib.util
import json
import sys
from pathlib import Path


def inspect(path: str) -> dict:
    tree = ast.parse(Path(path).read_text(encoding="utf-8-sig"), filename=path)
    parts = path.split("/")
    package = ".".join(parts[1:-1] if parts[0] in {"backend", "sandboxd"} else parts[:-1])
    imports = []
    for item in tree.body:
        if isinstance(item, ast.ImportFrom):
            module = importlib.util.resolve_name("." * item.level + (item.module or ""), package)
            imports.append(module)
            imports.extend(f"{module}.{name.name}" for name in item.names)
        elif isinstance(item, ast.Import):
            imports.extend(name.name for name in item.names)
    functions = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            branches = sum(isinstance(x, (ast.If, ast.IfExp, ast.For, ast.AsyncFor,
                                           ast.While, ast.ExceptHandler, ast.match_case))
                           for x in ast.walk(node))
            functions.append([node.name, node.lineno, node.end_lineno - node.lineno + 1, branches])
    return {"imports": imports, "functions": functions}


if __name__ == "__main__":
    json.dump({path: inspect(path) for path in json.load(sys.stdin)}, sys.stdout)
