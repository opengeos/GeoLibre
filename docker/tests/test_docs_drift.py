"""Checks that the self-hosting docs keep up with the container and the app."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
DOCKER = ROOT / "docker"


def _documented(name: str, page: str) -> bool:
    return re.search(rf"(?<![\w.-]){re.escape(name)}(?![\w-]|\.\w)", page) is not None


def _settings(source: str) -> set[str]:
    """Names of the GEOLIBRE_* settings, without VITE_* names and template markers."""
    return set(re.findall(r"(?<!\w)GEOLIBRE_[A-Z0-9_]*[A-Z0-9](?!\w)", source))


def _nginx_policies() -> list[str]:
    conf = (DOCKER / "nginx.conf").read_text(encoding="utf-8")
    return re.findall(r'Content-Security-Policy "([^"]+)"', conf)


def _desktop_policies() -> list[str]:
    conf = ROOT / "apps" / "geolibre-desktop" / "src-tauri" / "tauri.conf.json"
    csp = json.loads(conf.read_text(encoding="utf-8"))["app"]["security"]["csp"]
    return [csp if isinstance(csp, str) else json.dumps(csp)]


def test_every_container_setting_is_in_the_self_hosting_guide() -> None:
    sources = [DOCKER / "entrypoint.sh", *sorted(DOCKER.glob("*.py"))]
    settings = set().union(*(_settings(path.read_text(encoding="utf-8")) for path in sources))
    assert "GEOLIBRE_SHARE_URL" in settings
    page = (ROOT / "docs" / "self-hosting.md").read_text(encoding="utf-8")
    missing = sorted(name for name in settings if not _documented(name, page))
    assert not missing, f"Document in docs/self-hosting.md: {missing}"


@pytest.mark.parametrize("policies", [_nginx_policies, _desktop_policies], ids=["web", "desktop"])
def test_every_csp_host_is_in_the_network_endpoints_page(policies) -> None:
    found = re.findall(r"(?:https?|wss?)://([a-z0-9.-]+)", " ".join(policies()))
    # Loopback, and Tauri's own protocols such as http://ipc.localhost.
    hosts = {h for h in found if h != "127.0.0.1" and not f".{h}".endswith(".localhost")}
    assert "cdn.jsdelivr.net" in hosts
    page = (ROOT / "docs" / "network-endpoints.md").read_text(encoding="utf-8")
    missing = sorted(host for host in hosts if not _documented(host, page))
    assert not missing, f"Document in docs/network-endpoints.md: {missing}"
