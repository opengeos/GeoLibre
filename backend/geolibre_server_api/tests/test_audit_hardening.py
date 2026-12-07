"""Regression tests for broker origin handling, root_path rate limits, and storage sizing."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock

import pytest
from geolibre_server_api.broker import extract_caller_origin
from geolibre_server_api.limits import FixedWindowLimiter, Rate, RateLimitMiddleware
from geolibre_server_api.storage import FileStorage, S3Storage
from starlette.requests import Request


def _make_request(headers: list[tuple[bytes, bytes]]) -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/broker/proxy/cred-1",
        "headers": headers,
        "query_string": b"",
    }
    return Request(scope)


def test_extract_caller_origin_does_not_fall_back_on_null_origin() -> None:
    req = _make_request(
        [
            (b"origin", b"null"),
            (b"referer", b"https://allowed.example/map"),
        ]
    )
    assert extract_caller_origin(req) is None


@pytest.mark.anyio
async def test_rate_limit_middleware_strips_root_path() -> None:
    async def _ok_app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    limiter = FixedWindowLimiter()
    mw = RateLimitMiddleware(
        _ok_app,
        auth_rate=Rate(limit=1, window=60),
        api_rate=Rate(limit=100, window=60),
        limiter=limiter,
    )

    fake_proxy = type("Proxy", (), {"networks": ()})()
    fake_app = type("FakeApp", (), {"state": type("State", (), {"trusted_proxy": fake_proxy})()})()
    statuses: list[int] = []
    for _ in range(2):
        scope = {
            "type": "http",
            "method": "POST",
            "root_path": "/geolibre",
            "path": "/geolibre/api/auth/token",
            "headers": [],
            "client": ("203.0.113.10", 12345),
            "app": fake_app,
        }

        async def _receive():
            return {"type": "http.request", "body": b""}

        async def _send(message):
            if message["type"] == "http.response.start":
                statuses.append(message["status"])

        await mw(scope, _receive, _send)

    assert statuses == [200, 429]


def test_file_storage_size_reports_bytes_without_reading(tmp_path: Path) -> None:
    store = FileStorage(str(tmp_path))
    store.put("projects/p1/v1.json", b"1234567890", "application/json")
    assert store.size("projects/p1/v1.json") == 10
    with pytest.raises(KeyError):
        store.size("projects/p1/missing.json")


def test_s3_storage_size_uses_head_object() -> None:
    store = S3Storage.__new__(S3Storage)
    store.bucket = "test-bucket"
    store.client = MagicMock()
    store.client.head_object.return_value = {"ContentLength": 4242}
    assert store.size("projects/p1/v1.json") == 4242
    store.client.head_object.assert_called_once_with(
        Bucket="test-bucket", Key="projects/p1/v1.json"
    )
