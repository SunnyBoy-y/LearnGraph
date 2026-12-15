"""Connect-time DNS validation and IP pinning for MCP HTTP egress.

Validation before httpx alone has a check/use DNS-rebinding race. Resolve in
httpcore's network backend and connect to that numeric address, leaving the
HTTP origin and TLS SNI unchanged. Private access is limited to explicit local
endpoints and configured Host Bridge/gateway hosts.
"""
from __future__ import annotations
import ipaddress
import socket
import time
import httpcore
import httpx


CLOUD_METADATA_ADDRESSES = frozenset(
    {
        "169.254.169.254",  # AWS / Azure / GCP instance metadata
        "100.100.100.200",  # Alibaba Cloud instance metadata
        "192.0.0.192",  # Cloudflare metadata
        "fd00:ec2::254",  # AWS IPv6 instance metadata
    }
)


def is_cloud_metadata_address(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if str(address) in CLOUD_METADATA_ADDRESSES:
        return True
    ipv4_mapped = getattr(address, "ipv4_mapped", None)
    return ipv4_mapped is not None and str(ipv4_mapped) in CLOUD_METADATA_ADDRESSES


class PinnedMCPBackend(httpcore.SyncBackend):
    def __init__(
        self,
        endpoint_host: str,
        allow_private_hosts=frozenset(),
        *,
        allow_private_networks: bool = False,
        allow_loopback: bool = True,
        deployment_profile: str | None = None,
    ):
        self.host=endpoint_host.casefold().rstrip('.')
        self.allow_private_hosts=frozenset(h.casefold().rstrip('.') for h in allow_private_hosts)
        self.allow_private_networks = allow_private_networks
        self.allow_loopback = allow_loopback
        self.deployment_profile = deployment_profile

    def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        hostname=host.decode('ascii') if isinstance(host,bytes) else host
        if hostname.casefold().rstrip('.') != self.host:
            raise httpcore.ConnectError("MCP transport attempted a different origin")
        try:
            addresses=list(dict.fromkeys(record[4][0] for record in socket.getaddrinfo(hostname,port,type=socket.SOCK_STREAM)))
        except OSError as exc:
            raise httpcore.ConnectError("MCP endpoint DNS resolution failed") from exc
        parsed_ips = [ipaddress.ip_address(address) for address in addresses]
        if any(is_cloud_metadata_address(ip) for ip in parsed_ips):
            raise httpcore.ConnectError("MCP endpoint resolved to a blocked cloud metadata address")
        explicit_loopback=self.host=='localhost'
        try: explicit_loopback=explicit_loopback or ipaddress.ip_address(self.host).is_loopback
        except ValueError: pass
        private_allowed=self.host in self.allow_private_hosts
        if not addresses or any(
            not ip.is_global
            and not private_allowed
            and not self.allow_private_networks
            and not (self.allow_loopback and explicit_loopback and ip.is_loopback)
            for ip in parsed_ips
        ):
            if self.deployment_profile == "cloud_saas" or not self.allow_loopback:
                raise httpcore.ConnectError(
                    "MCP endpoint resolved to an unauthorized private address (not allowed in cloud deployment mode)"
                )
            raise httpcore.ConnectError("MCP endpoint resolved to an unauthorized private address")
        deadline=time.monotonic()+timeout if timeout is not None else None
        failure=None
        for address in addresses:
            remaining=max(0,deadline-time.monotonic()) if deadline is not None else None
            if remaining==0: raise httpcore.ConnectTimeout("MCP connect deadline exceeded")
            try:
                return super().connect_tcp(address,port,remaining,local_address,socket_options)
            except (httpcore.ConnectError,httpcore.ConnectTimeout) as exc:
                failure=exc
        raise failure or httpcore.ConnectError("MCP endpoint connection failed")


class PinnedMCPTransport(httpx.HTTPTransport):
    def __init__(
        self,
        endpoint_host,
        allow_private_hosts=frozenset(),
        *,
        allow_private_networks: bool = False,
        allow_loopback: bool = True,
        deployment_profile: str | None = None,
    ):
        super().__init__(trust_env=False,retries=0)
        # HTTPTransport owns its httpcore pool; keep its supported exception
        # mapping and TLS configuration, replacing only the dial operation.
        self._pool._network_backend=PinnedMCPBackend(
            endpoint_host,
            allow_private_hosts,
            allow_private_networks=allow_private_networks,
            allow_loopback=allow_loopback,
            deployment_profile=deployment_profile,
        )
