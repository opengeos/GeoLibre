"""Tests for nginx caller-identity header stripping and trusted header substitution."""

from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
DOCKERFILE = ROOT / "Dockerfile"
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


LOOPBACK_SOURCES = {
    "http://127.0.0.1:*",
    "http://localhost:*",
    "ws://127.0.0.1:*",
    "ws://localhost:*",
}


def _app_connect_src(rendered: str) -> list[str]:
    """Return the connect-src sources of the app policy, the one that names the relay."""
    policies = re.findall(r'add_header Content-Security-Policy "([^"]*)" always;', rendered)
    (policy,) = [policy for policy in policies if "wss://collab.geolibre.app" in policy]
    (connect_src,) = [
        directive.split()[1:]
        for directive in policy.split(";")
        if directive.split()[:1] == ["connect-src"]
    ]
    return connect_src


@pytest.mark.parametrize("value", [None, "", "1", " True "])
def test_nginx_allows_loopback_connections_by_default(tmp_path: Path, value: str | None) -> None:
    env = {} if value is None else {"GEOLIBRE_CSP_ALLOW_LOOPBACK": value}
    proc = _render_nginx_conf(tmp_path, env)
    assert proc.returncode == 0, proc.stderr
    connect_src = _app_connect_src((tmp_path / "default.conf").read_text(encoding="utf-8"))
    assert LOOPBACK_SOURCES <= set(connect_src)


@pytest.mark.parametrize("value", ["0", " False "])
def test_nginx_drops_loopback_connections_when_disabled(tmp_path: Path, value: str) -> None:
    allowed = _render_nginx_conf(tmp_path, {})
    assert allowed.returncode == 0, allowed.stderr
    before = _app_connect_src((tmp_path / "default.conf").read_text(encoding="utf-8"))

    proc = _render_nginx_conf(tmp_path, {"GEOLIBRE_CSP_ALLOW_LOOPBACK": value})
    assert proc.returncode == 0, proc.stderr
    rendered = (tmp_path / "default.conf").read_text(encoding="utf-8")
    assert _app_connect_src(rendered) == [
        source for source in before if source not in LOOPBACK_SOURCES
    ]
    for policy in re.findall(r"add_header Content-Security-Policy .*", rendered):
        assert "localhost" not in policy
        assert "127.0.0.1" not in policy


def test_entrypoint_rejects_unknown_loopback_setting(tmp_path: Path) -> None:
    proc = _render_nginx_conf(tmp_path, {"GEOLIBRE_CSP_ALLOW_LOOPBACK": "off"})
    assert proc.returncode != 0
    assert "ERROR: GEOLIBRE_CSP_ALLOW_LOOPBACK must be 1, true, 0, or false." in proc.stderr
    assert not (tmp_path / "default.conf").exists()


def test_nginx_rendered_config_has_0640_permissions(tmp_path: Path) -> None:
    proc = _render_nginx_conf(tmp_path, {})
    assert proc.returncode == 0, proc.stderr
    mode = stat.S_IMODE((tmp_path / "default.conf").stat().st_mode)
    assert mode == 0o640, f"Expected 0640 on rendered nginx config, got {oct(mode)}"


def test_entrypoint_sets_nginx_config_group_and_0640_mode() -> None:
    text = ENTRYPOINT.read_text(encoding="utf-8")
    assert "chown root:www-data /etc/nginx/conf.d/default.conf" in text
    assert "chmod 640 /etc/nginx/conf.d/default.conf" in text


def test_dockerfile_creates_unprivileged_geolibre_user_and_copies_policy_core() -> None:
    text = DOCKERFILE.read_text(encoding="utf-8")
    assert "groupadd --gid 1000 geolibre" in text
    assert "useradd --uid 1000 --gid 1000" in text
    assert "chown -R geolibre:geolibre /data /var/lib/geolibre" in text
    assert (
        "COPY backend/geolibre_server_api/geolibre_server_api/group_policies.py "
        "/usr/local/lib/geolibre/group_policies.py"
    ) in text


def test_entrypoint_drops_privileges_for_uvicorn_and_refuses_root_fallback() -> None:
    text = ENTRYPOINT.read_text(encoding="utf-8")
    assert 'SIDECAR_USER="${GEOLIBRE_SIDECAR_USER:-geolibre}"' in text
    assert (
        'setpriv --reuid="$SIDECAR_UID" --regid="$SIDECAR_GID" --init-groups --no-new-privs' in text
    )
    assert "refusing to run sidecar as root" in text
    assert "GEOLIBRE_SIDECAR_USER must be a non-root user" in text


def _extract_entrypoint_python_block(marker: str) -> str:
    text = ENTRYPOINT.read_text(encoding="utf-8")
    for match in re.finditer(r"python -c '([^']*)'", text, flags=re.DOTALL):
        if marker in match.group(1):
            return match.group(1)
    raise AssertionError(f"Could not locate python block containing {marker!r} in entrypoint.sh")


def test_real_ip_config_generated_unconditionally_at_server_level(tmp_path: Path) -> None:
    nginx_text = NGINX_CONF.read_text(encoding="utf-8")
    assert "include /etc/nginx/geolibre-real-ip.conf;" in nginx_text
    dockerfile_text = DOCKERFILE.read_text(encoding="utf-8")
    assert "/etc/nginx/geolibre-real-ip.conf" in dockerfile_text

    real_ip_script = _extract_entrypoint_python_block("/etc/nginx/geolibre-real-ip.conf")
    out_file = tmp_path / "geolibre-real-ip.conf"
    patched = real_ip_script.replace("/etc/nginx/geolibre-real-ip.conf", str(out_file))

    proc_empty = subprocess.run(
        [sys.executable, "-c", patched],
        env={"PATH": os.environ.get("PATH", "")},
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_empty.returncode == 0, proc_empty.stderr
    assert "disabled" in out_file.read_text(encoding="utf-8")

    proc_valid = subprocess.run(
        [sys.executable, "-c", patched],
        env={
            "PATH": os.environ.get("PATH", ""),
            "GEOLIBRE_TRUSTED_PROXIES": "10.0.0.0/8, 192.168.1.5",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_valid.returncode == 0, proc_valid.stderr
    rendered = out_file.read_text(encoding="utf-8")
    assert "set_real_ip_from 10.0.0.0/8;" in rendered
    assert "set_real_ip_from 192.168.1.5/32;" in rendered
    assert "real_ip_header X-Forwarded-For;" in rendered
    assert "real_ip_recursive on;" in rendered

    proc_invalid = subprocess.run(
        [sys.executable, "-c", patched],
        env={
            "PATH": os.environ.get("PATH", ""),
            "GEOLIBRE_TRUSTED_PROXIES": "not-a-cidr",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_invalid.returncode != 0
    assert "is not an IP address or CIDR" in proc_invalid.stderr


def test_csrf_sec_fetch_site_guard_in_nginx_and_ai_proxy(tmp_path: Path) -> None:
    nginx_text = NGINX_CONF.read_text(encoding="utf-8")
    assert "map $http_sec_fetch_site $geolibre_csrf_blocked {" in nginx_text
    assert '    "" 0;' in nginx_text
    assert '    "same-origin" 0;' in nginx_text
    assert '    "none" 0;' in nginx_text
    assert "if ($geolibre_csrf_blocked = 1)" in nginx_text
    # nginx forbids `default_type` inside `if` blocks; keep it at location level.
    assert not re.search(
        r"if\s*\(\$geolibre_csrf_blocked\s*=\s*1\)\s*\{[^}]*default_type",
        nginx_text,
        flags=re.DOTALL,
    )

    ai_script = _extract_entrypoint_python_block("/etc/nginx/geolibre-ai-proxy.conf")
    out_file = tmp_path / "geolibre-ai-proxy.conf"
    patched = ai_script.replace("/etc/nginx/geolibre-ai-proxy.conf", str(out_file))

    proc = subprocess.run(
        [sys.executable, "-c", patched],
        env={
            "PATH": os.environ.get("PATH", ""),
            "GEOLIBRE_AI_PROXY_URL": "https://ai.geolibre.app",
            "GEOLIBRE_AI_PROXY_TOKEN": "tok-123",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    ai_conf = out_file.read_text(encoding="utf-8")
    assert "default_type application/json;" in ai_conf
    assert "if ($geolibre_csrf_blocked = 1)" in ai_conf
    assert 'return 403 \'{"detail":"Cross-site request blocked"}\';' in ai_conf
    assert not re.search(
        r"if\s*\(\$geolibre_csrf_blocked\s*=\s*1\)\s*\{[^}]*default_type",
        ai_conf,
        flags=re.DOTALL,
    )
    assert "set_real_ip_from" not in ai_conf

    for bad_host in ("https://0x7f.1", "https://0x7f.0x1", "https://127.1", "https://2130706433"):
        bad_proc = subprocess.run(
            [sys.executable, "-c", patched],
            env={
                "PATH": os.environ.get("PATH", ""),
                "GEOLIBRE_AI_PROXY_URL": bad_host,
                "GEOLIBRE_AI_PROXY_TOKEN": "tok-123",
            },
            capture_output=True,
            text=True,
            check=False,
        )
        assert bad_proc.returncode != 0, f"expected {bad_host} to be rejected"


def test_entrypoint_scrubs_nginx_only_secrets_before_starting_sidecar(tmp_path: Path) -> None:
    text = ENTRYPOINT.read_text(encoding="utf-8")
    scrub_idx = text.index("--print-credential-envs")
    uvicorn_idx = text.index("python -m uvicorn geolibre_server.app.main:app")
    assert scrub_idx < uvicorn_idx

    match = re.search(
        r"(BROKER_CREDENTIAL_ENVS=.*?GEOLIBRE_CREDENTIAL_BROKER_FILE[^\n]*\n[^\n]*HASH)",
        text,
        flags=re.DOTALL,
    )
    assert match is not None, "Could not locate secret-scrubbing block in entrypoint.sh"

    broker_script = ROOT / "docker" / "credential_broker.py"
    scrub_block = match.group(1).replace(
        "python /usr/local/lib/geolibre/credential_broker.py",
        f'"{sys.executable}" "{broker_script}"',
    )

    broker_file = tmp_path / "broker.json"
    broker_file.write_text(
        '[{"id":"r1","upstreamBaseUrl":"https://api.mapbox.com/v1/",'
        '"authType":"header","authName":"Authorization","authPrefix":"Bearer ",'
        '"credentialEnv":"UPSTREAM_API_SECRET",'
        '"allowedOrigins":["https://maps.example.org"]}]',
        encoding="utf-8",
    )

    probe = (
        "set -e\n"
        + scrub_block
        + '\n"'
        + sys.executable
        + '" -c "import json, os; print(json.dumps(sorted(os.environ.keys())))"\n'
    )
    test_env = {
        "PATH": os.environ.get("PATH", ""),
        "GEOLIBRE_SIDECAR_TOKEN": "keep-sidecar-token",
        "GEOLIBRE_AI_PROXY_TOKEN": "secret-ai-token",
        "GEOLIBRE_AI_PROXY_URL": "https://ai.example.org",
        "GEOLIBRE_AUTH_USER": "admin",
        "GEOLIBRE_AUTH_PASSWORD": "secret-password",
        "GEOLIBRE_CREDENTIAL_BROKER_FILE": str(broker_file),
        "UPSTREAM_API_SECRET": "secret-upstream-key",
    }
    proc = subprocess.run(
        ["/bin/sh", "-c", probe],
        env=test_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    remaining_keys = set(json.loads(proc.stdout.strip()))
    assert "GEOLIBRE_SIDECAR_TOKEN" in remaining_keys
    for scrubbed in (
        "GEOLIBRE_AI_PROXY_TOKEN",
        "GEOLIBRE_AI_PROXY_URL",
        "GEOLIBRE_AUTH_USER",
        "GEOLIBRE_AUTH_PASSWORD",
        "GEOLIBRE_CREDENTIAL_BROKER",
        "GEOLIBRE_CREDENTIAL_BROKER_FILE",
        "UPSTREAM_API_SECRET",
    ):
        assert scrubbed not in remaining_keys, f"{scrubbed} leaked into sidecar environment"

    # Also verify inline GEOLIBRE_CREDENTIAL_BROKER is scrubbed along with its credentialEnv.
    inline_env = {
        "PATH": os.environ.get("PATH", ""),
        "GEOLIBRE_SIDECAR_TOKEN": "keep-sidecar-token",
        "GEOLIBRE_CREDENTIAL_BROKER": broker_file.read_text(encoding="utf-8"),
        "UPSTREAM_API_SECRET": "secret-upstream-key",
    }
    inline_proc = subprocess.run(
        ["/bin/sh", "-c", probe],
        env=inline_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert inline_proc.returncode == 0, inline_proc.stderr
    inline_keys = set(json.loads(inline_proc.stdout.strip()))
    assert "GEOLIBRE_SIDECAR_TOKEN" in inline_keys
    assert "GEOLIBRE_CREDENTIAL_BROKER" not in inline_keys
    assert "UPSTREAM_API_SECRET" not in inline_keys
