"""Tests for play_upload.py: the signed token and the order of the Play Developer API calls."""

import base64
import contextlib
import hashlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import play_upload  # noqa: E402


def unb64url(text: str) -> bytes:
    """Decodes unpadded base64url."""
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


class JwtTest(unittest.TestCase):
    def test_the_token_is_signed_by_the_key_and_names_the_scope(self):
        with tempfile.TemporaryDirectory() as directory:
            key = Path(directory) / "key.pem"
            subprocess.run(
                ["openssl", "genrsa", "-out", str(key), "2048"], check=True, capture_output=True
            )
            public = Path(directory) / "public.pem"
            subprocess.run(
                ["openssl", "rsa", "-in", str(key), "-pubout", "-out", str(public)],
                check=True,
                capture_output=True,
            )
            account = {
                "client_email": "upload@example.iam.gserviceaccount.com",
                "private_key": key.read_text(),
                "token_uri": "https://oauth2.googleapis.com/token",
            }
            jwt = play_upload.jwt_assertion(account, 1_800_000_000, play_upload.openssl_sign)
            header, claims, signature = jwt.split(".")
            self.assertEqual(json.loads(unb64url(header)), {"alg": "RS256", "typ": "JWT"})
            body = json.loads(unb64url(claims))
            self.assertEqual(body["iss"], account["client_email"])
            self.assertEqual(body["scope"], play_upload.SCOPE)
            self.assertEqual(body["exp"] - body["iat"], 3600)
            sig = Path(directory) / "sig"
            sig.write_bytes(unb64url(signature))
            checked = subprocess.run(
                ["openssl", "dgst", "-sha256", "-verify", str(public), "-signature", str(sig)],
                input=f"{header}.{claims}".encode(),
                capture_output=True,
            )
            self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)


def bundle_file(directory: str) -> Path:
    """Writes a stand-in App Bundle."""
    bundle = Path(directory) / "app.aab"
    bundle.write_bytes(b"bundle")
    return bundle


class UploadTest(unittest.TestCase):
    def test_an_edit_gets_the_bundle_a_draft_release_and_is_committed(self):
        calls = []

        def request(method, url, headers, body):
            calls.append((method, url.split("?")[0].rsplit("/", 3)[-3:], body))
            if url.endswith("/edits"):
                return {"id": "E1"}
            if "/bundles" in url:
                return {"versionCode": 3013000}
            return {}

        with tempfile.TemporaryDirectory() as directory:
            result = play_upload.upload(
                "org.geolibre.app",
                bundle_file(directory),
                "internal",
                "draft",
                "3.13.0",
                "Notes",
                "TOKEN",
                request=request,
            )
        self.assertEqual(result, (3013000, "draft"))
        self.assertEqual([c[0] for c in calls], ["POST", "POST", "PUT", "POST"])
        self.assertEqual(calls[1][2], b"bundle")
        track = json.loads(calls[2][2])
        self.assertEqual(track["track"], "internal")
        self.assertEqual(track["releases"][0]["versionCodes"], ["3013000"])
        self.assertEqual(track["releases"][0]["status"], "draft")
        self.assertEqual(track["releases"][0]["releaseNotes"][0]["language"], "en-US")
        self.assertTrue(calls[3][1][-1].endswith("E1:commit"))
        self.assertEqual(calls[3][2], b"")

    def check_draft_fallback(self, refuse_at: str):
        """Checks a draft-app refusal at `refuse_at` (PUT or commit) retries as a draft."""
        edits, statuses, pending, dropped = [], [], {}, []

        def request(method, url, headers, body):
            if method == "DELETE":
                dropped.append(url.rsplit("/", 1)[-1])
                return {}
            if url.endswith("/edits"):
                edits.append(f"E{len(edits) + 1}")
                return {"id": edits[-1]}
            if "/bundles" in url:
                return {"versionCode": 7}
            if method == "PUT":
                pending["status"] = json.loads(body)["releases"][0]["status"]
                statuses.append(pending["status"])
                if refuse_at == "PUT" and pending["status"] != "draft":
                    raise RuntimeError(
                        "PUT: HTTP 400: Only releases with status draft may be created "
                        "on draft app."
                    )
            if url.endswith(":commit") and refuse_at == "commit" and pending["status"] != "draft":
                raise RuntimeError(
                    "POST: HTTP 400: Only releases with status draft may be created on draft app."
                )
            return {}

        with tempfile.TemporaryDirectory() as directory:
            with contextlib.redirect_stderr(io.StringIO()) as said:
                result = play_upload.upload(
                    "org.geolibre.app",
                    bundle_file(directory),
                    "production",
                    "completed",
                    "1",
                    "",
                    "T",
                    request=request,
                )
        self.assertEqual(result, (7, "draft"))
        self.assertEqual(statuses, ["completed", "draft"])
        self.assertEqual(edits, ["E1", "E2"])
        self.assertEqual(dropped, ["E1"])
        self.assertIn("draft", said.getvalue())

    def test_an_unpublished_app_gets_a_draft_when_the_track_refuses(self):
        self.check_draft_fallback("PUT")

    def test_an_unpublished_app_gets_a_draft_when_the_commit_refuses(self):
        self.check_draft_fallback("commit")

    def test_an_edit_is_dropped_after_any_failure_and_the_first_error_stands(self):
        dropped = []

        def request(method, url, headers, body):
            if method == "DELETE":
                dropped.append(url.rsplit("/", 1)[-1])
                raise OSError("network is unreachable")
            if url.endswith("/edits"):
                return {"id": "E1"}
            if "/bundles" in url:
                raise TimeoutError("the upload timed out")
            return {}

        with tempfile.TemporaryDirectory() as directory:
            with contextlib.redirect_stderr(io.StringIO()) as said:
                with self.assertRaisesRegex(TimeoutError, "timed out"):
                    play_upload.upload(
                        "org.geolibre.app",
                        bundle_file(directory),
                        "internal",
                        "draft",
                        "1",
                        "",
                        "T",
                        request=request,
                    )
        self.assertEqual(dropped, ["E1"])
        self.assertIn("could not be dropped", said.getvalue())

    def test_other_track_errors_are_not_retried(self):
        def request(method, url, headers, body):
            if url.endswith("/edits"):
                return {"id": "E1"}
            if "/bundles" in url:
                return {"versionCode": 7}
            if method == "PUT":
                raise RuntimeError("PUT: HTTP 403: The caller does not have permission")
            return {}

        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(RuntimeError):
                play_upload.upload(
                    "org.geolibre.app",
                    bundle_file(directory),
                    "production",
                    "completed",
                    "1",
                    "",
                    "T",
                    request=request,
                )

    def test_a_bundle_play_already_has_is_released_by_its_version_code(self):
        tracks = []
        held = {"sha256": hashlib.sha256(b"bundle").hexdigest()}

        def request(method, url, headers, body):
            if url.endswith("/edits"):
                return {"id": "E1"}
            if method == "GET" and url.endswith("/bundles"):
                return {
                    "bundles": [
                        {"versionCode": 3012000, "sha256": "0"},
                        {"versionCode": 3013000, **held},
                    ]
                }
            if "/bundles" in url:
                raise RuntimeError(
                    "POST: HTTP 403: APK specified version code 3013000 has already been used."
                )
            if method == "PUT":
                tracks.append(json.loads(body))
            return {}

        with tempfile.TemporaryDirectory() as directory:
            with contextlib.redirect_stderr(io.StringIO()) as said:
                result = play_upload.upload(
                    "org.geolibre.app",
                    bundle_file(directory),
                    "production",
                    "completed",
                    "3.13.0",
                    "",
                    "T",
                    3013000,
                    request=request,
                )
            self.assertEqual(result, (3013000, "completed"))
            self.assertEqual(tracks[0]["releases"][0]["versionCodes"], ["3013000"])
            self.assertIn("3013000", said.getvalue())
            # Without the version code, the refusal stands.
            with self.assertRaises(RuntimeError):
                play_upload.upload(
                    "org.geolibre.app",
                    bundle_file(directory),
                    "production",
                    "completed",
                    "3.13.0",
                    "",
                    "T",
                    request=request,
                )
            # Play's bundle with that code is another build.
            held["sha256"] = hashlib.sha256(b"another build").hexdigest()
            with self.assertRaisesRegex(RuntimeError, "another build"):
                play_upload.upload(
                    "org.geolibre.app",
                    bundle_file(directory),
                    "production",
                    "completed",
                    "3.13.0",
                    "",
                    "T",
                    3013000,
                    request=request,
                )
            self.assertEqual(len(tracks), 1)

    def test_a_key_openssl_cannot_read_is_named(self):
        with self.assertRaisesRegex(RuntimeError, "openssl couldn't sign"):
            play_upload.openssl_sign(b"data", "not a key")

    def test_long_notes_are_cut_at_a_word_within_the_limit(self):
        notes = play_upload.release_notes("word " * 200)
        self.assertLessEqual(len(notes), play_upload.NOTES_LIMIT)
        self.assertTrue(notes.endswith("…"))
        self.assertEqual(play_upload.release_notes(" short "), "short")
        # Single long token without spaces still truncates cleanly.
        self.assertEqual(len(play_upload.release_notes("x" * 600)), play_upload.NOTES_LIMIT)

    def test_resolve_notes_prefers_non_empty_file_and_falls_back(self):
        with tempfile.TemporaryDirectory() as directory:
            notes_path = Path(directory) / "3013000.txt"
            self.assertEqual(play_upload.resolve_notes("fallback", notes_path), "fallback")
            notes_path.write_text("   \n", encoding="utf-8")
            self.assertEqual(play_upload.resolve_notes("fallback", notes_path), "fallback")
            notes_path.write_text("Curated changelog\n", encoding="utf-8")
            self.assertEqual(play_upload.resolve_notes("fallback", notes_path), "Curated changelog")

    def test_main_rejects_malformed_service_account_json_cleanly(self):
        import os
        from unittest import mock

        with tempfile.TemporaryDirectory() as directory:
            bundle = bundle_file(directory)
            for payload in ("[]", '{"client_email": "only@example.com"}'):
                with mock.patch.dict(os.environ, {"PLAY_SERVICE_ACCOUNT_JSON": payload}):
                    with contextlib.redirect_stderr(io.StringIO()) as err:
                        code = play_upload.main(
                            [str(bundle), "--package", "org.geolibre.app", "--name", "3.13.0"]
                        )
                self.assertEqual(code, 1)
                self.assertIn("client_email and private_key", err.getvalue())

    def test_main_warns_when_play_falls_back_to_a_draft(self):
        import os
        from unittest import mock

        with tempfile.TemporaryDirectory() as directory:
            bundle = bundle_file(directory)
            account = json.dumps({"client_email": "ci@example.com", "private_key": "KEY"})
            with (
                mock.patch.dict(os.environ, {"PLAY_SERVICE_ACCOUNT_JSON": account}),
                mock.patch.object(play_upload, "access_token", return_value="TOKEN"),
                mock.patch.object(play_upload, "upload", return_value=(42, "draft")),
                contextlib.redirect_stdout(io.StringIO()) as out,
            ):
                code = play_upload.main(
                    [
                        str(bundle),
                        "--package",
                        "org.geolibre.app",
                        "--name",
                        "3.13.0",
                        "--track",
                        "production",
                        "--status",
                        "completed",
                    ]
                )
        self.assertEqual(code, 0)
        self.assertIn("::warning::", out.getvalue())
        self.assertIn("draft", out.getvalue())


    def test_http_request_retries_idempotent_calls_but_not_post(self):
        import email.message
        import urllib.error
        from unittest import mock

        class FakeResponse:
            def read(self) -> bytes:
                return b'{"ok":1}'

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

        def unavailable():
            return urllib.error.HTTPError(
                "https://example.com", 503, "Unavailable", email.message.Message(), io.BytesIO(b"")
            )

        slept = []
        with (
            mock.patch("urllib.request.urlopen", side_effect=[unavailable(), FakeResponse()]),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            result = play_upload.http_request(
                "PUT", "https://example.com/track", {}, b"{}", sleep=slept.append
            )
        self.assertEqual(result, {"ok": 1})
        self.assertEqual(slept, [2.0])

        with mock.patch("urllib.request.urlopen", side_effect=[unavailable(), FakeResponse()]):
            with self.assertRaisesRegex(RuntimeError, "HTTP 503"):
                play_upload.http_request(
                    "POST", "https://example.com/edits", {}, b"{}", sleep=slept.append
                )
        self.assertEqual(slept, [2.0])

if __name__ == "__main__":
    unittest.main()
