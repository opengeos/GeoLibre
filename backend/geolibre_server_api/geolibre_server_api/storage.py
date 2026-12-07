"""Artifact storage backends and project document helpers for GeoLibre Server API."""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import tempfile
from pathlib import Path

from fastapi import HTTPException

SLUG_RE = re.compile(r"[^a-z0-9]+")


class FileStorage:
    def __init__(self, root: str):
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def put(self, key: str, data: bytes, content_type: str) -> None:
        path = self.root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="wb", dir=path.parent, prefix=f".{path.name}.", delete=False
        ) as handle:
            tmp_path = Path(handle.name)
            try:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            except BaseException:
                tmp_path.unlink(missing_ok=True)
                raise
        try:
            if path.exists():
                os.chmod(tmp_path, stat.S_IMODE(path.stat().st_mode))
            os.replace(tmp_path, path)
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise

    def get(self, key: str) -> bytes:
        try:
            return (self.root / key).read_bytes()
        except FileNotFoundError as exc:
            raise KeyError(key) from exc

    def size(self, key: str) -> int:
        try:
            return (self.root / key).stat().st_size
        except FileNotFoundError as exc:
            raise KeyError(key) from exc

    def delete(self, key: str) -> None:
        (self.root / key).unlink(missing_ok=True)

    def delete_project(self, project_id: str) -> None:
        shutil.rmtree(self.root / "projects" / project_id, ignore_errors=True)


class S3Storage:
    def __init__(self, bucket: str, endpoint: str | None, region: str | None):
        try:
            import boto3
        except ImportError as exc:
            raise RuntimeError("S3 storage requires the 's3' optional dependency") from exc
        self.bucket = bucket
        self.client = boto3.client("s3", endpoint_url=endpoint, region_name=region)

    def put(self, key: str, data: bytes, content_type: str) -> None:
        self.client.put_object(Bucket=self.bucket, Key=key, Body=data, ContentType=content_type)

    def get(self, key: str) -> bytes:
        try:
            return self.client.get_object(Bucket=self.bucket, Key=key)["Body"].read()
        except self.client.exceptions.NoSuchKey as exc:
            raise KeyError(key) from exc

    def size(self, key: str) -> int:
        try:
            return int(self.client.head_object(Bucket=self.bucket, Key=key)["ContentLength"])
        except Exception as exc:
            status = (
                (getattr(exc, "response", None) or {})
                .get("ResponseMetadata", {})
                .get("HTTPStatusCode")
            )
            if status == 404 or isinstance(exc, getattr(self.client.exceptions, "NoSuchKey", ())):
                raise KeyError(key) from exc
            raise

    def delete(self, key: str) -> None:
        self.client.delete_object(Bucket=self.bucket, Key=key)

    def delete_project(self, project_id: str) -> None:
        prefix = f"projects/{project_id}/"
        paginator = self.client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=self.bucket, Prefix=prefix):
            objects = [{"Key": item["Key"]} for item in page.get("Contents", [])]
            if objects:
                self.client.delete_objects(Bucket=self.bucket, Delete={"Objects": objects})


def make_storage():
    if os.getenv("GEOLIBRE_STORAGE", "filesystem").lower() == "s3":
        bucket = os.getenv("GEOLIBRE_S3_BUCKET")
        if not bucket:
            raise RuntimeError("GEOLIBRE_S3_BUCKET is required for S3 storage")
        return S3Storage(bucket, os.getenv("GEOLIBRE_S3_ENDPOINT"), os.getenv("GEOLIBRE_S3_REGION"))
    return FileStorage(os.getenv("GEOLIBRE_STORAGE_PATH", "./data"))


def parse_content(content: str, max_bytes: int) -> dict:
    if len(content.encode()) > max_bytes:
        raise HTTPException(413, f"project document exceeds the {max_bytes} byte limit")
    try:
        value = json.loads(content)
    except json.JSONDecodeError as exc:
        raise HTTPException(422, f"content must be valid JSON: {exc.msg}") from exc
    if not isinstance(value, dict):
        raise HTTPException(422, "content must contain a JSON object")
    return value


def slugify(value: str) -> str:
    slug = SLUG_RE.sub("-", value.lower()).strip("-")[:100].rstrip("-")
    return slug or "project"


def title_from(document: dict, filename: str) -> str:
    candidate = document.get("title")
    if not isinstance(candidate, str) or not candidate.strip():
        candidate = Path(filename).name.removesuffix(".geolibre.json").removesuffix(".json")
    candidate = candidate.strip()
    if len(candidate) > 100:
        raise HTTPException(422, "project title must not exceed 100 characters")
    return candidate or "Untitled"
