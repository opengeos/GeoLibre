"""Regression tests for transparent pixels in visual PNG comparison."""

from pathlib import Path

import pytest

from geolibre.cli.diff import compare_png_images, decode_png, encode_png


def _write_pixel(path: Path, rgba: tuple[int, int, int, int]) -> None:
    path.write_bytes(encode_png(1, 1, bytes(rgba)))


def _read_pixel(path: Path) -> tuple[int, int, int, int]:
    width, height, rgba = decode_png(path.read_bytes())
    assert (width, height) == (1, 1)
    return tuple(rgba)  # type: ignore[return-value]


@pytest.mark.parametrize(
    ("before_rgba", "after_rgba", "threshold", "expected_delta", "expected_changed"),
    [
        ((255, 0, 0, 0), (0, 0, 255, 0), 0, 0, 0),
        ((255, 0, 0, 0), (0, 0, 0, 1), 0, 255, 1),
        ((0, 0, 0, 128), (4, 4, 4, 128), 2, 4, 1),
        ((255, 0, 0, 255), (0, 0, 0, 255), 0, 255, 1),
        ((0, 0, 0, 0), (0, 0, 0, 1), 0, 1, 1),
    ],
)
def test_visual_diff_ignores_only_rgb_hidden_in_two_fully_transparent_pixels(
    tmp_path: Path,
    before_rgba: tuple[int, int, int, int],
    after_rgba: tuple[int, int, int, int],
    threshold: int,
    expected_delta: int,
    expected_changed: int,
) -> None:
    before = tmp_path / "before.png"
    after = tmp_path / "after.png"
    _write_pixel(before, before_rgba)
    _write_pixel(after, after_rgba)

    result = compare_png_images(
        before,
        after,
        tolerance=0.0,
        channel_threshold=threshold,
    )

    assert result.changed_pixels == expected_changed
    assert result.max_channel_delta == expected_delta
    assert result.passed is (expected_changed == 0)


def test_diff_image_fully_transparent_unchanged_pixel_is_white(tmp_path: Path) -> None:
    before = tmp_path / "before.png"
    after = tmp_path / "after.png"
    output = tmp_path / "diff.png"
    _write_pixel(before, (255, 0, 0, 0))
    _write_pixel(after, (0, 0, 255, 0))

    compare_png_images(before, after, diff_image_path=output, channel_threshold=0)

    assert _read_pixel(output) == (255, 255, 255, 255)


def test_diff_image_opaque_unchanged_pixel_keeps_main_formula(tmp_path: Path) -> None:
    before = tmp_path / "before.png"
    after = tmp_path / "after.png"
    output = tmp_path / "diff.png"
    rgba = (10, 101, 254, 255)
    _write_pixel(before, rgba)
    _write_pixel(after, rgba)

    compare_png_images(before, after, diff_image_path=output, channel_threshold=0)

    assert _read_pixel(output) == (133, 178, 255, 255)


def test_diff_image_semitransparent_unchanged_pixel_composites_over_white(
    tmp_path: Path,
) -> None:
    before = tmp_path / "before.png"
    after = tmp_path / "after.png"
    output = tmp_path / "diff.png"
    rgba = (10, 100, 200, 128)
    _write_pixel(before, rgba)
    _write_pixel(after, rgba)

    compare_png_images(before, after, diff_image_path=output, channel_threshold=0)

    assert _read_pixel(output) == (194, 216, 241, 255)


def test_diff_image_changed_pixel_is_red(tmp_path: Path) -> None:
    before = tmp_path / "before.png"
    after = tmp_path / "after.png"
    output = tmp_path / "diff.png"
    _write_pixel(before, (255, 0, 0, 255))
    _write_pixel(after, (0, 0, 0, 255))

    compare_png_images(before, after, diff_image_path=output, channel_threshold=254)

    assert _read_pixel(output) == (239, 68, 68, 255)
