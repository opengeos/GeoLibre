"""Network egress policy in the sidecar."""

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
        # Chained, query-form, driver-prefixed and inline-XML remote paths.
        ("/vsizip//vsicurl/https://evil.example/a.zip/x.shp", True),
        ("/vsitar/{/vsis3/bucket/a.tar}/inner.tif", True),
        ("/vsicurl?max_retry=3&url=https://evil.example/dem.tif", True),
        ("WMS:https://maps.example.com/wms?SERVICE=WMS", True),
        ("wfs:https://maps.example.com/wfs", True),
        ("HTTP:https://evil.example/dem.tif", True),
        ("MVT:https://tiles.example.com/{z}/{x}/{y}.pbf", True),
        ("PG:host=db.example.com dbname=gis", True),
        ("PG:dbname=gis", True),
        (
            '<GDAL_WMS><Service name="TMS"><ServerUrl>https://t.example/${z}</ServerUrl></Service></GDAL_WMS>',
            True,
        ),
        ("C:\\data\\dem.tif", False),
        ("/vsizip//data/archive.zip/x.shp", False),
        ("/data/WMS:not-a-prefix.tif", False),
    ],
)
def test_remote_path_detection(path, remote):
    assert np.is_remote_path(path) is remote


def test_check_local_path_refuses_remote_paths_in_strict_mode(monkeypatch):
    monkeypatch.setenv(np.REMOTE_DATASET_HOSTS_ENV, "*")
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)
    np.check_local_path("/vsicurl/https://example.com/dem.tif")
    monkeypatch.setenv(np.NETWORK_MODE_ENV, "strict-offline")
    np.check_local_path("/data/dem.tif")
    np.check_local_path("/vsizip//data/archive.zip/x.shp")
    for path in (
        "/vsicurl/https://example.com/dem.tif",
        "/vsizip//vsicurl/https://example.com/a.zip/x.shp",
        "/vsicurl?url=https://example.com/dem.tif",
        "WMS:https://example.com/wms",
        "HTTP:https://example.com/dem.tif",
        "PG:host=db.example.com dbname=gis",
        '<GDAL_WMS><Service name="TMS"><ServerUrl>https://example.com/${z}</ServerUrl></Service></GDAL_WMS>',
    ):
        with pytest.raises(np.EgressBlockedError, match="strict offline"):
            np.check_local_path(path)


def test_driver_prefixed_paths_follow_the_allowlist(monkeypatch):
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)
    monkeypatch.setenv(np.REMOTE_DATASET_HOSTS_ENV, "maps.example.com, db.example.com:5433")
    np.check_local_path("WMS:https://maps.example.com/wms")
    np.check_local_path("PG:host=db.example.com port=5433 dbname=gis")
    with pytest.raises(np.EgressBlockedError, match="not listed"):
        np.check_local_path("WMS:https://other.example.com/wms")
    with pytest.raises(np.EgressBlockedError, match="cannot tell which host"):
        np.check_local_path("PG:dbname=gis")


def test_gdal_environment_is_only_applied_in_strict_mode(monkeypatch):
    for key in (
        "CPL_VSIL_CURL_ALLOWED_EXTENSIONS",
        "PROJ_NETWORK",
        "GDAL_HTTP_TIMEOUT",
        "GDAL_SKIP",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)
    np.apply_gdal_environment()
    assert "PROJ_NETWORK" not in os.environ
    assert "GDAL_SKIP" not in os.environ

    monkeypatch.setenv(np.NETWORK_MODE_ENV, "strict-offline")
    monkeypatch.setenv("GDAL_HTTP_TIMEOUT", "30")  # operator's own value wins
    np.apply_gdal_environment()
    assert os.environ["CPL_VSIL_CURL_ALLOWED_EXTENSIONS"] == "none"
    assert os.environ["PROJ_NETWORK"] == "OFF"
    assert os.environ["GDAL_HTTP_TIMEOUT"] == "30"
    for driver in ("WMS", "WFS", "HTTP", "MVT", "PostgreSQL", "MSSQLSpatial"):
        assert driver in os.environ["GDAL_SKIP"].split()


# --------------------------------------------------------------------------------------
# SSRF policy: institutional mode and the remote dataset allowlist


@pytest.fixture
def institutional(monkeypatch):
    monkeypatch.setenv(np.NETWORK_MODE_ENV, "institutional")
    monkeypatch.delenv(np.REMOTE_DATASET_HOSTS_ENV, raising=False)


@pytest.fixture
def fake_dns():
    """A resolver over a fixed table; unknown names raise like getaddrinfo does."""
    table = {
        "tiles.example.com": ["93.184.216.34"],
        "dual.example.com": ["93.184.216.34", "2606:2800:220:1::10"],
        "intranet.example.com": ["10.20.30.40"],
        "mixed.example.com": ["93.184.216.34", "192.168.1.5"],
        "mapped.example.com": ["::ffff:172.16.0.9"],
        "nat64.example.com": ["64:ff9b::a9fe:a9fe"],
        "sixtofour.example.com": ["2002:c0a8:0101::1"],
        "metadata.example.com": ["169.254.169.254"],
        "cgnat.example.com": ["100.64.0.1"],
        "empty.example.com": [],
    }

    def resolve(host: str) -> list[str]:
        if host not in table:
            raise OSError(f"Name or service not known: {host}")
        return table[host]

    np.set_resolver_for_tests(resolve)
    try:
        yield table
    finally:
        np.set_resolver_for_tests(None)


def test_institutional_mode_is_parsed(monkeypatch):
    monkeypatch.setenv(np.NETWORK_MODE_ENV, " Institutional ")
    assert np.network_mode() == np.MODE_INSTITUTIONAL
    assert np.is_institutional() and not np.is_strict_offline()
    assert set(np.NETWORK_MODES) == {"online", "strict-offline", "institutional"}


@pytest.mark.parametrize(
    "address, public",
    [
        ("93.184.216.34", True),
        ("8.8.8.8", True),
        ("2001:4860:4860::8888", True),
        ("10.0.0.1", False),
        ("172.31.255.254", False),
        ("192.168.0.1", False),
        ("169.254.169.254", False),
        ("100.64.0.1", False),
        ("127.0.0.1", False),
        ("0.0.0.0", False),
        ("224.0.0.1", False),
        ("::1", False),
        ("fe80::1", False),
        ("fd12::1", False),
        ("::ffff:10.0.0.1", False),
        ("::ffff:93.184.216.34", True),
        ("2002:0a00:0001::1", False),
        ("64:ff9b::a9fe:a9fe", False),
        ("not-an-ip", False),
    ],
)
def test_public_address_classification(address, public):
    assert np.is_public_address(address) is public


@pytest.mark.parametrize(
    "url",
    [
        "https://tiles.example.com/1/2/3.png",
        "https://dual.example.com/x",
        "http://93.184.216.34:8080/x",
        "http://[2606:2800:220:1::10]/x",
        "http://127.0.0.1:8001/health",
        "http://samgeo.localhost/health",
    ],
)
def test_institutional_mode_allows_public_and_loopback(institutional, fake_dns, url):
    np.check_egress(url)


@pytest.mark.parametrize(
    "url, needle",
    [
        ("https://intranet.example.com/x", "10.20.30.40"),
        ("https://mixed.example.com/x", "192.168.1.5"),
        ("https://mapped.example.com/x", "172.16.0.9"),
        ("https://nat64.example.com/x", "64:ff9b"),
        ("https://sixtofour.example.com/x", "2002:"),
        ("http://metadata.example.com/latest/meta-data/", "169.254.169.254"),
        ("https://cgnat.example.com/x", "100.64.0.1"),
        ("http://10.0.0.5:8001/health", "10.0.0.5"),
        ("http://[fe80::1]/x", "fe80::1"),
        ("http://169.254.169.254/latest/meta-data/", "169.254.169.254"),
        ("https://unknown.example.com/x", "could not resolve"),
        ("https://empty.example.com/x", "no address"),
        ("https:///x", "no host"),
    ],
)
def test_institutional_mode_refuses_private_and_unverifiable_hosts(
    institutional, fake_dns, url, needle
):
    with pytest.raises(np.EgressBlockedError) as raised:
        np.check_egress(url)
    message = str(raised.value)
    assert "institutional" in message and needle in message


def test_institutional_mode_trusts_listed_dataset_hosts(institutional, fake_dns, monkeypatch):
    monkeypatch.setenv(np.REMOTE_DATASET_HOSTS_ENV, "intranet.example.com, *.lan.example.org")
    np.check_egress("https://intranet.example.com/wfs")  # LAN host, but listed by the operator
    with pytest.raises(np.EgressBlockedError):
        np.check_egress("https://mixed.example.com/x")  # not listed: still must be public
    assert np.host_explicitly_allowed("gis.lan.example.org")
    assert not np.host_explicitly_allowed("lan.example.org")
    assert not np.host_explicitly_allowed("evil-intranet.example.com")


def test_online_mode_does_not_resolve_anything(monkeypatch):
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)

    def explode(host: str) -> list[str]:
        raise AssertionError(f"resolved {host}")

    np.set_resolver_for_tests(explode)
    try:
        np.check_egress("https://intranet.example.com/x")
        np.check_egress("http://10.0.0.5/x")
    finally:
        np.set_resolver_for_tests(None)


def test_remote_dataset_hosts_parse_and_ignore_junk(monkeypatch):
    monkeypatch.setenv(
        np.REMOTE_DATASET_HOSTS_ENV,
        " Data.Example.com:8443 ,*.s3.amazonaws.com, bad host, http://x, *, data.example.com:8443",
    )
    assert np.remote_dataset_hosts() == ("data.example.com:8443", "*.s3.amazonaws.com", "*")
    assert np.host_explicitly_allowed("data.example.com", 8443)
    assert not np.host_explicitly_allowed("data.example.com", 443)
    assert not np.host_explicitly_allowed("data.example.com")
    assert np.host_explicitly_allowed("bucket.s3.amazonaws.com")
    monkeypatch.delenv(np.REMOTE_DATASET_HOSTS_ENV)
    assert np.remote_dataset_hosts() == ()


@pytest.mark.parametrize(
    "path, expected",
    [
        ("/vsicurl/https://data.example.com:8443/dem.tif", ("url", "data.example.com", 8443)),
        ("/vsicurl_streaming/http://10.0.0.5/dem.tif", ("url", "10.0.0.5", None)),
        ("https://Data.Example.com./dem.tif?x=1", ("url", "data.example.com", None)),
        ("/vsis3/my-bucket/path/dem.tif", ("bucket", "my-bucket", None)),
        ("s3://My-Bucket/dem.tif", ("bucket", "my-bucket", None)),
        ("/vsigs/gcs-bucket/dem.tif", ("bucket", "gcs-bucket", None)),
        ("/vsicurl/", ("url", None, None)),
        ("/vsis3/", ("bucket", None, None)),
        ("/vsizip//vsicurl/https://evil.example/a.zip/x.shp", ("url", "evil.example", None)),
        ("/vsitar/{/vsis3/my-bucket/a.tar}/inner.tif", ("bucket", "my-bucket", None)),
        (
            "/vsicurl?max_retry=3&url=https://evil.example:8443/dem.tif",
            ("url", "evil.example", 8443),
        ),
        ("WMS:https://maps.example.com/wms?SERVICE=WMS", ("url", "maps.example.com", None)),
        ("HTTP:https://evil.example/dem.tif", ("url", "evil.example", None)),
        ("PG:host=DB.example.com port=5433 dbname=gis", ("url", "db.example.com", 5433)),
        ("PG:dbname=gis", ("url", None, None)),
        (
            '<GDAL_WMS><Service name="TMS"><ServerUrl>https://t.example/${z}</ServerUrl></Service></GDAL_WMS>',
            ("url", "t.example", None),
        ),
    ],
)
def test_remote_path_target(path, expected):
    assert np.remote_path_target(path) == expected


def test_remote_dataset_paths_need_an_allowlist_in_every_mode(monkeypatch):
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)
    monkeypatch.delenv(np.REMOTE_DATASET_HOSTS_ENV, raising=False)
    np.check_local_path("/data/dem.tif")
    for path in (
        "/vsicurl/https://example.com/dem.tif",
        "/vsicurl/http://169.254.169.254/latest/meta-data/",
        "/vsis3/bucket/dem.tif",
        "s3://bucket/dem.tif",
        "https://example.com/dem.tif?token=secret",
    ):
        with pytest.raises(np.EgressBlockedError) as raised:
            np.check_local_path(path)
        message = str(raised.value)
        assert np.REMOTE_DATASET_HOSTS_ENV in message and "secret" not in message
    assert np.remote_dataset_policy() == "none"


def test_remote_dataset_allowlist_matches_hosts_and_buckets(monkeypatch):
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)
    monkeypatch.setenv(np.REMOTE_DATASET_HOSTS_ENV, "data.example.com,*.s3.amazonaws.com,my-bucket")
    assert np.remote_dataset_policy() == "allowlist"
    np.check_local_path("/vsicurl/https://data.example.com/dem.tif")
    np.check_local_path("https://data.example.com/dem.tif")
    np.check_local_path("/vsicurl/https://tiles.s3.amazonaws.com/dem.tif")
    np.check_local_path("/vsis3/my-bucket/dem.tif")
    np.check_local_path("s3://my-bucket/dem.tif")
    for path in (
        "/vsicurl/https://other.example.com/dem.tif",
        "/vsicurl/https://data.example.com.evil.net/dem.tif",
        "/vsis3/other-bucket/dem.tif",
        "/vsicurl/http://10.0.0.5/dem.tif",
    ):
        with pytest.raises(np.EgressBlockedError, match="not listed"):
            np.check_local_path(path)
    with pytest.raises(np.EgressBlockedError, match="cannot tell"):
        np.check_local_path("/vsicurl/")


def test_wildcard_allowlist_still_requires_public_hosts_in_institutional_mode(
    institutional, fake_dns, monkeypatch
):
    monkeypatch.setenv(np.REMOTE_DATASET_HOSTS_ENV, "*")
    assert np.remote_dataset_policy() == "any"
    np.check_local_path("/vsicurl/https://tiles.example.com/dem.tif")
    np.check_local_path("/vsis3/any-bucket/dem.tif")  # cloud endpoint, not a user-chosen host
    with pytest.raises(np.EgressBlockedError, match="institutional"):
        np.check_local_path("/vsicurl/https://intranet.example.com/dem.tif")
    with pytest.raises(np.EgressBlockedError, match="169.254.169.254"):
        np.check_local_path("/vsicurl/http://169.254.169.254/latest/meta-data/")
    # Online mode with the wildcard behaves as upstream: no address check.
    monkeypatch.setenv(np.NETWORK_MODE_ENV, "online")
    np.check_local_path("/vsicurl/https://intranet.example.com/dem.tif")


def test_strict_offline_wins_over_the_allowlist(strict, monkeypatch):
    monkeypatch.setenv(np.REMOTE_DATASET_HOSTS_ENV, "*")
    assert np.remote_dataset_policy() == "none"
    with pytest.raises(np.EgressBlockedError, match="strict offline"):
        np.check_local_path("/vsicurl/https://tiles.example.com/dem.tif")


def test_gdal_http_driver_is_off_until_a_dataset_host_is_trusted(monkeypatch):
    for key in ("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", "GDAL_DISABLE_READDIR_ON_OPEN", "PROJ_NETWORK"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.delenv(np.NETWORK_MODE_ENV, raising=False)
    monkeypatch.delenv(np.REMOTE_DATASET_HOSTS_ENV, raising=False)
    np.apply_gdal_environment()
    assert os.environ["CPL_VSIL_CURL_ALLOWED_EXTENSIONS"] == "none"
    assert os.environ["GDAL_DISABLE_READDIR_ON_OPEN"] == "EMPTY_DIR"
    assert "PROJ_NETWORK" not in os.environ

    monkeypatch.delenv("CPL_VSIL_CURL_ALLOWED_EXTENSIONS")
    monkeypatch.delenv("GDAL_DISABLE_READDIR_ON_OPEN")
    monkeypatch.setenv(np.REMOTE_DATASET_HOSTS_ENV, "data.example.com")
    np.apply_gdal_environment()
    assert "CPL_VSIL_CURL_ALLOWED_EXTENSIONS" not in os.environ

    monkeypatch.setenv("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", "tif")  # operator's own value wins
    monkeypatch.delenv(np.REMOTE_DATASET_HOSTS_ENV)
    np.apply_gdal_environment()
    assert os.environ["CPL_VSIL_CURL_ALLOWED_EXTENSIONS"] == "tif"


def test_dataset_host_entries_need_a_real_port(monkeypatch):
    monkeypatch.setenv(
        np.REMOTE_DATASET_HOSTS_ENV, "a.example.com:0, b.example.com:99999, c.example.com:65535"
    )
    assert np.remote_dataset_hosts() == ("c.example.com:65535",)
