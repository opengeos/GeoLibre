"""Tests for appstore_submit.py: ES256 JWT signing and App Store Connect API workflow."""

import base64
import contextlib
import email.message
import io
import json
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import appstore_submit  # noqa: E402


def unb64url(text: str) -> bytes:
    """Decodes unpadded base64url."""
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def p1363_to_der(raw: bytes) -> bytes:
    """Converts a 64-byte raw P-256 signature (R || S) back to ASN.1 DER for openssl verify."""
    assert len(raw) == 64

    def encode_int(val: bytes) -> bytes:
        stripped = val.lstrip(b"\x00") or b"\x00"
        if stripped[0] & 0x80:
            stripped = b"\x00" + stripped
        return bytes([0x02, len(stripped)]) + stripped

    body = encode_int(raw[:32]) + encode_int(raw[32:])
    return bytes([0x30, len(body)]) + body


class JwtTest(unittest.TestCase):
    def test_es256_token_is_signed_and_verifies_with_openssl(self):
        with tempfile.TemporaryDirectory() as directory:
            key = Path(directory) / "AuthKey.p8"
            public = Path(directory) / "public.pem"
            subprocess.run(
                [
                    "openssl",
                    "ecparam",
                    "-name",
                    "prime256v1",
                    "-genkey",
                    "-noout",
                    "-out",
                    str(key),
                ],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                ["openssl", "ec", "-in", str(key), "-pubout", "-out", str(public)],
                check=True,
                capture_output=True,
            )
            token = appstore_submit.jwt_token("KEY123", "ISSUER456", key.read_text(), 1_800_000_000)
            header_b64, claims_b64, sig_b64 = token.split(".")
            self.assertEqual(
                json.loads(unb64url(header_b64)),
                {"alg": "ES256", "kid": "KEY123", "typ": "JWT"},
            )
            claims = json.loads(unb64url(claims_b64))
            self.assertEqual(claims["iss"], "ISSUER456")
            self.assertEqual(claims["aud"], "appstoreconnect-v1")
            self.assertEqual(claims["exp"] - claims["iat"], appstore_submit.TOKEN_TTL_SECONDS)

            raw_sig = unb64url(sig_b64)
            self.assertEqual(len(raw_sig), 64)
            sig_file = Path(directory) / "sig.der"
            sig_file.write_bytes(p1363_to_der(raw_sig))
            verified = subprocess.run(
                [
                    "openssl",
                    "dgst",
                    "-sha256",
                    "-verify",
                    str(public),
                    "-signature",
                    str(sig_file),
                ],
                input=f"{header_b64}.{claims_b64}".encode(),
                capture_output=True,
            )
            self.assertEqual(verified.returncode, 0, verified.stdout + verified.stderr)

    def test_token_provider_refreshes_after_interval(self):
        now = [1000.0]
        calls = []

        def fake_sign(data: bytes, _pem: str) -> bytes:
            calls.append(data)
            return b"\x01" * 64

        provider = appstore_submit.TokenProvider(
            "KID", "ISS", "PEM", clock=lambda: now[0], sign=fake_sign
        )
        t1 = provider()
        now[0] += 100
        self.assertEqual(provider(), t1)
        self.assertEqual(len(calls), 1)
        now[0] += appstore_submit.TOKEN_REFRESH_SECONDS
        t2 = provider()
        self.assertNotEqual(t1, t2)
        self.assertEqual(len(calls), 2)

    def test_der_to_p1363_pads_short_coordinates_and_strips_sign_bytes(self):
        r = b"\x00" + b"\x80" + b"\x11" * 31  # 33 bytes with DER sign prefix
        s = b"\x22" * 30  # 30 bytes (needs 2 leading zero bytes)
        body = bytes([0x02, len(r)]) + r + bytes([0x02, len(s)]) + s
        der = bytes([0x30, len(body)]) + body
        raw = appstore_submit.der_to_p1363_es256(der)
        self.assertEqual(len(raw), 64)
        self.assertEqual(raw[:32], b"\x80" + b"\x11" * 31)
        self.assertEqual(raw[32:], b"\x00\x00" + b"\x22" * 30)


class SubmitFlowTest(unittest.TestCase):
    def test_full_create_attach_notes_and_submit_after_approval(self):
        calls = []
        poll_count = [0]

        def request(method, url, headers, body):
            parsed_body = json.loads(body) if body else None
            calls.append((method, url.replace(appstore_submit.API, ""), parsed_body))
            if "/builds?" in url:
                poll_count[0] += 1
                if poll_count[0] == 1:
                    return {"data": [{"id": "B1", "attributes": {"processingState": "PROCESSING"}}]}
                return {"data": [{"id": "B1", "attributes": {"processingState": "VALID"}}]}
            if "/appStoreVersions?" in url:
                return {
                    "data": [
                        {
                            "id": "V_OLD",
                            "attributes": {
                                "versionString": "3.12.0",
                                "appStoreState": "READY_FOR_SALE",
                            },
                        }
                    ]
                }
            if method == "POST" and url.endswith("/appStoreVersions"):
                return {"data": {"id": "V_NEW"}}
            if url.endswith("/appStoreVersionLocalizations?limit=50"):
                return {
                    "data": [
                        {"id": "L_EN", "attributes": {"locale": "en-US", "whatsNew": "Old notes"}},
                        {"id": "L_FR", "attributes": {"locale": "fr-FR", "whatsNew": ""}},
                        {"id": "L_DE", "attributes": {"locale": "de-DE", "whatsNew": "Schon da"}},
                    ]
                }
            if "/reviewSubmissions?" in url:
                return {"data": []}
            if method == "POST" and url.endswith("/reviewSubmissions"):
                return {"data": {"id": "SUB1"}}
            return {}

        slept = []
        clock_val = [0.0]

        def fake_sleep(secs: float) -> None:
            slept.append(secs)
            clock_val[0] += secs

        with contextlib.redirect_stderr(io.StringIO()):
            result = appstore_submit.release_to_app_store(
                app_id="6796039674",
                platform="IOS",
                version="3.13.0",
                build_number="71",
                release_type="AFTER_APPROVAL",
                whats_new="New features in 3.13.0",
                submit=True,
                token_provider=lambda: "JWT",
                request=request,
                poll_interval=15,
                timeout=300,
                sleep=fake_sleep,
                clock=lambda: clock_val[0],
            )

        self.assertEqual(slept, [15])
        self.assertEqual(result["build_id"], "B1")
        self.assertEqual(result["version_id"], "V_NEW")
        self.assertEqual(result["action"], "created")
        self.assertEqual(result["locales"], ["en-US", "fr-FR"])
        self.assertEqual(result["submission_id"], "SUB1")

        # Verify version creation requests AFTER_APPROVAL.
        create_call = next(c for c in calls if c[0] == "POST" and c[1] == "/appStoreVersions")
        self.assertEqual(create_call[2]["data"]["attributes"]["releaseType"], "AFTER_APPROVAL")
        self.assertEqual(create_call[2]["data"]["attributes"]["platform"], "IOS")

        # Verify build attachment.
        attach_call = next(
            c for c in calls if c[1] == "/appStoreVersions/V_NEW/relationships/build"
        )
        self.assertEqual(attach_call[2], {"data": {"type": "builds", "id": "B1"}})

        # Verify review submission confirmation.
        submit_call = next(
            c for c in calls if c[0] == "PATCH" and c[1] == "/reviewSubmissions/SUB1"
        )
        self.assertEqual(submit_call[2]["data"]["attributes"]["submitted"], True)

    def test_reuses_editable_version_and_existing_review_submission(self):
        calls = []

        def request(method, url, headers, body):
            parsed_body = json.loads(body) if body else None
            calls.append((method, url.replace(appstore_submit.API, ""), parsed_body))
            if "/builds?" in url:
                return {"data": [{"id": "B9", "attributes": {"processingState": "VALID"}}]}
            if "/appStoreVersions?" in url:
                return {
                    "data": [
                        {
                            "id": "V_DRAFT",
                            "attributes": {
                                "versionString": "3.13.0",
                                "appVersionState": "PREPARE_FOR_SUBMISSION",
                            },
                        }
                    ]
                }
            if "/appStoreVersionLocalizations" in url:
                return {"data": []}
            if "/reviewSubmissions?" in url:
                return {"data": [{"id": "SUB_EXISTING"}]}
            if "/reviewSubmissions/SUB_EXISTING/items" in url:
                return {
                    "data": [
                        {
                            "id": "ITEM1",
                            "relationships": {
                                "appStoreVersion": {
                                    "data": {"type": "appStoreVersions", "id": "V_DRAFT"}
                                }
                            },
                        }
                    ]
                }
            return {}

        result = appstore_submit.release_to_app_store(
            app_id="6796848769",
            platform="MAC_OS",
            version="3.13.0",
            build_number="48",
            release_type="AFTER_APPROVAL",
            whats_new="",
            submit=True,
            token_provider=lambda: "JWT",
            request=request,
        )
        self.assertEqual(result["action"], "updated")
        self.assertEqual(result["version_id"], "V_DRAFT")
        self.assertEqual(result["submission_id"], "SUB_EXISTING")
        # Must request include=appStoreVersion so relationships.appStoreVersion.data is returned.
        items_call = next(c for c in calls if "/reviewSubmissions/SUB_EXISTING/items" in c[1])
        self.assertIn("include=appStoreVersion", items_call[1])
        # Did not create a duplicate reviewSubmission or reviewSubmissionItem.
        self.assertFalse(any(c[0] == "POST" and c[1] == "/reviewSubmissions" for c in calls))
        self.assertFalse(any(c[0] == "POST" and c[1] == "/reviewSubmissionItems" for c in calls))

    def test_resumes_staged_ready_for_review_version_without_recreating(self):
        calls = []

        def request(method, url, headers, body):
            parsed_body = json.loads(body) if body else None
            calls.append((method, url.replace(appstore_submit.API, ""), parsed_body))
            if "/builds?" in url:
                return {"data": [{"id": "B5", "attributes": {"processingState": "VALID"}}]}
            if "/appStoreVersions?" in url:
                return {
                    "data": [
                        {
                            "id": "V_STAGED",
                            "attributes": {
                                "versionString": "3.13.0",
                                "appVersionState": "READY_FOR_REVIEW",
                            },
                        }
                    ]
                }
            if "/appStoreVersions/V_STAGED/relationships/build" in url:
                return {"data": {"type": "builds", "id": "B5"}}
            if "/reviewSubmissions?" in url:
                return {"data": [{"id": "SUB_STAGED"}]}
            if "/reviewSubmissions/SUB_STAGED/items" in url:
                return {
                    "data": [
                        {
                            "id": "ITEM1",
                            "relationships": {
                                "appStoreVersion": {
                                    "data": {"type": "appStoreVersions", "id": "V_STAGED"}
                                }
                            },
                        }
                    ]
                }
            return {}

        with contextlib.redirect_stderr(io.StringIO()):
            result = appstore_submit.release_to_app_store(
                app_id="6796039674",
                platform="IOS",
                version="3.13.0",
                build_number="71",
                release_type="AFTER_APPROVAL",
                whats_new="Notes",
                submit=True,
                token_provider=lambda: "JWT",
                request=request,
            )

        self.assertEqual(result["action"], "ready_for_review")
        self.assertEqual(result["version_id"], "V_STAGED")
        self.assertEqual(result["submission_id"], "SUB_STAGED")
        self.assertFalse(any(c[0] == "POST" and c[1] == "/appStoreVersions" for c in calls))
        # Checked the staged build, but never re-attached one.
        self.assertFalse(any(c[0] == "PATCH" and "/relationships/build" in c[1] for c in calls))
        submit_call = next(
            c for c in calls if c[0] == "PATCH" and c[1] == "/reviewSubmissions/SUB_STAGED"
        )
        self.assertEqual(submit_call[2]["data"]["attributes"]["submitted"], True)

    def test_processing_for_distribution_is_treated_as_already_submitted(self):
        def request(method, url, headers, body):
            if "/builds?" in url:
                return {"data": [{"id": "B1", "attributes": {"processingState": "VALID"}}]}
            if "/appStoreVersions?" in url:
                return {
                    "data": [
                        {
                            "id": "V_DIST",
                            "attributes": {
                                "versionString": "3.13.0",
                                "appVersionState": "PROCESSING_FOR_DISTRIBUTION",
                            },
                        }
                    ]
                }
            return {}

        with contextlib.redirect_stderr(io.StringIO()):
            result = appstore_submit.release_to_app_store(
                app_id="6796039674",
                platform="IOS",
                version="3.13.0",
                build_number="71",
                release_type="AFTER_APPROVAL",
                whats_new="",
                submit=True,
                token_provider=lambda: "JWT",
                request=request,
            )
        self.assertEqual(result["action"], "already_submitted")
        self.assertIsNone(result["submission_id"])

    def test_unexpected_existing_version_state_raises_instead_of_recreating(self):
        def request(method, url, headers, body):
            if "/builds?" in url:
                return {"data": [{"id": "B1", "attributes": {"processingState": "VALID"}}]}
            if "/appStoreVersions?" in url:
                return {
                    "data": [
                        {
                            "id": "V_WEIRD",
                            "attributes": {
                                "versionString": "3.13.0",
                                "appVersionState": "REMOVED_FROM_SALE",
                            },
                        }
                    ]
                }
            raise AssertionError(f"unexpected call: {method} {url}")

        with self.assertRaisesRegex(RuntimeError, "REMOVED_FROM_SALE"):
            appstore_submit.release_to_app_store(
                app_id="6796039674",
                platform="IOS",
                version="3.13.0",
                build_number="71",
                release_type="AFTER_APPROVAL",
                whats_new="",
                submit=True,
                token_provider=lambda: "JWT",
                request=request,
            )

    def test_http_request_retries_transient_429_and_wraps_non_json_200(self):
        class FakeResponse:
            def __init__(self, payload: bytes) -> None:
                self._payload = payload

            def read(self) -> bytes:
                return self._payload

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

        headers = email.message.Message()
        headers["Retry-After"] = "5"
        http_429 = urllib.error.HTTPError(
            "https://api.appstoreconnect.apple.com/v1/builds",
            429,
            "Too Many Requests",
            headers,
            io.BytesIO(b"rate limited"),
        )
        slept = []
        side_effects = [http_429, urllib.error.URLError("temporary dns"), FakeResponse(b'{"ok":1}')]
        with mock.patch("urllib.request.urlopen", side_effect=side_effects):
            with contextlib.redirect_stderr(io.StringIO()):
                res = appstore_submit.http_request(
                    "GET",
                    "https://api.appstoreconnect.apple.com/v1/builds",
                    {},
                    None,
                    sleep=slept.append,
                )
        self.assertEqual(res, {"ok": 1})
        self.assertEqual(slept, [5.0, 4.0])

        with mock.patch("urllib.request.urlopen", return_value=FakeResponse(b"<html>oops</html>")):
            with self.assertRaisesRegex(RuntimeError, "invalid JSON response"):
                appstore_submit.http_request(
                    "GET", "https://api.appstoreconnect.apple.com/v1/builds", {}, None
                )

    def test_skips_when_version_is_already_in_review(self):
        calls = []

        def request(method, url, headers, body):
            calls.append((method, url))
            if "/builds?" in url:
                return {"data": [{"id": "B1", "attributes": {"processingState": "VALID"}}]}
            if "/appStoreVersions?" in url:
                return {
                    "data": [
                        {
                            "id": "V_LIVE",
                            "attributes": {
                                "versionString": "3.13.0",
                                "appStoreState": "WAITING_FOR_REVIEW",
                            },
                        }
                    ]
                }
            return {}

        with contextlib.redirect_stderr(io.StringIO()) as err:
            result = appstore_submit.release_to_app_store(
                app_id="6796039674",
                platform="IOS",
                version="3.13.0",
                build_number="71",
                release_type="AFTER_APPROVAL",
                whats_new="Notes",
                submit=True,
                token_provider=lambda: "JWT",
                request=request,
            )
        self.assertEqual(result["action"], "already_submitted")
        self.assertIsNone(result["submission_id"])
        self.assertEqual(len(calls), 2)
        self.assertIn("WAITING_FOR_REVIEW", err.getvalue())

    def test_failed_build_aborts_immediately(self):
        def request(method, url, headers, body):
            return {"data": [{"id": "B_BAD", "attributes": {"processingState": "INVALID"}}]}

        with self.assertRaisesRegex(RuntimeError, "processingState=INVALID"):
            appstore_submit.wait_for_build(
                "6796039674",
                "IOS",
                "3.13.0",
                "71",
                lambda: "JWT",
                request,
            )

    def test_wait_for_build_prefers_valid_over_earlier_invalid_record(self):
        def request(method, url, headers, body):
            return {
                "data": [
                    {"id": "B_BAD", "attributes": {"processingState": "INVALID"}},
                    {"id": "B_OK", "attributes": {"processingState": "VALID"}},
                ]
            }

        self.assertEqual(
            appstore_submit.wait_for_build(
                "6796039674", "IOS", "3.13.0", "71", lambda: "JWT", request
            ),
            "B_OK",
        )

    def test_refuses_to_retarget_unrelated_editable_draft_version(self):
        def request(method, url, headers, body):
            if "/builds?" in url:
                return {"data": [{"id": "B1", "attributes": {"processingState": "VALID"}}]}
            if "/appStoreVersions?" in url:
                return {
                    "data": [
                        {
                            "id": "V_OTHER",
                            "attributes": {
                                "versionString": "3.14.0",
                                "appVersionState": "PREPARE_FOR_SUBMISSION",
                            },
                        }
                    ]
                }
            raise AssertionError(f"unexpected call: {method} {url}")

        with self.assertRaisesRegex(RuntimeError, "unsubmitted draft version 3.14.0"):
            appstore_submit.release_to_app_store(
                app_id="6796039674",
                platform="IOS",
                version="3.13.0",
                build_number="71",
                release_type="AFTER_APPROVAL",
                whats_new="",
                submit=True,
                token_provider=lambda: "JWT",
                request=request,
            )

    def test_refuses_existing_review_submission_holding_another_version(self):
        calls = []

        def request(method, url, headers, body):
            calls.append((method, url.replace(appstore_submit.API, "")))
            if "/reviewSubmissions?" in url:
                return {"data": [{"id": "SUB_OTHER"}]}
            if "/reviewSubmissions/SUB_OTHER/items" in url:
                return {
                    "data": [
                        {
                            "id": "ITEM1",
                            "relationships": {
                                "appStoreVersion": {
                                    "data": {"type": "appStoreVersions", "id": "V_UNRELATED"}
                                }
                            },
                        }
                    ]
                }
            raise AssertionError(f"unexpected call: {method} {url}")

        with self.assertRaisesRegex(RuntimeError, "already holds another App Store version"):
            appstore_submit.submit_version_for_review(
                "6796039674", "IOS", "V_MINE", lambda: "JWT", request
            )
        # Neither linked this version nor submitted the unrelated one.
        self.assertFalse(any(method in ("POST", "PATCH") for method, _ in calls))

    def staged_request(self, release_type: str, staged_build: str | None):
        """Fakes App Store Connect with 3.13.0 staged for review, holding `staged_build`."""
        calls = []

        def request(method, url, headers, body):
            calls.append((method, url.replace(appstore_submit.API, "")))
            if "/builds?" in url:
                return {"data": [{"id": "B_NEW", "attributes": {"processingState": "VALID"}}]}
            if "/appStoreVersions?" in url:
                return {
                    "data": [
                        {
                            "id": "V_STAGED",
                            "attributes": {
                                "versionString": "3.13.0",
                                "appVersionState": "READY_FOR_REVIEW",
                                "releaseType": release_type,
                            },
                        }
                    ]
                }
            if "/appStoreVersions/V_STAGED/relationships/build" in url:
                return {"data": {"type": "builds", "id": staged_build} if staged_build else None}
            raise AssertionError(f"unexpected call: {method} {url}")

        return calls, request

    def run_staged(self, request):
        with contextlib.redirect_stderr(io.StringIO()):
            appstore_submit.release_to_app_store(
                app_id="6796039674",
                platform="IOS",
                version="3.13.0",
                build_number="72",
                release_type="AFTER_APPROVAL",
                whats_new="",
                submit=True,
                token_provider=lambda: "JWT",
                request=request,
            )

    def test_refuses_to_resume_a_staged_version_holding_an_older_build(self):
        calls, request = self.staged_request("AFTER_APPROVAL", "B_OLD")
        with self.assertRaisesRegex(RuntimeError, "staged for review with build B_OLD"):
            self.run_staged(request)
        self.assertFalse(any(method in ("POST", "PATCH") for method, _ in calls))

    def test_refuses_to_resume_a_staged_version_with_another_release_type(self):
        calls, request = self.staged_request("MANUAL", "B_NEW")
        with self.assertRaisesRegex(RuntimeError, "releaseType MANUAL, not AFTER_APPROVAL"):
            self.run_staged(request)
        self.assertFalse(any(method in ("POST", "PATCH") for method, _ in calls))

    def test_http_request_reads_callable_headers_again_on_each_retry(self):
        class FakeResponse:
            def read(self) -> bytes:
                return b'{"ok":1}'

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

        tokens = iter(["T1", "T2"])
        sent = []

        def urlopen(request, timeout):
            sent.append(request.get_header("Authorization"))
            if len(sent) == 1:
                raise urllib.error.URLError("temporary dns")
            return FakeResponse()

        with mock.patch("urllib.request.urlopen", side_effect=urlopen):
            with contextlib.redirect_stderr(io.StringIO()):
                res = appstore_submit.http_request(
                    "GET",
                    "https://api.appstoreconnect.apple.com/v1/builds",
                    lambda: {"Authorization": f"Bearer {next(tokens)}"},
                    None,
                    sleep=lambda _s: None,
                )
        self.assertEqual(res, {"ok": 1})
        self.assertEqual(sent, ["Bearer T1", "Bearer T2"])

    def test_reuses_whichever_open_submission_already_holds_this_version(self):
        calls = []

        def request(method, url, headers, body):
            calls.append((method, url.replace(appstore_submit.API, "")))
            if "/reviewSubmissions?" in url:
                return {"data": [{"id": "SUB_EMPTY"}, {"id": "SUB_MINE"}]}
            if "/reviewSubmissions/SUB_EMPTY/items" in url:
                return {"data": []}
            if "/reviewSubmissions/SUB_MINE/items" in url:
                return {
                    "data": [
                        {
                            "id": "ITEM1",
                            "relationships": {
                                "appStoreVersion": {
                                    "data": {"type": "appStoreVersions", "id": "V_MINE"}
                                }
                            },
                        }
                    ]
                }
            if method == "PATCH" and url.endswith("/reviewSubmissions/SUB_MINE"):
                return {}
            raise AssertionError(f"unexpected call: {method} {url}")

        submission = appstore_submit.submit_version_for_review(
            "6796039674", "IOS", "V_MINE", lambda: "JWT", request
        )
        self.assertEqual(submission, "SUB_MINE")
        self.assertFalse(any(method == "POST" for method, _ in calls))

    def test_format_whats_new_truncates_at_limit(self):
        text = appstore_submit.format_whats_new("feature " * 1000)
        self.assertLessEqual(len(text), appstore_submit.WHATS_NEW_LIMIT)
        self.assertTrue(text.endswith("…"))
        self.assertEqual(appstore_submit.format_whats_new(" ok "), "ok")


if __name__ == "__main__":
    unittest.main()
