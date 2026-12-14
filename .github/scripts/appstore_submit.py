#!/usr/bin/env python3
"""Attaches an uploaded App Store build to a version and submits it for review.

Used by `.github/workflows/ios.yml` and `.github/workflows/mas-store.yml` right after
`xcrun altool --upload-app` finishes uploading the `.ipa` or `.pkg`. It talks to the
App Store Connect REST API v1 directly using only the Python standard library and the
`openssl` binary (for ES256 JWT signing), so no third-party code handles the API key:

1. polls App Store Connect until the uploaded build's `processingState` is `VALID`;
2. finds an editable App Store version for the platform (`IOS` or `MAC_OS`), or creates one
   with `releaseType` set to `AFTER_APPROVAL` (automatic release once App Review passes);
3. attaches the processed build to that version;
4. updates "What's New" text on the version's localization(s);
5. when `--submit` is passed, creates (or reuses) a `reviewSubmissions` record, adds the
   version as a `reviewSubmissionItems` entry, and marks it `submitted: true`.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Callable

API = "https://api.appstoreconnect.apple.com/v1"
WHATS_NEW_LIMIT = 4000
# App Store Connect allows JWT lifetimes up to 20 minutes; mint 15-minute tokens and refresh early.
TOKEN_TTL_SECONDS = 900
TOKEN_REFRESH_SECONDS = 600

EDITABLE_VERSION_STATES = frozenset(
    {
        "PREPARE_FOR_SUBMISSION",
        "DEVELOPER_REJECTED",
        "REJECTED",
        "METADATA_REJECTED",
        "INVALID_BINARY",
    }
)
ALREADY_SUBMITTED_STATES = frozenset(
    {
        "WAITING_FOR_REVIEW",
        "IN_REVIEW",
        "PENDING_DEVELOPER_RELEASE",
        "PENDING_APPLE_RELEASE",
        "PROCESSING_FOR_APP_STORE",
        "PROCESSING_FOR_DISTRIBUTION",
        "READY_FOR_SALE",
        "READY_FOR_DISTRIBUTION",
    }
)
STAGED_SUBMISSION_STATE = "READY_FOR_REVIEW"
FAILED_BUILD_STATES = frozenset({"FAILED", "INVALID"})
RETRYABLE_HTTP_CODES = frozenset({429, 500, 502, 503, 504})
IDEMPOTENT_METHODS = frozenset({"GET", "PATCH", "PUT", "DELETE"})
MAX_HTTP_ATTEMPTS = 4

# (method, url, headers, body) -> parsed JSON response.
# Headers may be a dict or a callable returning one, so a retry can carry a refreshed token.
Request = Callable[[str, str, "dict | Callable[[], dict]", bytes | None], dict]


def b64url(data: bytes) -> str:
    """Returns `data` in unpadded base64url, as a JWT requires."""
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _read_der_length(buf: bytes, offset: int) -> tuple[int, int]:
    """Reads an ASN.1 DER length field starting at `offset`."""
    if offset >= len(buf):
        raise RuntimeError("truncated DER length")
    first = buf[offset]
    offset += 1
    if first < 0x80:
        return first, offset
    count = first & 0x7F
    if count == 0 or offset + count > len(buf):
        raise RuntimeError("invalid DER length encoding")
    length = int.from_bytes(buf[offset : offset + count], "big")
    return length, offset + count


def der_to_p1363_es256(der: bytes) -> bytes:
    """Converts an OpenSSL ASN.1 DER ECDSA signature into raw 64-byte IEEE P1363 (R || S)."""
    if not der or der[0] != 0x30:
        raise RuntimeError("ECDSA signature is not an ASN.1 SEQUENCE")
    seq_len, pos = _read_der_length(der, 1)
    end = pos + seq_len
    if end != len(der):
        raise RuntimeError("ECDSA signature SEQUENCE length does not match payload")

    coords: list[bytes] = []
    for _ in range(2):
        if pos >= end or der[pos] != 0x02:
            raise RuntimeError("expected ASN.1 INTEGER in ECDSA signature")
        int_len, pos = _read_der_length(der, pos + 1)
        if int_len == 0 or pos + int_len > end:
            raise RuntimeError("invalid INTEGER length in ECDSA signature")
        raw = der[pos : pos + int_len]
        pos += int_len
        if raw[0] & 0x80:
            raise RuntimeError("negative INTEGER in ECDSA signature")
        raw = raw.lstrip(b"\x00")
        if len(raw) > 32:
            raise RuntimeError(f"ECDSA coordinate exceeds 32 bytes ({len(raw)})")
        coords.append(raw.rjust(32, b"\x00"))

    if pos != end:
        raise RuntimeError("trailing bytes in ECDSA signature SEQUENCE")
    return coords[0] + coords[1]


def openssl_sign_es256(data: bytes, private_key_pem: str) -> bytes:
    """Signs `data` with ES256 (SHA-256 + P-256 ECDSA) via `openssl`, returning raw R || S."""
    with tempfile.TemporaryDirectory() as directory:
        key = Path(directory) / "AuthKey.p8"
        key.touch(mode=0o600)
        key.write_text(private_key_pem, encoding="utf-8")
        signed = subprocess.run(
            ["openssl", "dgst", "-sha256", "-sign", str(key)],
            input=data,
            capture_output=True,
        )
    if signed.returncode != 0:
        detail = signed.stderr.decode(errors="replace").strip()
        raise RuntimeError(
            f"openssl couldn't sign the App Store Connect token with the API key: {detail}"
        )
    return der_to_p1363_es256(signed.stdout)


def jwt_token(
    key_id: str,
    issuer_id: str,
    private_key_pem: str,
    now: int,
    sign: Callable[[bytes, str], bytes] = openssl_sign_es256,
) -> str:
    """Builds a signed ES256 JWT for the App Store Connect API."""
    header = b64url(
        json.dumps({"alg": "ES256", "kid": key_id, "typ": "JWT"}, separators=(",", ":")).encode()
    )
    claims = {
        "iss": issuer_id,
        "iat": now,
        "exp": now + TOKEN_TTL_SECONDS,
        "aud": "appstoreconnect-v1",
    }
    body = b64url(json.dumps(claims, separators=(",", ":")).encode())
    signing_input = f"{header}.{body}".encode()
    signature = b64url(sign(signing_input, private_key_pem))
    return f"{header}.{body}.{signature}"


class TokenProvider:
    """Caches an App Store Connect JWT and refreshes it before expiry during long polls."""

    def __init__(
        self,
        key_id: str,
        issuer_id: str,
        private_key_pem: str,
        clock: Callable[[], float] = time.time,
        sign: Callable[[bytes, str], bytes] = openssl_sign_es256,
    ) -> None:
        self._key_id = key_id
        self._issuer_id = issuer_id
        self._private_key_pem = private_key_pem
        self._clock = clock
        self._sign = sign
        self._minted_at: float | None = None
        self._token: str = ""

    def __call__(self) -> str:
        now = self._clock()
        if self._minted_at is None or (now - self._minted_at) >= TOKEN_REFRESH_SECONDS:
            self._token = jwt_token(
                self._key_id,
                self._issuer_id,
                self._private_key_pem,
                int(now),
                sign=self._sign,
            )
            self._minted_at = now
        return self._token


def _parse_retry_after(header_value: str | None) -> float | None:
    if not header_value:
        return None
    try:
        seconds = float(header_value.strip())
    except ValueError:
        return None
    return max(0.0, min(seconds, 120.0))


def http_request(
    method: str,
    url: str,
    headers: dict | Callable[[], dict],
    body: bytes | None,
    sleep: Callable[[float], None] = time.sleep,
) -> dict:
    """Sends one HTTPS request and returns its JSON response (empty dict on 204).

    Retries transient HTTP 429/5xx and network errors with backoff for idempotent
    methods so a temporary outage during long build polling does not abort submission.
    `headers` may be a callable, read again on every attempt so a retry after a long
    backoff gets a fresh token rather than one past its expiry.
    """
    attempts = MAX_HTTP_ATTEMPTS if method in IDEMPOTENT_METHODS else 1
    clean_url = url.split("?")[0]
    for attempt in range(1, attempts + 1):
        current = headers() if callable(headers) else headers
        request = urllib.request.Request(url, data=body, headers=current, method=method)
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                text = response.read().decode()
        except urllib.error.HTTPError as error:
            detail = error.read().decode(errors="replace")
            if error.code in RETRYABLE_HTTP_CODES and attempt < attempts:
                retry_after = _parse_retry_after(
                    error.headers.get("Retry-After") if error.headers else None
                )
                delay = retry_after if retry_after is not None else float(2**attempt)
                print(
                    f"appstore_submit: {method} {clean_url} returned HTTP {error.code}; "
                    f"retrying in {delay:.0f}s ({attempt}/{attempts})",
                    file=sys.stderr,
                )
                sleep(delay)
                continue
            raise RuntimeError(f"{method} {clean_url}: HTTP {error.code}: {detail}") from None
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            if attempt < attempts:
                delay = float(2**attempt)
                print(
                    f"appstore_submit: {method} {clean_url} failed ({error}); "
                    f"retrying in {delay:.0f}s ({attempt}/{attempts})",
                    file=sys.stderr,
                )
                sleep(delay)
                continue
            raise RuntimeError(f"{method} {clean_url}: {error}") from None

        if not text.strip():
            return {}
        try:
            return json.loads(text)
        except json.JSONDecodeError as error:
            snippet = text.strip()[:200]
            raise RuntimeError(
                f"{method} {clean_url}: invalid JSON response ({error}): {snippet}"
            ) from None
    raise RuntimeError(f"{method} {clean_url}: exhausted retries")


def format_whats_new(text: str) -> str:
    """Fits App Store release notes to the 4000-character limit at a word boundary."""
    text = text.strip()
    if len(text) <= WHATS_NEW_LIMIT:
        return text
    prefix = text[: WHATS_NEW_LIMIT - 1]
    cut = prefix.rsplit(" ", 1)[0] if " " in prefix else prefix
    return cut + "…"


def resolve_notes(notes: str, notes_file: Path | None) -> str:
    """Reads release notes from `notes_file` when it exists and is non-empty, else `notes`."""
    if notes_file is not None and notes_file.is_file():
        text = notes_file.read_text(encoding="utf-8").strip()
        if text:
            return text
    return notes


def _api_call(
    method: str,
    path: str,
    token_provider: Callable[[], str],
    request: Request,
    payload: dict | None = None,
) -> dict:
    body: bytes | None = None
    if payload is not None:
        body = json.dumps(payload).encode()

    def headers() -> dict:
        # Built per attempt: the provider refreshes a token that is getting old.
        current = {"Authorization": f"Bearer {token_provider()}"}
        if body is not None:
            current["Content-Type"] = "application/json"
        return current

    return request(method, f"{API}{path}", headers, body)


def wait_for_build(
    app_id: str,
    platform: str,
    version: str,
    build_number: str,
    token_provider: Callable[[], str],
    request: Request,
    poll_interval: int = 30,
    timeout: int = 1800,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> str:
    """Polls App Store Connect until the uploaded build reaches processingState VALID."""
    query = urllib.parse.urlencode(
        {
            "filter[app]": app_id,
            "filter[preReleaseVersion.version]": version,
            "filter[preReleaseVersion.platform]": platform,
            "filter[version]": build_number,
            "limit": "10",
        }
    )
    deadline = clock() + timeout
    attempt = 0
    while True:
        attempt += 1
        data = _api_call("GET", f"/builds?{query}", token_provider, request).get("data", [])
        if data:
            valid = next(
                (b for b in data if b.get("attributes", {}).get("processingState") == "VALID"),
                None,
            )
            if valid is not None:
                return valid["id"]
            states = [b.get("attributes", {}).get("processingState", "UNKNOWN") for b in data]
            if all(state in FAILED_BUILD_STATES for state in states):
                raise RuntimeError(
                    f"App Store Connect rejected build {version} ({build_number}) "
                    f"with processingState={states[0]}"
                )
            print(
                f"appstore_submit: build {version} ({build_number}) states={states} "
                f"(check {attempt})",
                file=sys.stderr,
            )
        else:
            print(
                f"appstore_submit: waiting for build {version} ({build_number}) to appear "
                f"(check {attempt})",
                file=sys.stderr,
            )
        if clock() >= deadline:
            raise RuntimeError(
                f"Timed out after {timeout}s waiting for build {version} ({build_number}) "
                "to finish processing in App Store Connect"
            )
        sleep(poll_interval)


def _version_state(version_obj: dict) -> str:
    attrs = version_obj.get("attributes", {})
    return str(attrs.get("appVersionState") or attrs.get("appStoreState") or "")


def ensure_app_store_version(
    app_id: str,
    platform: str,
    version: str,
    release_type: str,
    token_provider: Callable[[], str],
    request: Request,
) -> tuple[str | None, str]:
    """Finds an existing App Store version (or creates one) configured with `release_type`.

    Returns `(version_id, action)` where `action` is `"created"`, `"updated"`,
    `"ready_for_review"` (already staged in a review submission; resume submission), or
    `"already_submitted"` (in which case `version_id` is None and submission is skipped).
    """
    query = urllib.parse.urlencode({"filter[platform]": platform, "limit": "50"})
    versions = _api_call(
        "GET",
        f"/apps/{urllib.parse.quote(app_id)}/appStoreVersions?{query}",
        token_provider,
        request,
    ).get("data", [])

    # Inspect an existing record for the requested marketing version first so retries
    # never try to POST a duplicate version (or overwrite an unrelated draft).
    matching = next(
        (item for item in versions if item.get("attributes", {}).get("versionString") == version),
        None,
    )
    if matching is not None:
        state = _version_state(matching)
        version_id = matching["id"]
        if state in ALREADY_SUBMITTED_STATES:
            print(
                f"appstore_submit: {platform} version {version} is already in state {state}; "
                "nothing to submit",
                file=sys.stderr,
            )
            return None, "already_submitted"
        if state == STAGED_SUBMISSION_STATE:
            staged_type = matching.get("attributes", {}).get("releaseType")
            if staged_type and staged_type != release_type:
                raise RuntimeError(
                    f"{platform} version {version} is staged for review with releaseType "
                    f"{staged_type}, not {release_type}; fix it in App Store Connect first"
                )
            print(
                f"appstore_submit: {platform} version {version} is in {state}; "
                "resuming existing review submission",
                file=sys.stderr,
            )
            return version_id, "ready_for_review"
        if state in EDITABLE_VERSION_STATES:
            _api_call(
                "PATCH",
                f"/appStoreVersions/{urllib.parse.quote(version_id)}",
                token_provider,
                request,
                payload={
                    "data": {
                        "type": "appStoreVersions",
                        "id": version_id,
                        "attributes": {
                            "versionString": version,
                            "releaseType": release_type,
                        },
                    }
                },
            )
            return version_id, "updated"
        raise RuntimeError(
            f"{platform} version {version} already exists in unexpected state {state}; "
            "resolve it in App Store Connect before retrying"
        )

    # Refuse to silently rename an unrelated editable draft for a different
    # marketing version: stop and let a maintainer resolve it in App Store Connect.
    editable = next(
        (item for item in versions if _version_state(item) in EDITABLE_VERSION_STATES), None
    )
    if editable is not None:
        other_version = editable.get("attributes", {}).get("versionString") or "unknown"
        raise RuntimeError(
            f"{platform} has an unsubmitted draft version {other_version}; "
            f"resolve it in App Store Connect before submitting {version}"
        )

    created = _api_call(
        "POST",
        "/appStoreVersions",
        token_provider,
        request,
        payload={
            "data": {
                "type": "appStoreVersions",
                "attributes": {
                    "platform": platform,
                    "versionString": version,
                    "releaseType": release_type,
                },
                "relationships": {
                    "app": {"data": {"type": "apps", "id": app_id}},
                },
            }
        },
    )
    return created["data"]["id"], "created"


def attach_build(
    version_id: str,
    build_id: str,
    token_provider: Callable[[], str],
    request: Request,
) -> None:
    """Attaches a processed build to an App Store version."""
    _api_call(
        "PATCH",
        f"/appStoreVersions/{urllib.parse.quote(version_id)}/relationships/build",
        token_provider,
        request,
        payload={"data": {"type": "builds", "id": build_id}},
    )


def update_whats_new(
    version_id: str,
    whats_new: str,
    token_provider: Callable[[], str],
    request: Request,
) -> list[str]:
    """Updates `whatsNew` on en-US (or first locale) and any localization missing it."""
    text = format_whats_new(whats_new)
    if not text:
        return []
    locs = _api_call(
        "GET",
        f"/appStoreVersions/{urllib.parse.quote(version_id)}/appStoreVersionLocalizations?limit=50",
        token_provider,
        request,
    ).get("data", [])
    if not locs:
        return []

    # App Store Connect rejects an update submission if any localization has a
    # blank whatsNew field; always update the primary locale and backfill empty
    # secondary locales while preserving any already-translated release notes.
    has_en_us = any(loc.get("attributes", {}).get("locale") == "en-US" for loc in locs)
    updated_locales: list[str] = []
    for index, loc in enumerate(locs):
        attrs = loc.get("attributes", {})
        locale = str(attrs.get("locale", ""))
        existing = (attrs.get("whatsNew") or "").strip()
        is_primary = locale == "en-US" if has_en_us else index == 0
        if not is_primary and existing:
            continue
        loc_id = loc["id"]
        _api_call(
            "PATCH",
            f"/appStoreVersionLocalizations/{urllib.parse.quote(loc_id)}",
            token_provider,
            request,
            payload={
                "data": {
                    "type": "appStoreVersionLocalizations",
                    "id": loc_id,
                    "attributes": {"whatsNew": text},
                }
            },
        )
        updated_locales.append(locale)
    return updated_locales


def submit_version_for_review(
    app_id: str,
    platform: str,
    version_id: str,
    token_provider: Callable[[], str],
    request: Request,
) -> str:
    """Creates (or reuses) a review submission, attaches `version_id`, and submits it."""
    query = urllib.parse.urlencode(
        {
            "filter[platform]": platform,
            "filter[state]": "READY_FOR_REVIEW,UNRESOLVED_ISSUES",
            "limit": "10",
        }
    )
    existing = _api_call(
        "GET",
        f"/apps/{urllib.parse.quote(app_id)}/reviewSubmissions?{query}",
        token_provider,
        request,
    ).get("data", [])

    already_linked = False
    if existing:
        # Read every open submission first: prefer the one already holding this version,
        # so a retry never adds it to a second submission.
        linked_ids: dict[str, list[str]] = {}
        for submission in existing:
            items = _api_call(
                "GET",
                f"/reviewSubmissions/{urllib.parse.quote(submission['id'])}"
                "/items?limit=50&include=appStoreVersion",
                token_provider,
                request,
            ).get("data", [])
            linked_ids[submission["id"]] = [
                linked
                for item in items
                if (
                    linked := (
                        item.get("relationships", {}).get("appStoreVersion", {}).get("data") or {}
                    ).get("id")
                )
            ]
        submission_id = next(
            (sid for sid, ids in linked_ids.items() if version_id in ids), existing[0]["id"]
        )
        already_linked = version_id in linked_ids[submission_id]
        others = [linked for linked in linked_ids[submission_id] if linked != version_id]
        if others:
            # Submitting would also send a version this run did not prepare.
            raise RuntimeError(
                f"{platform} review submission {submission_id} already holds another "
                f"App Store version ({others[0]}); resolve it in App Store Connect first"
            )
    else:
        created = _api_call(
            "POST",
            "/reviewSubmissions",
            token_provider,
            request,
            payload={
                "data": {
                    "type": "reviewSubmissions",
                    "attributes": {"platform": platform},
                    "relationships": {
                        "app": {"data": {"type": "apps", "id": app_id}},
                    },
                }
            },
        )
        submission_id = created["data"]["id"]

    if not already_linked:
        _api_call(
            "POST",
            "/reviewSubmissionItems",
            token_provider,
            request,
            payload={
                "data": {
                    "type": "reviewSubmissionItems",
                    "relationships": {
                        "reviewSubmission": {
                            "data": {"type": "reviewSubmissions", "id": submission_id}
                        },
                        "appStoreVersion": {"data": {"type": "appStoreVersions", "id": version_id}},
                    },
                }
            },
        )

    _api_call(
        "PATCH",
        f"/reviewSubmissions/{urllib.parse.quote(submission_id)}",
        token_provider,
        request,
        payload={
            "data": {
                "type": "reviewSubmissions",
                "id": submission_id,
                "attributes": {"submitted": True},
            }
        },
    )
    return submission_id


def release_to_app_store(
    app_id: str,
    platform: str,
    version: str,
    build_number: str,
    release_type: str,
    whats_new: str,
    submit: bool,
    token_provider: Callable[[], str],
    request: Request = http_request,
    poll_interval: int = 30,
    timeout: int = 1800,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> dict:
    """Runs the full post-upload flow: wait for build, configure version, attach, and submit."""
    build_id = wait_for_build(
        app_id,
        platform,
        version,
        build_number,
        token_provider,
        request,
        poll_interval=poll_interval,
        timeout=timeout,
        sleep=sleep,
        clock=clock,
    )
    version_id, action = ensure_app_store_version(
        app_id, platform, version, release_type, token_provider, request
    )
    if version_id is None:
        return {"build_id": build_id, "version_id": None, "action": action, "submission_id": None}

    locales: list[str] = []
    if action == "ready_for_review":
        staged = (
            _api_call(
                "GET",
                f"/appStoreVersions/{urllib.parse.quote(version_id)}/relationships/build",
                token_provider,
                request,
            ).get("data")
            or {}
        )
        if staged.get("id") != build_id:
            # Resuming would submit whatever build the staged version holds, not this one.
            raise RuntimeError(
                f"{platform} version {version} is staged for review with build "
                f"{staged.get('id') or 'none'}, not build {build_number} ({build_id}); "
                "remove it from the review submission in App Store Connect and retry"
            )
    else:
        attach_build(version_id, build_id, token_provider, request)
        locales = update_whats_new(version_id, whats_new, token_provider, request)

    submission_id: str | None = None
    if submit:
        submission_id = submit_version_for_review(
            app_id, platform, version_id, token_provider, request
        )
    return {
        "build_id": build_id,
        "version_id": version_id,
        "action": action,
        "locales": locales,
        "submission_id": submission_id,
    }


def main(argv: list[str]) -> int:
    """Runs the App Store Connect release submission from the command line."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--app-id", required=True, help="App Store Connect numeric Apple ID")
    parser.add_argument("--platform", required=True, choices=["IOS", "MAC_OS"])
    parser.add_argument(
        "--version", required=True, help="marketing version (CFBundleShortVersionString)"
    )
    parser.add_argument("--build-number", required=True, help="build number (CFBundleVersion)")
    parser.add_argument(
        "--release-type",
        default="AFTER_APPROVAL",
        choices=["AFTER_APPROVAL", "MANUAL"],
        help="when Apple releases the version once approved (default: AFTER_APPROVAL)",
    )
    parser.add_argument("--whats-new", default="", help="What's New text for en-US")
    parser.add_argument(
        "--notes-file",
        type=Path,
        default=None,
        help="optional file containing What's New text (falls back to --whats-new)",
    )
    parser.add_argument(
        "--submit",
        action="store_true",
        help="submit the configured App Store version for App Review",
    )
    parser.add_argument(
        "--poll-interval", type=int, default=30, help="seconds between build checks"
    )
    parser.add_argument("--timeout", type=int, default=1800, help="max seconds to wait for build")
    args = parser.parse_args(argv)

    key_id = os.environ.get("APP_STORE_CONNECT_API_KEY_ID", "").strip()
    issuer_id = os.environ.get("APP_STORE_CONNECT_API_ISSUER_ID", "").strip()
    private_key = os.environ.get("APP_STORE_CONNECT_API_KEY", "").strip()
    missing = [
        name
        for name, value in (
            ("APP_STORE_CONNECT_API_KEY_ID", key_id),
            ("APP_STORE_CONNECT_API_ISSUER_ID", issuer_id),
            ("APP_STORE_CONNECT_API_KEY", private_key),
        )
        if not value
    ]
    if missing:
        print(
            f"appstore_submit: missing environment variable(s): {', '.join(missing)}",
            file=sys.stderr,
        )
        return 1

    notes = resolve_notes(args.whats_new, args.notes_file)
    provider = TokenProvider(key_id, issuer_id, private_key)
    try:
        result = release_to_app_store(
            app_id=args.app_id,
            platform=args.platform,
            version=args.version,
            build_number=args.build_number,
            release_type=args.release_type,
            whats_new=notes,
            submit=args.submit,
            token_provider=provider,
            poll_interval=args.poll_interval,
            timeout=args.timeout,
        )
    except (RuntimeError, OSError, KeyError, TypeError, AttributeError) as error:
        # KeyError/TypeError/AttributeError: an App Store Connect answer of an unexpected shape.
        print(f"appstore_submit: {error}", file=sys.stderr)
        return 1

    if result["action"] == "already_submitted":
        # Not an error (a re-run after a successful submission lands here), but build
        # {build_number} was not attached, so say so in the job summary.
        print(
            f"::warning::{args.platform} {args.version} was already submitted or live; "
            f"build {args.build_number} was not attached or submitted. Bump the marketing "
            "version to ship a new build."
        )
    elif result["submission_id"]:
        print(
            f"appstore_submit: submitted {args.platform} {args.version} "
            f"(build {args.build_number}, releaseType={args.release_type}, "
            f"submission={result['submission_id']})"
        )
    else:
        print(
            f"appstore_submit: attached build {args.build_number} to {args.platform} "
            f"{args.version} (releaseType={args.release_type}, not submitted)"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
