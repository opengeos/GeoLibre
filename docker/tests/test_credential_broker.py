"""Unit coverage for container credential broker nginx config generation (#1679)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "credential_broker", ROOT / "docker" / "credential_broker.py"
)
cb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cb)


def _sample_route(**overrides):
    route = {
        "id": "mapbox-sat",
        "upstreamBaseUrl": "https://api.mapbox.com/styles/v1/demo/",
        "authType": "header",
        "authName": "Authorization",
        "authPrefix": "Bearer ",
        "credentialEnv": "MAPBOX_SECRET",
        "allowedOrigins": ["https://maps.example.org"],
        "allowedMethods": ["GET", "HEAD"],
        "rateLimitPerMinute": 120,
    }
    route.update(overrides)
    return route


def test_disabled_generates_not_found_stub(tmp_path):
    http_conf = tmp_path / "http.conf"
    proxy_conf = tmp_path / "proxy.conf"
    manifest = cb.write_broker_configs(http_conf, proxy_conf, env={})
    assert manifest == []
    assert "disabled" in http_conf.read_text()
    proxy = proxy_conf.read_text()
    assert "location ^~ /broker/ {" in proxy
    assert 'add_header X-GeoLibre-Broker-Status "not-found" always;' in proxy
    assert "return 404" in proxy


def test_header_and_query_routes_generate_hardened_nginx_configs(tmp_path):
    routes = [
        _sample_route(),
        _sample_route(
            id="google-3d",
            upstreamBaseUrl="https://tile.googleapis.com:443/v1/3dtiles",
            authType="query",
            authName="key",
            authPrefix="",
            credentialEnv="GOOGLE_KEY",
            allowedOrigins=["https://maps.example.org:443"],
            rateLimitPerMinute=60,
        ),
        _sample_route(
            id="ipv6-route",
            upstreamBaseUrl="https://[2001:4860:4860::8888]/odata/$metadata",
            authType="header",
            authName="X-Api-Key",
            authPrefix="",
            credential="v6-secret",
            credentialEnv=None,
            allowedOrigins=["https://maps.example.org"],
            rateLimitPerMinute=30,
        ),
    ]

    env = {
        "GEOLIBRE_CREDENTIAL_BROKER": json.dumps(routes),
        "MAPBOX_SECRET": 'sk.abc$123"quoted',
        "GOOGLE_KEY": "AIza+Secret/Key=",
    }
    http_conf = tmp_path / "http.conf"
    proxy_conf = tmp_path / "proxy.conf"
    manifest = cb.write_broker_configs(http_conf, proxy_conf, env=env)

    # Public manifest must never expose secrets.
    manifest_text = json.dumps(manifest)
    assert "MAPBOX_SECRET" not in manifest_text
    assert "sk.abc" not in manifest_text
    assert "AIza" not in manifest_text
    assert "v6-secret" not in manifest_text
    assert manifest == [
        {
            "id": "mapbox-sat",
            "brokerUrl": "/broker/mapbox-sat",
            "upstreamBaseUrl": "https://api.mapbox.com/styles/v1/demo/",
        },
        {
            "id": "google-3d",
            "brokerUrl": "/broker/google-3d",
            "upstreamBaseUrl": "https://tile.googleapis.com/v1/3dtiles",
        },
        {
            "id": "ipv6-route",
            "brokerUrl": "/broker/ipv6-route",
            "upstreamBaseUrl": "https://[2001:4860:4860::8888]/odata/%24metadata",
        },
    ]

    http_text = http_conf.read_text()
    assert 'default "$";' in http_text
    assert "map $request_uri $geolibre_broker_raw_path" in http_text
    assert "map $geolibre_broker_raw_path $geolibre_broker_bad_path" in http_text
    assert "limit_req_zone $binary_remote_addr zone=geolibre_broker_0:2m rate=120r/m;" in http_text
    assert "limit_req_zone $binary_remote_addr zone=geolibre_broker_1:2m rate=60r/m;" in http_text
    assert '"https://maps.example.org" 1;' in http_text

    proxy_text = proxy_conf.read_text()
    assert "location = /broker/mapbox-sat {" in proxy_text
    assert "location ^~ /broker/mapbox-sat/ {" in proxy_text
    assert "proxy_pass https://api.mapbox.com/styles/v1/demo/;" in proxy_text
    assert (
        'proxy_set_header Authorization "Bearer sk.abc${geolibre_broker_dollar}123\\"quoted";'
        in proxy_text
    )
    assert "proxy_ssl_verify on;" in proxy_text
    assert "proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;" in proxy_text
    assert "proxy_ssl_verify_depth 3;" in proxy_text
    assert "proxy_ssl_verify_depth 2;" not in proxy_text
    assert "proxy_redirect off;" in proxy_text
    assert "proxy_intercept_errors on;" in proxy_text
    assert "error_page 301 302 303 307 308 = @geolibre_broker_redirect_blocked;" in proxy_text
    assert "location @geolibre_broker_redirect_blocked {" in proxy_text
    assert "proxy_hide_header Set-Cookie;" in proxy_text
    assert "proxy_hide_header WWW-Authenticate;" in proxy_text
    assert 'proxy_set_header Cookie "";' in proxy_text
    assert "limit_except OPTIONS GET HEAD {" in proxy_text
    assert "if ($geolibre_broker_origin_ok_0 = 0)" in proxy_text

    assert "location = /broker/google-3d {" in proxy_text
    assert "proxy_pass https://tile.googleapis.com/v1/3dtiles;" in proxy_text
    assert "location ^~ /broker/google-3d/ {" in proxy_text
    assert "proxy_pass https://tile.googleapis.com/v1/3dtiles/;" in proxy_text
    assert 'if ($args ~* "(?:^|&)(?:key|[^&=]*%[0-9a-f]{2}[^&=]*)=")' in proxy_text
    assert "key=AIza%2BSecret%2FKey%3D" in proxy_text
    assert "if ($request_method = OPTIONS)" in proxy_text
    assert (
        "add_header Access-Control-Allow-Origin $geolibre_broker_caller_origin always;"
        in proxy_text
    )

    # IPv6 literal host keeps brackets and encodes literal '$' in upstream path.
    assert "proxy_pass https://[2001:4860:4860::8888]/odata/%24metadata;" in proxy_text
    assert "proxy_set_header Host [2001:4860:4860::8888];" in proxy_text


def test_file_based_broker_config(tmp_path):
    cfg_file = tmp_path / "broker.json"
    cfg_file.write_text(json.dumps([_sample_route(credential="inline-secret", credentialEnv=None)]))
    env = {"GEOLIBRE_CREDENTIAL_BROKER_FILE": str(cfg_file)}
    routes = cb.load_broker_routes(env)
    assert len(routes) == 1
    assert routes[0]["secret"] == "inline-secret"


@pytest.mark.parametrize(
    "bad_route",
    [
        _sample_route(id="../escape"),
        _sample_route(upstreamBaseUrl="http://api.mapbox.com/v1/"),
        _sample_route(upstreamBaseUrl="https://127.0.0.1/tiles/"),
        _sample_route(upstreamBaseUrl="https://127.0.0.1./tiles/"),
        _sample_route(upstreamBaseUrl="https://127.1/tiles/"),
        _sample_route(upstreamBaseUrl="https://0x7f.1/tiles/"),
        _sample_route(upstreamBaseUrl="https://0x7f.0x1/tiles/"),
        _sample_route(upstreamBaseUrl="https://0177.0.0.1/tiles/"),
        _sample_route(upstreamBaseUrl="https://2130706433/tiles/"),
        _sample_route(upstreamBaseUrl="https://api.mapbox.com:8443/v1/"),
        _sample_route(upstreamBaseUrl="https://api.mapbox.com:99999/v1/"),
        _sample_route(upstreamBaseUrl="https://api.mapbox.com/v1/?key=1"),
        _sample_route(upstreamBaseUrl="https://api.mapbox.com/v1/../secret"),
        _sample_route(upstreamBaseUrl="https://api.mapbox.com;return 200 pwned;/v1/"),
        _sample_route(allowedOrigins=['https://evil.com" 1; #']),
        _sample_route(authType="header", authName="Cookie"),
        _sample_route(authType="header", authName="Host"),
        _sample_route(authType="header", credential="non-ascii-é", credentialEnv=None),
        _sample_route(authType="query", authName="bad name"),
        _sample_route(allowedMethods=["DELETE"]),
        _sample_route(allowedOrigins=None),
        _sample_route(allowedOrigins=[]),
        _sample_route(allowedOrigins=["https://maps.example.org/path"]),
        _sample_route(allowedOrigins=["https://maps.example.org:99999"]),
        _sample_route(allowedOrigins=["*"]),
        _sample_route(rateLimitPerMinute=0),
        _sample_route(credential="a\r\nb", credentialEnv=None),
        _sample_route(credential="inline", credentialEnv="MAPBOX_SECRET"),
    ],
)
def test_rejects_unsafe_route_configs(bad_route):
    env = {
        "GEOLIBRE_CREDENTIAL_BROKER": json.dumps([bad_route]),
        "MAPBOX_SECRET": "valid-secret",
    }
    with pytest.raises(ValueError, match="ERROR:"):
        cb.load_broker_routes(env)


def test_rejects_missing_secret_env_and_both_sources(tmp_path):
    with pytest.raises(ValueError, match="unset or empty"):
        cb.load_broker_routes({"GEOLIBRE_CREDENTIAL_BROKER": json.dumps([_sample_route()])})

    cfg = tmp_path / "b.json"
    cfg.write_text("[]")
    with pytest.raises(ValueError, match="not both"):
        cb.load_broker_routes(
            {
                "GEOLIBRE_CREDENTIAL_BROKER": "[]",
                "GEOLIBRE_CREDENTIAL_BROKER_FILE": str(cfg),
            }
        )


def test_write_broker_configs_restricts_file_mode(tmp_path):
    http_conf = tmp_path / "http.conf"
    proxy_conf = tmp_path / "proxy.conf"
    http_conf.write_text("old", encoding="utf-8")
    proxy_conf.write_text("old", encoding="utf-8")
    http_conf.chmod(0o644)
    proxy_conf.chmod(0o644)

    env = {
        "GEOLIBRE_CREDENTIAL_BROKER": json.dumps([_sample_route()]),
        "MAPBOX_SECRET": "valid-secret",
    }
    cb.write_broker_configs(http_conf=http_conf, proxy_conf=proxy_conf, env=env)
    assert (http_conf.stat().st_mode & 0o777) == 0o640
    assert (proxy_conf.stat().st_mode & 0o777) == 0o640


def test_entrypoint_ai_proxy_enforces_tls_verification_and_exact_disabled_prefix():
    entrypoint = (Path(__file__).resolve().parents[1] / "entrypoint.sh").read_text(encoding="utf-8")
    assert "proxy_ssl_verify on;" in entrypoint
    assert "proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;" in entrypoint
    assert "location = /ai {" in entrypoint
    assert "location ^~ /ai/ {" in entrypoint
    assert "location ^~ /ai {" not in entrypoint


def test_allows_single_terminal_dns_root_dot_in_origin():
    assert cb._validate_origin("https://maps.example.org.") == "https://maps.example.org."
    with pytest.raises(ValueError, match="ERROR:"):
        cb._validate_origin("https://maps.example.org..")
    with pytest.raises(ValueError, match="ERROR:"):
        cb._validate_origin("https://.")


def test_credential_env_names_and_cli_flag(tmp_path, monkeypatch, capsys):
    routes = [
        _sample_route(id="r1", credentialEnv="MAPBOX_SECRET"),
        _sample_route(id="r2", credentialEnv="GOOGLE_KEY"),
        _sample_route(id="r3", credentialEnv="MAPBOX_SECRET"),
        _sample_route(id="r4", credential="inline-secret", credentialEnv=None),
    ]
    cfg_file = tmp_path / "broker.json"
    cfg_file.write_text(json.dumps(routes), encoding="utf-8")

    env = {
        "GEOLIBRE_CREDENTIAL_BROKER_FILE": str(cfg_file),
        "MAPBOX_SECRET": "mapbox-tok",
        "GOOGLE_KEY": "google-tok",
    }
    loaded = cb.load_broker_routes(env)
    assert cb.credential_env_names(loaded) == ["GOOGLE_KEY", "MAPBOX_SECRET"]

    monkeypatch.delenv("GEOLIBRE_CREDENTIAL_BROKER", raising=False)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    rc = cb.main(["--print-credential-envs"])
    assert rc == 0
    assert capsys.readouterr().out.splitlines() == ["GOOGLE_KEY", "MAPBOX_SECRET"]

    monkeypatch.delenv("GEOLIBRE_CREDENTIAL_BROKER_FILE", raising=False)
    assert cb.main(["--print-credential-envs"]) == 0
    assert capsys.readouterr().out == ""
