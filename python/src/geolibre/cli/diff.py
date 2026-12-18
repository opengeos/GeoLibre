"""Structural project diff and pixel-level visual PNG regression diff for CI."""

from __future__ import annotations

import json
import math
import operator
import os
import struct
import zlib
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .render import encode_png

MAX_PNG_BYTES = 64 * 1024 * 1024


def _read_png_bytes(path: Path, *, max_bytes: int | None = None) -> bytes:
    """Validate a ``.png`` image path and read its bytes up to ``max_bytes``."""
    limit = MAX_PNG_BYTES if max_bytes is None else max_bytes
    if path.suffix.lower() != ".png":
        raise ValueError(f"Expected a .png image path, got: {path.name}")
    size = path.stat().st_size
    if size > limit:
        raise ValueError(
            f"PNG image exceeds the {limit // (1024 * 1024)} MiB size limit: {path.name}"
        )
    with path.open("rb") as fh:
        data = fh.read(limit + 1)
    if len(data) > limit:
        raise ValueError(
            f"PNG image exceeds the {limit // (1024 * 1024)} MiB size limit: {path.name}"
        )
    return data


DEFAULT_CHANNEL_THRESHOLD = 2
"""Per-channel difference above which a pixel counts as changed by default."""


@dataclass
class LayerDiffEntry:
    """Summary of changes for a single layer between two project snapshots."""

    layer_id: str
    status: str
    feature_delta: int = 0
    changed_fields: list[str] = field(default_factory=list)


@dataclass
class VisualDiffResult:
    """Pixel-level visual regression comparison between two PNG images."""

    width: int
    height: int
    total_pixels: int
    changed_pixels: int
    diff_ratio: float
    max_channel_delta: int
    tolerance: float
    passed: bool
    diff_image_path: str | None = None
    channel_threshold: int = DEFAULT_CHANNEL_THRESHOLD


@dataclass
class DiffReport:
    """Combined structural and optional visual diff report."""

    before_path: str
    after_path: str
    has_structural_changes: bool
    added_layers: list[str] = field(default_factory=list)
    removed_layers: list[str] = field(default_factory=list)
    modified_layers: list[LayerDiffEntry] = field(default_factory=list)
    project_field_changes: list[str] = field(default_factory=list)
    visual: VisualDiffResult | None = None
    passed: bool = True

    def to_dict(self) -> dict[str, Any]:
        """Serialize the report to a JSON-compatible dictionary."""
        return asdict(self)


def validate_tolerance(tolerance: object) -> float:
    """Return a visual-diff tolerance after validating its type and range."""
    if (
        isinstance(tolerance, bool)
        or not isinstance(tolerance, (int, float))
        or not 0.0 <= tolerance <= 1.0
        or not math.isfinite(tolerance)
    ):
        raise ValueError("tolerance must be a finite number between 0 and 1.")
    return float(tolerance)


def validate_channel_threshold(value: object) -> int:
    """Return a visual-diff channel threshold after validating type and range."""
    value_type = type(value)
    if isinstance(value, bool) or (
        value_type.__module__ == "numpy" and value_type.__name__ in {"bool", "bool_"}
    ):
        raise ValueError("channel_threshold must be an integer between 0 and 255.")
    try:
        threshold = operator.index(value)
    except TypeError as exc:
        raise ValueError("channel_threshold must be an integer between 0 and 255.") from exc
    if not 0 <= threshold <= 255:
        raise ValueError("channel_threshold must be an integer between 0 and 255.")
    return int(threshold)


def _reject_diff_image_input_collision(diff_image: Path | None, *inputs: Path) -> None:
    """Reject a diff output path that refers to any input file."""
    if diff_image is None:
        return
    resolved_output = diff_image.resolve()
    for input_path in inputs:
        if resolved_output == input_path.resolve() or (
            diff_image.exists() and input_path.exists() and os.path.samefile(diff_image, input_path)
        ):
            raise ValueError("--diff-image must not refer to an input file.")


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def decode_png(data: bytes) -> tuple[int, int, bytes]:
    """Decode an 8-bit RGB or RGBA PNG into ``(width, height, rgba_bytes)``.

    Critical-chunk CRCs are validated; ancillary-chunk CRCs are ignored.
    """
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Invalid PNG signature.")
    pos = 8
    width = height = bit_depth = color_type = interlace = 0
    idat_chunks: list[bytes] = []
    has_iend = False
    while pos + 8 <= len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        if pos + 12 + length > len(data):
            raise ValueError("Truncated PNG chunk.")
        ctype = data[pos + 4 : pos + 8]
        payload = data[pos + 8 : pos + 8 + length]
        # Bit 5 of the first type byte is the ancillary flag; clear means critical.
        if (ctype[0] & 0x20) == 0:
            expected_crc = struct.unpack(">I", data[pos + 8 + length : pos + 12 + length])[0]
            actual_crc = zlib.crc32(payload, zlib.crc32(ctype))
            if actual_crc != expected_crc:
                chunk_name = ctype.decode("ascii", errors="replace")
                raise ValueError(f"Invalid PNG chunk CRC for {chunk_name}.")
        pos += 12 + length
        if ctype == b"IHDR":
            if len(payload) != 13:
                raise ValueError("Invalid PNG IHDR chunk length.")
            width, height, bit_depth, color_type, _, _, interlace = struct.unpack(
                ">IIBBBBB", payload
            )
        elif ctype == b"IDAT":
            idat_chunks.append(payload)
        elif ctype == b"IEND":
            has_iend = True
            break

    if not has_iend:
        raise ValueError("PNG is missing the IEND chunk.")
    if bit_depth != 8 or color_type not in (2, 6):
        raise ValueError(
            f"Unsupported PNG format (bit_depth={bit_depth}, color_type={color_type})."
        )
    if interlace != 0:
        raise ValueError(f"Interlaced PNGs (interlace={interlace}) are not supported.")
    if width <= 0 or height <= 0 or width * height > 25_000_000:
        raise ValueError(f"Invalid or oversized PNG dimensions: {width}x{height}.")

    bpp = 4 if color_type == 6 else 3
    stride = width * bpp
    expected_bytes = height * (1 + stride)
    decompressor = zlib.decompressobj()
    try:
        raw = decompressor.decompress(b"".join(idat_chunks), expected_bytes + 1)
        if len(raw) > expected_bytes or decompressor.unconsumed_tail:
            raise ValueError("Decompressed PNG data exceeds declared image dimensions.")
        raw += decompressor.flush(1)
    except zlib.error as exc:
        raise ValueError(f"Invalid PNG compressed data: {exc}") from exc
    if len(raw) > expected_bytes:
        raise ValueError("Decompressed PNG data exceeds declared image dimensions.")
    if len(raw) < expected_bytes:
        raise ValueError("Truncated PNG image data.")
    rgba = bytearray(width * height * 4)
    prev_row = bytearray(stride)
    offset = 0

    for y in range(height):
        filt = raw[offset]
        offset += 1
        row = bytearray(raw[offset : offset + stride])
        if len(row) != stride:
            raise ValueError("Truncated PNG image data.")
        offset += stride
        if filt == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif filt == 2:
            for i in range(stride):
                row[i] = (row[i] + prev_row[i]) & 0xFF
        elif filt == 3:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + prev_row[i]) >> 1)) & 0xFF
        elif filt == 4:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                up = prev_row[i]
                up_left = prev_row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + _paeth(left, up, up_left)) & 0xFF
        elif filt != 0:
            raise ValueError(f"Unsupported PNG scanline filter type: {filt}")
        prev_row = row

        out_base = y * width * 4
        if bpp == 4:
            rgba[out_base : out_base + width * 4] = row
        else:
            for x in range(width):
                si = x * 3
                di = out_base + x * 4
                rgba[di] = row[si]
                rgba[di + 1] = row[si + 1]
                rgba[di + 2] = row[si + 2]
                rgba[di + 3] = 255

    return width, height, bytes(rgba)


def compare_png_images(
    before_path: Path,
    after_path: Path,
    *,
    diff_image_path: Path | None = None,
    tolerance: float = 0.01,
    channel_threshold: int = DEFAULT_CHANNEL_THRESHOLD,
) -> VisualDiffResult:
    """Compare PNGs and optionally emit a diff; reject invalid comparison settings."""
    tolerance = validate_tolerance(tolerance)
    channel_threshold = validate_channel_threshold(channel_threshold)
    _reject_diff_image_input_collision(diff_image_path, before_path, after_path)
    w1, h1, rgba1 = decode_png(_read_png_bytes(before_path))
    w2, h2, rgba2 = decode_png(_read_png_bytes(after_path))
    if (w1, h1) != (w2, h2):
        raise ValueError(f"Image dimensions differ: {w1}x{h1} vs {w2}x{h2}.")

    total = w1 * h1
    changed = 0
    max_delta = 0
    diff_buf = bytearray(total * 4) if diff_image_path is not None else None

    for px in range(total):
        i = px * 4
        alpha1 = rgba1[i + 3]
        alpha2 = rgba2[i + 3]
        if alpha1 == 0 and alpha2 == 0:
            delta = 0
        else:
            dr = abs(rgba1[i] - rgba2[i])
            dg = abs(rgba1[i + 1] - rgba2[i + 1])
            db = abs(rgba1[i + 2] - rgba2[i + 2])
            da = abs(alpha1 - alpha2)
            delta = max(dr, dg, db, da)
        if delta > max_delta:
            max_delta = delta
        if delta > channel_threshold:
            changed += 1
            if diff_buf is not None:
                diff_buf[i : i + 4] = b"\xef\x44\x44\xff"  # Highlight changed pixels in red
        elif diff_buf is not None:
            # Composite over white, then dim unchanged pixels for visual context
            white = 255 * (255 - alpha2) + 127
            diff_buf[i] = ((rgba2[i] * alpha2 + white) // 255) // 2 + 128
            diff_buf[i + 1] = ((rgba2[i + 1] * alpha2 + white) // 255) // 2 + 128
            diff_buf[i + 2] = ((rgba2[i + 2] * alpha2 + white) // 255) // 2 + 128
            diff_buf[i + 3] = 255

    ratio = changed / total if total > 0 else 0.0
    if diff_image_path is not None and diff_buf is not None:
        diff_image_path.parent.mkdir(parents=True, exist_ok=True)
        diff_image_path.write_bytes(encode_png(w1, h1, bytes(diff_buf)))

    return VisualDiffResult(
        width=w1,
        height=h1,
        total_pixels=total,
        changed_pixels=changed,
        diff_ratio=ratio,
        max_channel_delta=max_delta,
        tolerance=tolerance,
        channel_threshold=channel_threshold,
        passed=ratio <= tolerance,
        diff_image_path=str(diff_image_path) if diff_image_path is not None else None,
    )


def _feature_count(layer: dict[str, Any]) -> int:
    fc = layer.get("geojson")
    if isinstance(fc, dict) and isinstance(fc.get("features"), list):
        return len(fc["features"])
    return 0


def _index_layers(project: object, path: Path) -> dict[str, dict[str, Any]]:
    """Validate a project structure and index its layers by ID."""
    if not isinstance(project, dict):
        raise ValueError(f"{path}: Project root must be a JSON object.")
    layers = project.get("layers")
    if not isinstance(layers, list):
        raise ValueError(f"{path}: Project must contain a layers array.")

    indexed: dict[str, dict[str, Any]] = {}
    for index, layer in enumerate(layers):
        if not isinstance(layer, dict):
            raise ValueError(f"{path}: Layer at index {index} is not an object.")
        layer_id = layer.get("id")
        if not isinstance(layer_id, str) or not layer_id.strip():
            raise ValueError(f"{path}: Layer at index {index} lacks a valid id.")
        if layer_id in indexed:
            raise ValueError(f"{path}: Duplicate layer id: {layer_id}")
        indexed[layer_id] = layer
    return indexed


def diff_projects(
    before_path: Path,
    after_path: Path,
    *,
    image_before: Path | None = None,
    image_after: Path | None = None,
    diff_image: Path | None = None,
    tolerance: float = 0.01,
    channel_threshold: int = DEFAULT_CHANNEL_THRESHOLD,
) -> DiffReport:
    """Compare two GeoLibre projects structurally and optionally compare rendered PNGs.

    When both ``image_before`` and ``image_after`` are provided, ``passed`` gates on
    whether the visual pixel-change ratio stays within ``tolerance`` while structural
    changes are still reported in the returned :class:`DiffReport`. A pixel is changed
    when any channel delta exceeds ``channel_threshold``. Pixels that are fully
    transparent in both images count as unchanged, whatever RGB they store.
    ``diff_image`` requires both input images. When no images are supplied, ``passed``
    requires zero structural changes.
    """
    tolerance = validate_tolerance(tolerance)
    channel_threshold = validate_channel_threshold(channel_threshold)
    before = json.loads(before_path.read_text(encoding="utf-8-sig"))
    after = json.loads(after_path.read_text(encoding="utf-8-sig"))

    before_layers = _index_layers(before, before_path)
    after_layers = _index_layers(after, after_path)

    added = sorted(set(after_layers) - set(before_layers))
    removed = sorted(set(before_layers) - set(after_layers))
    modified: list[LayerDiffEntry] = []

    for lid in sorted(set(before_layers) & set(after_layers)):
        b_layer = before_layers[lid]
        a_layer = after_layers[lid]
        changed_fields: list[str] = []
        for field_name in sorted(set(b_layer) | set(a_layer)):
            if b_layer.get(field_name) != a_layer.get(field_name):
                changed_fields.append(field_name)
        if changed_fields:
            modified.append(
                LayerDiffEntry(
                    layer_id=lid,
                    status="modified",
                    feature_delta=_feature_count(a_layer) - _feature_count(b_layer),
                    changed_fields=changed_fields,
                )
            )

    project_changes = [
        k for k in sorted((set(before) | set(after)) - {"layers"}) if before.get(k) != after.get(k)
    ]

    if (image_before is None) != (image_after is None):
        raise ValueError(
            "Both --image-before and --image-after must be supplied together for visual diff."
        )
    if diff_image is not None and image_before is None:
        raise ValueError(
            "Both --image-before and --image-after must be supplied when --diff-image is used."
        )
    _reject_diff_image_input_collision(diff_image, before_path, after_path)
    visual: VisualDiffResult | None = None
    if image_before is not None and image_after is not None:
        visual = compare_png_images(
            image_before,
            image_after,
            diff_image_path=diff_image,
            tolerance=tolerance,
            channel_threshold=channel_threshold,
        )

    has_structural = bool(added or removed or modified or project_changes)
    passed = visual.passed if visual is not None else not has_structural

    return DiffReport(
        before_path=str(before_path),
        after_path=str(after_path),
        has_structural_changes=has_structural,
        added_layers=added,
        removed_layers=removed,
        modified_layers=modified,
        project_field_changes=project_changes,
        visual=visual,
        passed=passed,
    )
