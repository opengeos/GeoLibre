"""Tests for nginx caller-identity header stripping and trusted header substitution."""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
ENTRYPOINT = ROOT / "docker" / "entrypoint.sh"
NGINX_CONF = ROOT / "docker" / "nginx.conf"


def _extract_nginx_render_script() -> str:
    text = ENTRYPOINT.read_text(encoding="utf-8")
    match = re.search(
        r"python -c '([^']*__GEOLIBRE_USER_HEADER_VALUE__[^']*)'",
        text,
        flags=re.DOTALL,
    )
    assert match is not None, "Could not locate nginx template rendering block in entrypoint.sh"
    return match.group(1)


def _render_nginx_conf(
    tmp_path: Path, env_overrides: dict[str, str]
) -> subprocess.CompletedProcess:
    template_path = tmp_path / "nginx.conf.template"
    output_path = tmp_path / "default.conf"
    deployment_path = tmp_path / "deployment.json"
    template_path.write_text(NGINX_CONF.read_text(encoding="utf-8"), encoding="utf-8")
    deployment_path.write_text('{"version": 1}\n', encoding="utf-8")

    script = _extract_nginx_render_script()
    patched = (
        script.replace("/etc/nginx/nginx.conf.template", str(template_path))
        .replace("/etc/nginx/conf.d/default.conf", str(output_path))
        .replace("/usr/share/nginx/html/deployment.json", str(deployment_path))
    )

    env = {
        "PATH": os.environ.get("PATH", ""),
        "GEOLIBRE_SIDECAR_TOKEN": "test-sidecar-token",
    }
    env.update(env_overrides)
    return subprocess.run(
        [sys.executable, "-c", patched],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_nginx_blanks_caller_identity_headers_by_default(tmp_path: Path) -> None:
    proc = _render_nginx_conf(tmp_path, {})
    assert proc.returncode == 0, proc.stderr
    rendered = (tmp_path / "default.conf").read_text(encoding="utf-8")
    assert 'proxy_set_header X-GeoLibre-User "";' in rendered
    assert 'proxy_set_header X-GeoLibre-Roles "";' in rendered
    assert "__GEOLIBRE_USER_HEADER_VALUE__" not in rendered
    assert "__GEOLIBRE_ROLES_HEADER_VALUE__" not in rendered


def test_nginx_forwards_configured_trusted_user_and_roles_headers(tmp_path: Path) -> None:
    proc = _render_nginx_conf(
        tmp_path,
        {
            "GEOLIBRE_TRUSTED_USER_HEADER": "X-Auth-Request-User",
            "GEOLIBRE_TRUSTED_ROLES_HEADER": "X-Auth-Request-Groups",
        },
    )
    assert proc.returncode == 0, proc.stderr
    rendered = (tmp_path / "default.conf").read_text(encoding="utf-8")
    assert "proxy_set_header X-GeoLibre-User $http_x_auth_request_user;" in rendered
    assert "proxy_set_header X-GeoLibre-Roles $http_x_auth_request_groups;" in rendered


@pytest.mark.parametrize(
    "env_overrides,expected_error",
    [
        (
            {"GEOLIBRE_TRUSTED_USER_HEADER": "X_Auth_User"},
            "without underscores",
        ),
        (
            {
                "GEOLIBRE_TRUSTED_USER_HEADER": "X-Auth-User",
                "GEOLIBRE_TRUSTED_ROLES_HEADER": "X_Auth_Roles",
            },
            "without underscores",
        ),
        (
            {"GEOLIBRE_TRUSTED_ROLES_HEADER": "X-Auth-Groups"},
            "requires GEOLIBRE_TRUSTED_USER_HEADER",
        ),
    ],
)
def test_entrypoint_rejects_invalid_trusted_identity_header_config(
    tmp_path: Path, env_overrides: dict[str, str], expected_error: str
) -> None:
    proc = _render_nginx_conf(tmp_path, env_overrides)
    assert proc.returncode != 0
    assert expected_error in proc.stderr


def test_entrypoint_enables_trusted_header_mode_only_when_user_header_configured() -> None:
    text = ENTRYPOINT.read_text(encoding="utf-8")
    assert 'if [ -n "${GEOLIBRE_TRUSTED_USER_HEADER:-}" ]' in text
    assert "export GEOLIBRE_TRUST_IDENTITY_HEADERS=1" in text
