"""Regression tests for PNG validation in visual diff."""

import pytest

from geolibre.cli.diff import decode_png, encode_png


def test_decode_png_rejects_missing_iend_chunk() -> None:
    png = encode_png(1, 1, b"\x00\x00\x00\xff")
    assert decode_png(png) == (1, 1, b"\x00\x00\x00\xff")

    # IEND is 12 bytes here: 4-byte length, 4-byte type, 4-byte CRC, empty payload.
    png_without_iend = png[:-12]

    with pytest.raises(ValueError, match="missing the IEND chunk"):
        decode_png(png_without_iend)
