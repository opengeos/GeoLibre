"""Regression tests for PNG validation in visual diff."""

import struct
import zlib

import pytest

from geolibre.cli.diff import decode_png, encode_png


def _chunk(kind: bytes, payload: bytes, *, crc: int | None = None) -> bytes:
    """Build one PNG chunk.

    Args:
        kind: The four-byte chunk type.
        payload: The chunk data.
        crc: The CRC to store, or ``None`` to store the correct one.

    Returns:
        The serialized chunk: length, type, payload and CRC.
    """
    checksum = zlib.crc32(kind + payload) & 0xFFFFFFFF if crc is None else crc
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", checksum)


def _png_with_idat(idat: bytes, *extra_chunks: bytes, idat_crc: int | None = None) -> bytes:
    """Build a 1x1 RGBA PNG around a given IDAT payload.

    Args:
        idat: The raw IDAT payload (normally zlib-compressed scanlines).
        *extra_chunks: Serialized chunks to insert between IHDR and IDAT.
        idat_crc: The CRC to store for IDAT, or ``None`` for the correct one.

    Returns:
        The PNG file bytes.
    """
    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", ihdr)
        + b"".join(extra_chunks)
        + _chunk(b"IDAT", idat, crc=idat_crc)
        + _chunk(b"IEND", b"")
    )


def test_decode_png_rejects_missing_iend_chunk() -> None:
    png = encode_png(1, 1, b"\x00\x00\x00\xff")
    assert decode_png(png) == (1, 1, b"\x00\x00\x00\xff")

    # IEND is 12 bytes here: 4-byte length, 4-byte type, 4-byte CRC, empty payload.
    png_without_iend = png[:-12]

    with pytest.raises(ValueError, match="missing the IEND chunk"):
        decode_png(png_without_iend)


def test_decode_png_accepts_valid_png() -> None:
    rgba = b"\x12\x34\x56\x78"

    assert decode_png(encode_png(1, 1, rgba)) == (1, 1, rgba)


def test_decode_png_rejects_bad_idat_crc() -> None:
    stored_pixels = b"\x00\x00\x00\xff"
    different_pixels = b"\xff\x00\x00\xff"
    stored_idat = zlib.compress(b"\x00" + stored_pixels)
    corrupted_idat = zlib.compress(b"\x00" + different_pixels)
    bad_crc = zlib.crc32(b"IDAT" + stored_idat) & 0xFFFFFFFF
    png = _png_with_idat(corrupted_idat, idat_crc=bad_crc)

    with pytest.raises(ValueError, match=r"^Invalid PNG chunk CRC for IDAT\.$"):
        decode_png(png)


def test_decode_png_rejects_bad_ihdr_crc() -> None:
    raw = zlib.compress(b"\x00\x00\x00\x00\xff")
    png = bytearray(_png_with_idat(raw))
    chunk_offset = 8
    payload_length = struct.unpack(">I", png[chunk_offset : chunk_offset + 4])[0]
    crc_offset = chunk_offset + 8 + payload_length
    png[crc_offset : crc_offset + 4] = b"\x00\x00\x00\x00"

    with pytest.raises(ValueError, match=r"^Invalid PNG chunk CRC for IHDR\.$"):
        decode_png(bytes(png))


def test_decode_png_rejects_bad_iend_crc() -> None:
    png = bytearray(_png_with_idat(zlib.compress(b"\x00\x00\x00\x00\xff")))
    png[-4:] = b"\x00\x00\x00\x00"

    with pytest.raises(ValueError, match=r"^Invalid PNG chunk CRC for IEND\.$"):
        decode_png(bytes(png))


def test_decode_png_accepts_bad_ancillary_crc() -> None:
    pixels = b"\x12\x34\x56\x78"
    ancillary = _chunk(b"tEXt", b"note", crc=0)

    assert decode_png(_png_with_idat(zlib.compress(b"\x00" + pixels), ancillary)) == (
        1,
        1,
        pixels,
    )


def test_decode_png_maps_zlib_error_to_value_error() -> None:
    with pytest.raises(ValueError, match=r"^Invalid PNG compressed data:"):
        decode_png(_png_with_idat(b"not a zlib stream"))
