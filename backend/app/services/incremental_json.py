"""Bounded JSON streaming lexer shared by inert UI and HTML preview policies."""
from __future__ import annotations

import json


class IncrementalJSONStream:
    def __init__(self, *, max_bytes: int, max_depth: int):
        self.root = None
        self.stack = []
        self.complete = set()
        self.token = ""
        self.string = False
        self.key_string = False
        self.escape = False
        self.size = 0
        self.disabled = False
        self.last = None
        self.max_bytes = max_bytes
        self.max_depth = max_depth
        self.since_emit = 0

    def _path(self):
        if not self.stack:
            return ()
        frame = self.stack[-1]
        return frame["path"] + ((frame["key"] if isinstance(frame["value"], dict) else len(frame["value"])),)

    def _put(self, value):
        path = self._path()
        if not self.stack:
            if self.root is not None:
                raise ValueError("Multiple JSON roots")
            self.root = value
        else:
            frame = self.stack[-1]
            if frame["expect"] != "value":
                raise ValueError("Unexpected JSON value")
            if isinstance(frame["value"], dict):
                frame["value"][frame["key"]] = value
            else:
                frame["value"].append(value)
            frame["expect"] = "comma"
        return path

    def _string_value(self):
        # json.loads preserves isolated UTF-16 surrogates: withhold those until
        # the matching low surrogate arrives; never send invalid UTF-8 to SSE.
        value = json.loads('"' + self.token + '"')
        value.encode("utf-8")
        return value

    def _decode_partial_string(self):
        # Withhold an incomplete escape/surrogate suffix while retaining the
        # longest decodable prefix of the string.
        for trim in range(min(13, len(self.token) + 1)):
            try:
                text = json.loads('"' + (self.token[:-trim] if trim else self.token) + '"')
                text.encode("utf-8")
                return text
            except (ValueError, UnicodeError):
                continue
        return None

    def feed(self, delta):
        if self.disabled:
            return None
        if not isinstance(delta, str):
            self.disabled = True
            return None
        try:
            self.size += len(delta.encode("utf-8"))
        except UnicodeError:
            self.disabled = True
            return None
        self.since_emit += len(delta)
        if self.size > self.max_bytes:
            self.disabled = True
            return None
        try:
            for char in delta:
                if self.string:
                    if char == '"' and not self.escape:
                        value = self._string_value()
                        self.string = False
                        if self.key_string:
                            frame = self.stack[-1]
                            if value in frame["value"]:
                                raise ValueError("Duplicate JSON key")
                            frame.update(key=value, expect="colon")
                        else:
                            self.complete.add(self._put(value))
                        self.token = ""
                    else:
                        self.token += char
                        self.escape = char == "\\" and not self.escape
                    continue
                if self.token:
                    if char not in " \r\n\t,]}":
                        self.token += char
                        continue
                    self.complete.add(self._put(json.loads(self.token)))
                    self.token = ""
                if char.isspace():
                    continue
                if char == '"':
                    self.string = True
                    self.key_string = bool(self.stack and self.stack[-1]["expect"] == "key")
                elif char in "{[":
                    value = {} if char == "{" else []
                    path = self._put(value)
                    self.stack.append({"path": path, "value": value, "key": None,
                                       "expect": "key" if char == "{" else "value", "fresh": True})
                    if len(self.stack) > self.max_depth:
                        raise ValueError("JSON nesting limit")
                elif char in "}]":
                    frame = self.stack.pop()
                    if (char == "}") != isinstance(frame["value"], dict):
                        raise ValueError("Mismatched JSON container")
                    if frame["expect"] not in {"comma", "key", "value"} or (
                        frame["expect"] != "comma" and not frame["fresh"]
                    ):
                        raise ValueError("Incomplete JSON container")
                    self.complete.add(frame["path"])
                elif char == ":" and self.stack[-1]["expect"] == "colon":
                    self.stack[-1]["expect"] = "value"
                elif char == "," and self.stack[-1]["expect"] == "comma":
                    self.stack[-1].update(expect="key" if isinstance(self.stack[-1]["value"], dict) else "value", fresh=False)
                elif char in "-0123456789tfn":
                    self.token = char
                else:
                    raise ValueError("Invalid JSON token")
            return self._preview()
        except (ValueError, TypeError, KeyError, IndexError, AttributeError, UnicodeError, RecursionError):
            self.disabled = True
            return None

    def _preview(self):
        raise NotImplementedError
