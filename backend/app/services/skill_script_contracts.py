"""Inspect argparse contracts as inert AST; never import authorized scripts."""
from __future__ import annotations

import argparse
import ast

from app.core.errors import AppError


def script_cli_contract(source: bytes):
    try:
        tree = ast.parse(source.decode("utf-8-sig"))
    except (SyntaxError, UnicodeError):
        return None
    if not any(isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
               and n.func.attr == "ArgumentParser" for n in ast.walk(tree)):
        return None
    arguments = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute) or node.func.attr != "add_argument":
            continue
        try:
            names = [ast.literal_eval(a) for a in node.args]
            if not names or not all(isinstance(a, str) for a in names):
                return None
            options = {}
            for kw in node.keywords:
                if kw.arg in {"required", "choices", "nargs", "action"}:
                    options[kw.arg] = ast.literal_eval(kw.value)
                elif kw.arg == "type" and isinstance(kw.value, ast.Name) and kw.value.id in {"int", "float", "str"}:
                    options["type"] = {"int": int, "float": float, "str": str}[kw.value.id]
            if options.get("action", "store") not in {"store", "store_true", "store_false", "append", "count"}:
                return None
            arguments.append((names, options))
        except (ValueError, TypeError):
            # A dynamic CLI is not safe to infer or reject statically.
            return None
    return arguments or None


def validate_script_argv(source: bytes, argv: list[str]):
    contract = script_cli_contract(source)
    if contract is None:
        return
    class Parser(argparse.ArgumentParser):
        def error(self, message):
            raise AppError(422, "skill_arguments_invalid", message,
                           {"accepted_options": [name for names, _ in contract for name in names],
                            "required_options": [names[0] for names, opts in contract if opts.get("required")],
                            "hint": "Pass options and values as separate argv_extra strings. Inspect the original script or its .md usage file for details."})
    parser = Parser(add_help=False, allow_abbrev=False)
    parser.add_argument("-h", "--help", action="store_true")
    try:
        for names, options in contract:
            parser.add_argument(*names, **options)
        if "--help" not in argv and "-h" not in argv:
            parser.parse_args(argv)
    except argparse.ArgumentError as exc:
        # Incomplete/dynamic contracts must not reject otherwise valid scripts.
        if "conflicting option" not in str(exc):
            parser.error(str(exc))
