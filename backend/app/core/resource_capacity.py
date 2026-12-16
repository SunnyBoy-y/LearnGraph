"""Process capacity sampled from the host and the enclosing cgroup, when present."""
from __future__ import annotations

import ctypes
import math
import os
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path

_MIB = 1024 ** 2
_CGROUP = Path('/sys/fs/cgroup')


@dataclass(frozen=True)
class Capacity:
    cores: float
    cpu: float
    available: int
    memory: int
    throttled: float

    @property
    def pressure(self) -> bool:
        return (self.cpu >= .85 or self.throttled > .25 or
                self.available < max(self.memory * .12, 64 * _MIB))

    @property
    def io_slots(self) -> int:
        # Leave most of the machine for the host, file cache and other processes.
        return max(1, min(math.ceil(self.cores * 4), self.available // (32 * _MIB)))


def _text(path: Path) -> str:
    try:
        return path.read_text(encoding='ascii').strip()
    except OSError:
        return ''


def _counters(path: Path) -> dict[str, int]:
    pairs = (line.replace(':', '').split() for line in _text(path).splitlines())
    return {row[0]: int(row[1]) for row in pairs if len(row) >= 2 and row[1].isdigit()}


def _windows():
    # MEMORYSTATUSEX starts with two DWORDs and seven DWORDLONGs.
    status = (ctypes.c_uint64 * 8)()
    status[0] = ctypes.sizeof(status)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        raise OSError('GlobalMemoryStatusEx failed')
    idle, kernel, user = (ctypes.c_uint64() for _ in range(3))
    if not ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)):
        raise OSError('GetSystemTimes failed')
    return status[1], status[2], kernel.value + user.value, idle.value


def _read():
    cores = float(os.cpu_count() or 1)
    total = available = 0
    ticks = idle = used = throttled = 0
    if sys.platform == 'win32':
        total, available, ticks, idle = _windows()
    elif sys.platform.startswith('linux'):
        if hasattr(os, 'sched_getaffinity'):
            cores = min(cores, len(os.sched_getaffinity(0)))
        info = _counters(Path('/proc/meminfo'))
        total, available = info.get('MemTotal', 0) * 1024, info.get('MemAvailable', 0) * 1024
        cpu = _text(Path('/proc/stat')).split('\n', 1)[0].split()[1:9]
        if len(cpu) >= 5:
            ticks, idle = sum(map(int, cpu)), int(cpu[3]) + int(cpu[4])
        quota = _text(_CGROUP / 'cpu.max').split()
        if len(quota) == 2 and quota[0].isdigit() and int(quota[1]):
            cores = min(cores, int(quota[0]) / int(quota[1]))
        stats = _counters(_CGROUP / 'cpu.stat')
        used, throttled = stats.get('usage_usec', 0), stats.get('throttled_usec', 0)
        limit, current = _text(_CGROUP / 'memory.max'), _text(_CGROUP / 'memory.current')
        if limit.isdigit() and current.isdigit():
            total = min(total or int(limit), int(limit))
            cache = _counters(_CGROUP / 'memory.stat').get('inactive_file', 0)
            available = min(available, max(0, int(limit) - int(current) + cache))
    elif sys.platform == 'darwin':
        lib = ctypes.CDLL(None)
        size = ctypes.c_uint64()
        length = ctypes.c_size_t(ctypes.sizeof(size))
        if lib.sysctlbyname(b'hw.memsize', ctypes.byref(size), ctypes.byref(length), None, 0) == 0:
            total = size.value
            lib.os_proc_available_memory.restype = ctypes.c_size_t
            available = lib.os_proc_available_memory()
    if not total:
        total, available = 1024 * _MIB, 512 * _MIB
    return max(.1, cores), total, available, ticks, idle, used, throttled


_lock = threading.Lock()
_sample = Capacity(1, 0, 512 * _MIB, 1024 * _MIB, 0)
_last = None


def capacity() -> Capacity:
    global _last, _sample
    with _lock:
        now = time.monotonic()
        if _last and now - _last[0] < 1:
            return _sample
        try:
            cores, total, available, ticks, idle, used, throttled = _read()
        except (OSError, ValueError, AttributeError):
            return _sample
        proc = time.process_time()
        cpu = throttle = 0.0
        if _last:
            then, old_ticks, old_idle, old_used, old_throttled, old_proc = _last
            interval = (now - then) * cores
            host = 1 - (idle - old_idle) / (ticks - old_ticks) if ticks > old_ticks else 0
            cpu = max(host, (proc - old_proc) / interval, (used - old_used) / (interval * 1e6))
            throttle = (throttled - old_throttled) / (interval * 1e6)
        _last = now, ticks, idle, used, throttled, proc
        _sample = Capacity(cores, min(1, cpu), available, total, max(0, throttle))
        return _sample
