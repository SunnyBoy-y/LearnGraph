"""Request-scoped location resolution; no account or conversation storage."""
from __future__ import annotations

import ipaddress
import logging
import os
import re
import time
from functools import lru_cache
from threading import Lock
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

logger = logging.getLogger(__name__)
DEVICE_TTL_MS = 300_000


class CitySelection(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    city: str = Field(min_length=2, max_length=120)
    country_code: str | None = Field(default=None, pattern=r"^[A-Z]{2}$")


class DeviceLocation(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, hide_input_in_errors=True)
    source: Literal["browser", "android"]
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)
    accuracy_meters: float = Field(ge=0, le=20_100_000)
    timestamp: int = Field(ge=0)


ClientId = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9_-]+$")]


class LocationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    client_id: ClientId
    device: DeviceLocation | None = None


class WeatherLocationRequest(LocationRequest):
    manual: CitySelection | None = None
    prefer_device: bool = False


class LocationPreferences(BaseModel):
    allow_ip: bool = Field(True, strict=True)
    allow_device: bool = Field(True, strict=True)
    manual: CitySelection | None = None


class LocationPreferencesPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    allow_ip: bool | None = Field(None, strict=True)
    allow_device: bool | None = Field(None, strict=True)
    manual: CitySelection | None = None


def location_preference_key(client_id: str) -> str:
    return f"location:{client_id}"


class LocationContext(BaseModel):
    model_config = ConfigDict(frozen=True, allow_inf_nan=False)
    source: Literal["ip", "browser", "android", "manual"]
    precision: Literal["country", "city", "approximate"]
    country: str | None = None
    country_code: str | None = None
    region: str | None = None
    city: str | None = None
    latitude: float | None = None
    longitude: float | None = None
    accuracy_meters: float | None = None
    timezone: str | None = None
    timestamp: int
    expires_at: int

    def public(self) -> dict:
        return self.model_dump(exclude={"latitude", "longitude", "accuracy_meters"}, exclude_none=True)


@lru_cache(maxsize=4)
def _vector_index(path: str, mtime_ns: int):
    from ip2region import util

    util.verify_from_file(path)
    return util.load_vector_index_from_file(path)


def _ip_row(ip: str) -> str:
    address = ipaddress.ip_address(ip.strip())
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    if not address.is_global or address.is_multicast or address.is_reserved:
        return ""
    path = os.getenv(f"LEARNGRAPH_IP2REGION_V{address.version}_XDB", "").strip()
    if not path:
        return ""
    from ip2region import searcher, util

    version = util.IPv4 if address.version == 4 else util.IPv6
    reader = searcher.new_with_vector_index(version, path, _vector_index(path, os.stat(path).st_mtime_ns))
    try:
        return reader.search(str(address))
    finally:
        reader.close()


_NON_MAINLAND_CN = ("香港", "澳门", "台湾")


def _parse_ip_row(row: str) -> tuple[str | None, str | None, str | None, str | None]:
    raw = [part.strip()[:120] for part in row.split("|")]
    cleaned = [value if value not in {"", "0", "内网IP"} else None for value in raw]
    if len(cleaned) == 4:
        country, region, city, _ = cleaned
        code = None
    elif len(cleaned) == 5:
        if raw[1] in {"", "0"} and not re.fullmatch(r"[A-Z]{2}", raw[4]):
            # Legacy ip2region v2 layout: country|area|province|city|isp.
            country, _, region, city, _ = cleaned
            code = None
        else:
            # ip2region v3 5-field layout: country|province|city|isp|iso_code.
            country, region, city, _, code = cleaned
    else:
        return None, None, None, None
    if code and not re.fullmatch(r"[A-Z]{2}", code):
        code = None
    if code is None and country == "中国":
        if not any((part or "").startswith(_NON_MAINLAND_CN) for part in (region, city)):
            code = "CN"
    return country, region, city, code


def estimate_ip(ip: str | None) -> LocationContext | None:
    if not ip:
        return None
    try:
        row = _ip_row(ip)
    except Exception as exc:
        logger.debug("Offline location unavailable (%s)", type(exc).__name__)
        return None
    country, region, city, code = _parse_ip_row(row)
    if not country:
        return None
    now = int(time.time() * 1000)
    return LocationContext(source="ip", precision="city" if city else "country", country=country,
                           country_code=code, region=region, city=city,
                           timestamp=now, expires_at=now + DEVICE_TTL_MS)


class LocationResolver:
    def __init__(self, payload: LocationRequest, preferences: LocationPreferences, ip: str | None):
        self.payload = payload
        self.preferences = preferences
        self.ip = ip if preferences.allow_ip else None
        self._lock = Lock()
        self._ip_checked = False
        self._estimate: LocationContext | None = None

    def resolve(self) -> LocationContext | None:
        now = int(time.time() * 1000)
        device = self.payload.device
        manual = self.preferences.manual
        prefer_device = False
        if isinstance(self.payload, WeatherLocationRequest):
            manual = self.payload.manual or manual
            prefer_device = self.payload.manual is None and self.payload.prefer_device
        if self.preferences.allow_device and device and (prefer_device or not manual) and now - DEVICE_TTL_MS < device.timestamp <= now + 15_000:
            return LocationContext(source=device.source, precision="approximate", latitude=round(device.latitude, 2),
                                   longitude=round(device.longitude, 2), accuracy_meters=max(device.accuracy_meters, 1000),
                                   timestamp=device.timestamp, expires_at=device.timestamp + DEVICE_TTL_MS)
        if manual:
            return LocationContext(source="manual", precision="city", city=manual.city, country_code=manual.country_code,
                                   timestamp=now, expires_at=now + DEVICE_TTL_MS)
        with self._lock:
            if not self._ip_checked or (self._estimate and self._estimate.expires_at <= now):
                self._estimate = estimate_ip(self.ip)
                self._ip_checked = True
            return self._estimate
