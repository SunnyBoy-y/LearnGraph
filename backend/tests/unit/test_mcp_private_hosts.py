from __future__ import annotations

import socket
from types import SimpleNamespace
from unittest.mock import MagicMock

import httpcore
import pytest

from app.core.config import Settings
from app.providers.mcp_network import PinnedMCPBackend
from app.providers.ports.mcp import MCPTransportUnavailable
from app.providers.remote.mcp_http import StreamableHTTPMCPAdapter
from app.services.mcp_skills import HOST_DOCKER_HOST, MCPAndSkillService


def _mock_dns(monkeypatch: pytest.MonkeyPatch, mapping: dict[str, list[str]]) -> None:
    def fake_getaddrinfo(host: str, port: object, type: int = 0) -> list[tuple[object, ...]]:
        key = host.casefold().rstrip(".")
        ips = mapping.get(key)
        if not ips:
            raise OSError(f"unmocked host: {host}")
        return [
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", (ip, int(port or 443)))
            for ip in ips
        ]

    monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)


def _make_service(settings: Settings) -> tuple[MCPAndSkillService, MagicMock]:
    service = object.__new__(MCPAndSkillService)
    service.settings = settings
    service.actor_id = "user-1"
    service.audit = MagicMock()
    service._credential_secret = lambda _: None
    return service, service.audit


def _make_server(endpoint_url: str, server_key: str = "internal-mcp") -> SimpleNamespace:
    return SimpleNamespace(
        id="srv-1",
        server_key=server_key,
        transport="streamable_http",
        endpoint_url=endpoint_url,
        timeout_ms=5000,
        max_result_bytes=65536,
        headers_ciphertext=None,
    )


class TestSettingsMcpAllowedPrivateHosts:
    def test_default_empty(self) -> None:
        settings = Settings(_env_file=None)
        assert settings.mcp_allowed_private_hosts == set()

    def test_parses_comma_separated_and_normalizes(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv(
            "LEARNGRAPH_MCP_ALLOWED_PRIVATE_HOSTS",
            " Gateway-Int.Example.COM. , , 10.20.30.40 ",
        )
        settings = Settings(_env_file=None)
        assert settings.mcp_allowed_private_hosts == {"gateway-int.example.com", "10.20.30.40"}

    def test_parses_json_array_and_normalizes(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv(
            "LEARNGRAPH_MCP_ALLOWED_PRIVATE_HOSTS",
            '["Gateway-Int.Example.com.", "mcp.corp.internal"]',
        )
        settings = Settings(_env_file=None)
        assert settings.mcp_allowed_private_hosts == {"gateway-int.example.com", "mcp.corp.internal"}

    def test_rejects_invalid_json_type(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("LEARNGRAPH_MCP_ALLOWED_PRIVATE_HOSTS", '["ok", 123]')
        with pytest.raises(ValueError, match="array of strings"):
            Settings(_env_file=None)


class TestMcpAllowedPrivateHostsEnforcement:
    def test_allowlisted_private_host_succeeds_and_audits(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _mock_dns(monkeypatch, {"gateway-int.example.com": ["10.10.1.117", "10.10.1.55"]})
        settings = Settings(
            _env_file=None,
            deployment_profile="self_hosted_team",
            mcp_allowed_private_hosts={"Gateway-Int.Example.com."},
        )
        service, audit = _make_service(settings)
        adapter = service._adapter(_make_server("https://gateway-int.example.com/mcp/bi"))

        assert isinstance(adapter, StreamableHTTPMCPAdapter)
        assert "gateway-int.example.com" in adapter.allow_private_hosts
        audit.record.assert_called_once()
        call_kwargs = audit.record.call_args.kwargs
        assert call_kwargs["action"] == "mcp_private_host_allowlisted"
        assert call_kwargs["details"]["server_key"] == "internal-mcp"
        assert call_kwargs["details"]["host"] == "gateway-int.example.com"
        assert call_kwargs["details"]["resolved_addresses"] == ["10.10.1.117", "10.10.1.55"]

    @pytest.mark.parametrize(
        "blocked_url",
        [
            "https://evil.gateway-int.example.com/mcp",
            "https://gateway-int.example.com.attacker.tld/mcp",
            "https://10.0.0.1/mcp",
            "http://169.254.169.254/mcp",
        ],
    )
    def test_non_exact_or_unlisted_private_hosts_still_rejected(
        self, monkeypatch: pytest.MonkeyPatch, blocked_url: str
    ) -> None:
        _mock_dns(
            monkeypatch,
            {
                "gateway-int.example.com": ["10.10.1.117"],
                "evil.gateway-int.example.com": ["10.10.1.117"],
                "gateway-int.example.com.attacker.tld": ["10.10.1.117"],
                "10.0.0.1": ["10.0.0.1"],
                "169.254.169.254": ["169.254.169.254"],
            },
        )
        settings = Settings(
            _env_file=None,
            deployment_profile="self_hosted_team",
            mcp_allowed_private_hosts={"gateway-int.example.com"},
        )
        service, audit = _make_service(settings)
        with pytest.raises(MCPTransportUnavailable):
            service._adapter(_make_server(blocked_url))
        audit.record.assert_not_called()

    def test_non_personal_desktop_with_empty_allowlist_unchanged(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _mock_dns(monkeypatch, {"gateway-int.example.com": ["10.10.1.117"]})
        settings = Settings(_env_file=None, deployment_profile="self_hosted_team")
        service, _ = _make_service(settings)
        with pytest.raises(
            MCPTransportUnavailable,
            match="MCP endpoint resolved to a private, link-local, or reserved address",
        ):
            service._adapter(_make_server("https://gateway-int.example.com/mcp"))

    def test_loopback_bridge_union_preserves_configured_hosts(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _mock_dns(
            monkeypatch,
            {
                "127.0.0.1": ["127.0.0.1"],
                "bridge.internal": ["10.20.0.5"],
                HOST_DOCKER_HOST: ["192.168.65.2"],
            },
        )
        settings_bridge = Settings(
            _env_file=None,
            deployment_profile="self_hosted_team",
            host_bridge_url="http://bridge.internal:34115",
            mcp_allowed_private_hosts={"gateway-int.example.com"},
        )
        service_bridge, _ = _make_service(settings_bridge)
        adapter_bridge = service_bridge._adapter(_make_server("http://127.0.0.1:8080/mcp"))
        assert adapter_bridge.allow_private_hosts == frozenset(
            {"gateway-int.example.com", "bridge.internal"}
        )

        settings_direct = Settings(
            _env_file=None,
            deployment_profile="personal_desktop",
            host_access_mode="direct",
            mcp_allowed_private_hosts={"gateway-int.example.com"},
        )
        monkeypatch.setattr("app.core.config.running_in_container", lambda: True)
        monkeypatch.setattr("app.services.mcp_skills.is_loopback_url", lambda _: True)
        monkeypatch.setattr(
            "app.services.mcp_skills.resolve_loopback_url",
            lambda **_: f"http://{HOST_DOCKER_HOST}:8080/mcp",
        )
        service_direct, _ = _make_service(settings_direct)
        adapter_direct = service_direct._adapter(_make_server("http://127.0.0.1:8080/mcp"))
        assert adapter_direct.allow_private_hosts == frozenset(
            {"gateway-int.example.com", HOST_DOCKER_HOST}
        )

    def test_pinned_backend_enforces_exact_allowlist(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _mock_dns(
            monkeypatch,
            {
                "gateway-int.example.com": ["10.10.1.117"],
                "evil.gateway-int.example.com": ["10.10.1.117"],
            },
        )
        backend = PinnedMCPBackend(
            "evil.gateway-int.example.com",
            allow_private_hosts=frozenset({"gateway-int.example.com"}),
        )
        with pytest.raises(httpcore.ConnectError, match="unauthorized private address"):
            backend.connect_tcp("evil.gateway-int.example.com", 443)


class TestDeploymentProfileOutboundPolicy:
    @pytest.mark.parametrize(
        ("url", "dns_map"),
        [
            ("http://127.0.0.1:8080/mcp", {"127.0.0.1": ["127.0.0.1"]}),
            ("http://localhost:8080/mcp", {"localhost": ["127.0.0.1"]}),
            ("http://[::1]:8080/mcp", {"::1": ["::1"]}),
            ("https://gateway-int.example.com/mcp", {"gateway-int.example.com": ["10.10.1.117", "10.10.1.55"]}),
            ("http://10.20.30.40:8080/mcp", {"10.20.30.40": ["10.20.30.40"]}),
            ("https://172.16.5.10/mcp", {"172.16.5.10": ["172.16.5.10"]}),
            ("https://192.168.1.50/mcp", {"192.168.1.50": ["192.168.1.50"]}),
            ("https://169.254.1.10/mcp", {"169.254.1.10": ["169.254.1.10"]}),
            ("https://[fc00::1]/mcp", {"fc00::1": ["fc00::1"]}),
            ("https://1.1.1.1/mcp", {"1.1.1.1": ["1.1.1.1"]}),
        ],
    )
    def test_desktop_allows_loopback_private_link_local_ula_and_public(
        self, monkeypatch: pytest.MonkeyPatch, url: str, dns_map: dict[str, list[str]]
    ) -> None:
        _mock_dns(monkeypatch, dns_map)
        settings = Settings(_env_file=None, deployment_profile="personal_desktop")
        service, _ = _make_service(settings)
        adapter = service._adapter(_make_server(url))
        assert adapter.allow_private_networks is True
        assert adapter.allow_loopback is True

    @pytest.mark.parametrize(
        ("url", "dns_map"),
        [
            ("http://169.254.169.254/latest/meta-data", {"169.254.169.254": ["169.254.169.254"]}),
            ("https://metadata.internal/mcp", {"metadata.internal": ["169.254.169.254"]}),
            ("http://100.100.100.200/latest/meta-data", {"100.100.100.200": ["100.100.100.200"]}),
            ("https://[::ffff:169.254.169.254]/mcp", {"::ffff:169.254.169.254": ["::ffff:169.254.169.254"]}),
        ],
    )
    def test_cloud_metadata_blocked_even_on_desktop(
        self, monkeypatch: pytest.MonkeyPatch, url: str, dns_map: dict[str, list[str]]
    ) -> None:
        _mock_dns(monkeypatch, dns_map)
        for profile in ("personal_desktop", "cloud_saas"):
            settings = Settings(_env_file=None, deployment_profile=profile)
            service, _ = _make_service(settings)
            with pytest.raises(MCPTransportUnavailable, match="blocked cloud metadata address"):
                service._adapter(_make_server(url))

    @pytest.mark.parametrize(
        ("url", "dns_map", "expected_msg"),
        [
            ("http://127.0.0.1:8080/mcp", {"127.0.0.1": ["127.0.0.1"]}, "cloud deployment mode"),
            ("https://localhost/mcp", {"localhost": ["127.0.0.1"]}, "cloud deployment mode"),
            ("https://[::1]/mcp", {"::1": ["::1"]}, "cloud deployment mode"),
            ("https://gateway-int.example.com/mcp", {"gateway-int.example.com": ["10.10.1.117"]}, "cloud deployment mode"),
            ("https://mixed.example.com/mcp", {"mixed.example.com": ["1.1.1.1", "10.0.0.1"]}, "cloud deployment mode"),
            ("https://172.16.0.1/mcp", {"172.16.0.1": ["172.16.0.1"]}, "cloud deployment mode"),
            ("https://192.168.1.1/mcp", {"192.168.1.1": ["192.168.1.1"]}, "cloud deployment mode"),
            ("https://169.254.1.1/mcp", {"169.254.1.1": ["169.254.1.1"]}, "cloud deployment mode"),
            ("https://[fc00::1]/mcp", {"fc00::1": ["fc00::1"]}, "cloud deployment mode"),
        ],
    )
    def test_cloud_rejects_loopback_and_private_ranges(
        self,
        monkeypatch: pytest.MonkeyPatch,
        url: str,
        dns_map: dict[str, list[str]],
        expected_msg: str,
    ) -> None:
        _mock_dns(monkeypatch, dns_map)
        settings = Settings(_env_file=None, deployment_profile="cloud_saas")
        service, _ = _make_service(settings)
        with pytest.raises(MCPTransportUnavailable, match=expected_msg):
            service._adapter(_make_server(url))

    def test_cloud_allows_public_ip_literal(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _mock_dns(monkeypatch, {"1.1.1.1": ["1.1.1.1"]})
        settings = Settings(_env_file=None, deployment_profile="cloud_saas")
        service, _ = _make_service(settings)
        adapter = service._adapter(_make_server("https://1.1.1.1/mcp"))
        assert adapter.endpoint_url == "https://1.1.1.1/mcp"
        assert adapter.allow_private_networks is False
        assert adapter.allow_loopback is False

    def test_cloud_blocks_dns_rebinding_at_connect_time(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _mock_dns(monkeypatch, {"rebind.example.com": ["1.1.1.1"]})
        settings = Settings(_env_file=None, deployment_profile="cloud_saas")
        service, _ = _make_service(settings)
        adapter = service._adapter(_make_server("https://rebind.example.com/mcp"))

        _mock_dns(monkeypatch, {"rebind.example.com": ["10.0.0.1"]})
        client = adapter._client()
        try:
            backend = client._transport._pool._network_backend
            with pytest.raises(httpcore.ConnectError, match="cloud deployment mode"):
                backend.connect_tcp("rebind.example.com", 443)
        finally:
            client.close()

    def test_strict_egress_rollback_enforces_strict_mode_on_desktop(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _mock_dns(monkeypatch, {"gateway-int.example.com": ["10.10.1.117"]})
        settings = Settings(
            _env_file=None,
            deployment_profile="personal_desktop",
            mcp_strict_egress=True,
        )
        service, _ = _make_service(settings)
        with pytest.raises(
            MCPTransportUnavailable,
            match="MCP endpoint resolved to a private, link-local, or reserved address",
        ):
            service._adapter(_make_server("https://gateway-int.example.com/mcp"))
