#!/usr/bin/env python3
"""Uploads an Android App Bundle to a Google Play track and releases it.

Used by `.github/workflows/android.yml`. It talks to the Google Play Developer API directly, with
the standard library and the `openssl` program (which signs the service account's token), so no
third-party code handles the service account's key:

1. a token for the service account in `PLAY_SERVICE_ACCOUNT_JSON` (its JSON key);
2. an edit of the app; the bundle uploaded to it;
3. the track given a release of that version code, as a draft (or the status asked for);
4. the edit committed.

A draft release appears in Play Console for someone to review and roll out. `--status completed`
rolls the release out to everyone on the track (after Google's review, on production); an app
never published yet takes only drafts, so there the release is made a draft and that is said.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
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

SCOPE = "https://www.googleapis.com/auth/androidpublisher"
API = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications"
UPLOAD_API = "https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications"
# Release notes Play takes, per language.
NOTES_LIMIT = 500
# Retries for the calls that are safe to repeat.
MAX_HTTP_ATTEMPTS = 4
IDEMPOTENT_METHODS = frozenset({"GET", "PUT", "DELETE"})
RETRYABLE_HTTP_CODES = frozenset({429, 500, 502, 503, 504})

# (method, url, headers, body) -> parsed JSON response.
Request = Callable[[str, str, dict, bytes | None], dict]


def b64url(data: bytes) -> str:
    """Returns `data` in unpadded base64url, as a JWT wants it."""
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def jwt_assertion(account: dict, now: int, sign: Callable[[bytes, str], bytes]) -> str:
    """Builds the signed JWT a service account exchanges for an access token."""
    header = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
    claims = {
        "iss": account["client_email"],
        "scope": SCOPE,
        "aud": account.get("token_uri", "https://oauth2.googleapis.com/token"),
        "iat": now,
        "exp": now + 3600,
    }
    body = b64url(json.dumps(claims, separators=(",", ":")).encode())
    signing_input = f"{header}.{body}".encode()
    return f"{header}.{body}.{b64url(sign(signing_input, account['private_key']))}"


def openssl_sign(data: bytes, private_key_pem: str) -> bytes:
    """Signs `data` with SHA-256 and RSA by the `openssl` program.

    The key is written to a file only this user can read, in a directory removed afterwards.
    """
    with tempfile.TemporaryDirectory() as directory:
        key = Path(directory) / "key.pem"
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
            f"openssl couldn't sign the token with the service account's key: {detail}"
        )
    return signed.stdout


def http_request(
    method: str,
    url: str,
    headers: dict,
    body: bytes | None,
    sleep: Callable[[float], None] = time.sleep,
) -> dict:
    """Sends one HTTPS request and returns its JSON response.

    GET, PUT and DELETE are retried with backoff on HTTP 429/5xx and network errors; a POST
    (a new edit, the bundle upload, the commit) is sent once, since repeating it isn't safe.
    """
    clean_url = url.split("?")[0]
    attempts = MAX_HTTP_ATTEMPTS if method in IDEMPOTENT_METHODS else 1
    for attempt in range(1, attempts + 1):
        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=600) as response:
                text = response.read().decode()
        except urllib.error.HTTPError as error:
            detail = error.read().decode(errors="replace")
            if error.code in RETRYABLE_HTTP_CODES and attempt < attempts:
                print(
                    f"play_upload: {method} {clean_url} returned HTTP {error.code}; retrying",
                    file=sys.stderr,
                )
                sleep(float(2**attempt))
                continue
            raise RuntimeError(f"{method} {clean_url}: HTTP {error.code}: {detail}") from None
        except (urllib.error.URLError, TimeoutError) as error:
            if attempt < attempts:
                print(
                    f"play_upload: {method} {clean_url} failed ({error}); retrying", file=sys.stderr
                )
                sleep(float(2**attempt))
                continue
            raise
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


def release_notes(text: str) -> str:
    """Fits release notes to Play's limit, cutting at a word and marking the cut."""
    text = text.strip()
    if len(text) <= NOTES_LIMIT:
        return text
    prefix = text[: NOTES_LIMIT - 1]
    cut = prefix.rsplit(" ", 1)[0] if " " in prefix else prefix
    return cut + "…"


def is_draft_app_refusal(error: Exception) -> bool:
    """Says whether Play refused a release because the app was never published."""
    return "draft app" in str(error).lower()


def is_used_version_code(error: Exception) -> bool:
    """Says whether Play refused a bundle because it already has its version code."""
    text = str(error).lower()
    return "version code" in text and "already" in text


def upload_once(
    package: str,
    bundle: Path,
    track: str,
    status: str,
    name: str,
    notes: str,
    token: str,
    version_code: int | None,
    request: Request,
) -> int:
    """Uploads `bundle` and gives `track` a release of it with `status`, in one committed edit."""
    auth = {"Authorization": f"Bearer {token}"}
    base = f"{API}/{urllib.parse.quote(package)}/edits"
    edit = request("POST", base, {**auth, "Content-Type": "application/json"}, b"{}")["id"]
    try:
        bundle_bytes = bundle.read_bytes()
        try:
            uploaded = request(
                "POST",
                f"{UPLOAD_API}/{urllib.parse.quote(package)}/edits/{edit}/bundles?uploadType=media",
                {**auth, "Content-Type": "application/octet-stream"},
                bundle_bytes,
            )
            code = int(uploaded["versionCode"])
        except RuntimeError as error:
            # A manual run may have uploaded this very bundle already: release that one, once
            # Play's copy is shown to be the same bytes.
            if version_code is None or not is_used_version_code(error):
                raise
            held = request("GET", f"{base}/{edit}/bundles", auth, None).get("bundles", [])
            sha256 = next(
                (b.get("sha256") for b in held if int(b.get("versionCode", -1)) == version_code),
                None,
            )
            if sha256 != hashlib.sha256(bundle_bytes).hexdigest():
                raise RuntimeError(
                    f"Play already has version code {version_code}, from another build than this "
                    "bundle: release that build in Play Console, or bump versionCode"
                ) from None
            print(
                f"play_upload: Play already has this bundle (version code {version_code}), "
                "so that upload is released",
                file=sys.stderr,
            )
            code = version_code
        release: dict = {"name": name, "versionCodes": [str(code)], "status": status}
        if notes.strip():
            release["releaseNotes"] = [{"language": "en-US", "text": release_notes(notes)}]
        request(
            "PUT",
            f"{base}/{edit}/tracks/{urllib.parse.quote(track)}",
            {**auth, "Content-Type": "application/json"},
            json.dumps({"track": track, "releases": [release]}).encode(),
        )
        request("POST", f"{base}/{edit}:commit", auth, b"")
        return code
    except Exception:
        # An edit left open keeps what was uploaded to it until Play expires it: drop it now, so a
        # retry starts clean. Any failure counts, and a failed drop is said without hiding the
        # error that came first.
        try:
            request("DELETE", f"{base}/{edit}", auth, None)
        except (RuntimeError, OSError) as dropped:
            print(
                f"play_upload: the refused edit {edit} could not be dropped: {dropped}",
                file=sys.stderr,
            )
        raise


def upload(
    package: str,
    bundle: Path,
    track: str,
    status: str,
    name: str,
    notes: str,
    token: str,
    version_code: int | None = None,
    request: Request = http_request,
) -> tuple[int, str]:
    """Releases `bundle` on `track` with `status`, as a draft if the app was never published."""
    try:
        code = upload_once(
            package, bundle, track, status, name, notes, token, version_code, request
        )
        return code, status
    except RuntimeError as error:
        if status == "draft" or not is_draft_app_refusal(error):
            raise
    print(
        f"play_upload: the app isn't published yet, so Play takes only drafts: the {track} release "
        "is a draft, to roll out in Play Console",
        file=sys.stderr,
    )
    code = upload_once(package, bundle, track, "draft", name, notes, token, version_code, request)
    return code, "draft"


def access_token(account: dict, request: Request = http_request) -> str:
    """Exchanges the service account's signed JWT for an access token."""
    assertion = jwt_assertion(account, int(time.time()), openssl_sign)
    form = urllib.parse.urlencode(
        {"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer", "assertion": assertion}
    ).encode()
    url = account.get("token_uri", "https://oauth2.googleapis.com/token")
    headers = {"Content-Type": "application/x-www-form-urlencoded"}
    return request("POST", url, headers, form)["access_token"]


def resolve_notes(notes: str, notes_file: Path | None) -> str:
    """Reads release notes from `notes_file` when it exists and is non-empty, else `notes`."""
    if notes_file is not None and notes_file.is_file():
        text = notes_file.read_text(encoding="utf-8").strip()
        if text:
            return text
    return notes


def main(argv: list[str]) -> int:
    """Runs the upload from the command line."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("bundle", type=Path, help="the signed .aab")
    parser.add_argument("--package", required=True)
    parser.add_argument("--track", default="internal")
    parser.add_argument("--status", default="draft", choices=["draft", "completed"])
    parser.add_argument("--name", required=True, help="the release's name in Play Console")
    parser.add_argument("--notes", default="", help="the release notes, in English (US)")
    parser.add_argument(
        "--notes-file",
        type=Path,
        default=None,
        help="optional file containing release notes (falls back to --notes if missing or empty)",
    )
    parser.add_argument(
        "--version-code",
        type=int,
        help="the bundle's version code, released as it is if Play already has it",
    )
    args = parser.parse_args(argv)
    raw = os.environ.get("PLAY_SERVICE_ACCOUNT_JSON", "")
    if not raw.strip():
        print("play_upload: PLAY_SERVICE_ACCOUNT_JSON isn't set", file=sys.stderr)
        return 1
    try:
        account = json.loads(raw)
    except json.JSONDecodeError as error:
        print(f"play_upload: PLAY_SERVICE_ACCOUNT_JSON isn't a JSON key: {error}", file=sys.stderr)
        return 1
    if (
        not isinstance(account, dict)
        or not account.get("client_email")
        or not account.get("private_key")
    ):
        print(
            "play_upload: PLAY_SERVICE_ACCOUNT_JSON must be a JSON object with "
            "client_email and private_key",
            file=sys.stderr,
        )
        return 1
    notes = resolve_notes(args.notes, args.notes_file)
    try:
        code, status = upload(
            args.package,
            args.bundle,
            args.track,
            args.status,
            args.name,
            notes,
            access_token(account),
            args.version_code,
        )
    except (RuntimeError, OSError, KeyError, TypeError, AttributeError) as error:
        # OSError: openssl missing, or the network failing before an HTTP answer (URLError).
        print(f"play_upload: {error}", file=sys.stderr)
        return 1
    print(f"play_upload: version code {code} is on the {args.track} track as a {status} release")
    if status != args.status:
        # Surface the fallback in the job summary: nothing reached users yet.
        print(
            f"::warning::Play took version code {code} on the {args.track} track only as a "
            "draft; roll it out by hand in Play Console"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
