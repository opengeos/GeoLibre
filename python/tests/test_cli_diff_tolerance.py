"""Regression tests for visual-diff tolerance validation."""

import math
from pathlib import Path

import pytest

from geolibre.cli import main
from geolibre.cli.diff import compare_png_images, diff_projects, encode_png


@pytest.mark.parametrize(
    "tolerance",
    [
        True,
        "0.5",
        None,
        math.nextafter(0.0, -math.inf),
        math.nextafter(1.0, math.inf),
        -0.01,
        1.01,
        10**400,
        float("nan"),
        float("inf"),
        float("-inf"),
    ],
)
def test_visual_diff_rejects_tolerance_outside_finite_unit_interval(
    tmp_path: Path, tolerance: object
) -> None:
    image = tmp_path / "pixel.png"
    image.write_bytes(encode_png(1, 1, b"\x00\x00\x00\xff"))

    with pytest.raises(ValueError, match="finite number between 0 and 1"):
        compare_png_images(image, image, tolerance=tolerance)


@pytest.mark.parametrize(("tolerance", "expected"), [(0.0, False), (1.0, True)])
def test_visual_diff_accepts_tolerance_boundaries(
    tmp_path: Path, tolerance: float, expected: bool
) -> None:
    before = tmp_path / "before.png"
    after = tmp_path / "after.png"
    before.write_bytes(encode_png(1, 1, b"\x00\x00\x00\xff"))
    after.write_bytes(encode_png(1, 1, b"\xff\xff\xff\xff"))

    assert compare_png_images(before, after, tolerance=tolerance).passed is expected


@pytest.mark.parametrize("tolerance", ["1.5", "nan"])
def test_cli_diff_rejects_invalid_tolerance(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], tolerance: str
) -> None:
    before = tmp_path / "before.geolibre.json"
    after = tmp_path / "after.geolibre.json"
    project = (
        '{"version": 1, "name": "CLI diff tolerance", '
        '"mapView": {"center": [0, 0], "zoom": 2}, "layers": []}'
    )
    before.write_text(project, encoding="utf-8")
    after.write_text(project, encoding="utf-8")

    image = tmp_path / "a.png"
    image.write_bytes(encode_png(1, 1, b"\x00\x00\x00\xff"))

    code = main(
        [
            "diff",
            str(before),
            str(after),
            "--image-before",
            str(image),
            "--image-after",
            str(image),
            "--tolerance",
            tolerance,
        ]
    )

    assert code != 0
    assert "tolerance" in capsys.readouterr().err.lower()


@pytest.mark.parametrize("tolerance", ["1.5", "nan"])
def test_cli_diff_rejects_invalid_tolerance_without_images(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], tolerance: str
) -> None:
    before = tmp_path / "before.geolibre.json"
    after = tmp_path / "after.geolibre.json"
    project = (
        '{"version": 1, "name": "CLI diff tolerance", '
        '"mapView": {"center": [0, 0], "zoom": 2}, "layers": []}'
    )
    before.write_text(project, encoding="utf-8")
    after.write_text(project, encoding="utf-8")

    with pytest.raises(ValueError, match="finite number between 0 and 1"):
        diff_projects(before, after, tolerance=float(tolerance))

    code = main(["diff", str(before), str(after), "--tolerance", tolerance])

    assert code != 0
    assert "tolerance" in capsys.readouterr().err.lower()
