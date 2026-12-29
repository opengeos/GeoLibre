"""Strict offline mode in the sidecar."""

from __future__ import annotations

import os

import pytest

from geolibre_server.app import network_policy as np


@pytest.fixture
def strict(monkeypatch):
    monkeypatch.setenv(np.NETWORK_MODE_ENV, "strict-offline")


def test_mode_defaults_to_online(monkeypatch):
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)
    assert np.network_mode() == "online"
    assert not np.is_strict_offline()
    monkeypatch.setenv(np.NETWORK_MODE_ENV, "airplane")
    assert np.network_mode() == "online"
    monkeypatch.setenv(np.NETWORK_MODE_ENV, " Strict-Offline ")
    assert np.is_strict_offline()


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:8001/health",
        "http://localhost:8001/models",
        "http://[::1]:8001/health",
        "http://samgeo.localhost/health",
        "http://127.0.0.2:9000/x",
    ],
)
def test_loopback_urls_pass_in_strict_mode(strict, url):
    np.check_egress(url)  # no exception
    assert np.is_loopback_url(url)


@pytest.mark.parametrize(
    "url",
    [
        "https://samgeo.example.com/health",
        "http://127.0.0.1.example.com/x",
        "http://10.0.0.5:8001/health",
        "https://github.com/astral-sh/uv/releases/download/x/uv.tar.gz",
    ],
)
def test_remote_urls_are_refused_in_strict_mode(strict, url):
    with pytest.raises(np.EgressBlockedError) as raised:
        np.check_egress(url)
    assert "strict offline" in str(raised.value)
    assert "?" not in str(raised.value)


def test_remote_urls_pass_when_online(monkeypatch):
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)
    np.check_egress("https://samgeo.example.com/health")


def test_error_redacts_credentials_and_query(strict):
    with pytest.raises(np.EgressBlockedError) as raised:
        np.check_egress("https://user:secret@api.example.com/v1?token=abc#frag")
    message = str(raised.value)
    assert "secret" not in message and "token" not in message
    assert "api.example.com" in message


@pytest.mark.parametrize(
    "path, remote",
    [
        ("/data/site/buildings.gpkg", False),
        ("C:\\data\\dem.tif", False),
        ("~/dem.tif", False),
        ("file:///data/dem.tif", False),
        ("/vsicurl/https://example.com/dem.tif", True),
        ("/vsis3/bucket/dem.tif", True),
        ("/vsicurl_streaming/https://example.com/dem.tif", True),
        ("https://example.com/dem.tif", True),
        ("s3://bucket/dem.tif", True),
        ("  HTTP://example.com/x", True),
    ],
)
def test_remote_path_detection(path, remote):
    assert np.is_remote_path(path) is remote


def test_check_local_path_only_bites_in_strict_mode(monkeypatch):
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)
    np.check_local_path("/vsicurl/https://example.com/dem.tif")
    monkeypatch.setenv(np.NETWORK_MODE_ENV, "strict-offline")
    np.check_local_path("/data/dem.tif")
    with pytest.raises(np.EgressBlockedError):
        np.check_local_path("/vsicurl/https://example.com/dem.tif")


def test_gdal_environment_is_only_applied_in_strict_mode(monkeypatch):
    for key in ("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", "PROJ_NETWORK", "GDAL_HTTP_TIMEOUT"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)
    np.apply_gdal_environment()
    assert "PROJ_NETWORK" not in os.environ

    monkeypatch.setenv(np.NETWORK_MODE_ENV, "strict-offline")
    monkeypatch.setenv("GDAL_HTTP_TIMEOUT", "30")  # operator's own value wins
    np.apply_gdal_environment()
    assert os.environ["CPL_VSIL_CURL_ALLOWED_EXTENSIONS"] == "none"
    assert os.environ["PROJ_NETWORK"] == "OFF"
    assert os.environ["GDAL_HTTP_TIMEOUT"] == "30"
