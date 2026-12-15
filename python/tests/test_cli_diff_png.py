"""Regression tests for PNG validation in visual diff."""

import pytest

from geolibre.cli.diff import decode_png, encode_png


def test_decode_png_rejects_missing_iend_chunk() -> None:
    png_without_iend = encode_png(1, 1, b"\x00\x00\x00\xff")[:-12]

    with pytest.raises(ValueError, match="missing the IEND chunk"):
        decode_png(png_without_iend)
