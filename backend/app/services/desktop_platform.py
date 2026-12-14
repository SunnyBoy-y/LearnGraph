"""The one place that decides which native desktop host is running."""
from __future__ import annotations

import os
from pathlib import Path
import sys

WINDOWS = "windows"
MACOS = "macos"


def runtime() -> str | None:
    if os.name == "nt":
        return WINDOWS
    if sys.platform == "darwin":
        return MACOS
    return None


def supported() -> bool:
    return runtime() is not None


def runtime_mode() -> str:
    """Capability label used by tool metadata and frontend cards."""
    current = runtime()
    if current == WINDOWS:
        return "windows_native"
    if current == MACOS:
        return "macos_native"
    return "unsupported"


def display_name() -> str:
    """Human-facing platform name used in prompts and tool descriptions."""
    return {WINDOWS: "Windows", MACOS: "macOS"}.get(runtime() or "", "desktop")


def native_shell_name() -> str:
    """Shell named in prompts: the one the native executor actually prefers."""
    return "zsh" if runtime() == MACOS else "PowerShell/CMD"


def system_directory() -> Path:
    """Directory that holds the platform's native commands."""
    current = runtime()
    if current == WINDOWS:
        import ctypes
        buf = ctypes.create_unicode_buffer(32768)
        length = ctypes.windll.kernel32.GetSystemDirectoryW(buf, len(buf))
        if not 0 < length < len(buf):
            raise OSError("Windows system folder unavailable")
        return Path(buf.value)
    if current == MACOS:
        return Path("/usr/bin")
    raise OSError("Native desktop is unavailable")
