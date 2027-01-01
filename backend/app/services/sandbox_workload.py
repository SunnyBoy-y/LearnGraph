"""Workload sizing hints shared by command submission and queue admission."""

from collections.abc import Iterable
import re


def workload_class_for_argv(argv: Iterable[str]) -> str:
    """Map a validated argv to a workload class for server-side admission.

    Read-only scans get the cheapest envelope; heavy toolchains get bounded
    envelopes. The mapping is a hint only — the deployment's authoritative
    per-class resource vectors live in ``Settings.sandbox_workload_classes``.
    """
    lowered = [str(part).casefold() for part in argv]
    if not lowered:
        return 'default'
    executable = lowered[0].rsplit('/', 1)[-1]
    if executable in ('sh', 'bash') and len(lowered) == 3:
        # Inspect command words for sizing only. Never rewrite the validated shell arguments.
        words = re.findall(r'[a-z0-9_.-]+', lowered[2])
        if not words:
            return 'default'
        executable = words[0]
        if re.search(r'[;&|`$<>()\n]', lowered[2]):
            executable = 'compound'
    else:
        words = [executable, *lowered[1:]]
    if any(word in {'chromium', 'playwright', 'puppeteer'} for word in words):
        return 'browser'
    if any(word in {'npm', 'npx', 'pnpm', 'yarn', 'vite', 'webpack', 'tsc', 'pip', 'pip3'} for word in words):
        return 'build'
    if any(word in {'ffmpeg', 'libreoffice', 'soffice', 'convert', 'magick'} for word in words):
        return 'media'
    if executable in {'grep', 'rg', 'ls', 'cat', 'head', 'tail', 'wc', 'diff', 'file', 'stat', 'pwd'}:
        return 'read_only'
    if executable in {'python', 'python3', 'node', 'nodejs'}:
        return 'python'
    return 'default'
