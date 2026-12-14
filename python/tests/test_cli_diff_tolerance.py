"""Regression tests for visual-diff comparison-setting validation."""

import json
import math
from pathlib import Path

import pytest

from geolibre.cli import diff as cli_diff
from geolibre.cli import main
from geolibre.cli.diff import (
    VisualDiffResult,
    compare_png_images,
    diff_projects,
    encode_png,
)


def _write_project(path: Path) -> None:
    path.write_text('{"version": 1, "name": "CLI diff settings", "layers": []}', encoding="utf-8")


@pytest.mark.parametrize("value", [True, 2.5, "2", -1, 256])
def test_validate_channel_threshold_rejects_non_integer_or_out_of_range_values(
    value: object,
) -> None:
    with pytest.raises(ValueError, match="channel_threshold.*0 and 255"):
        cli_diff.validate_channel_threshold(value)


@pytest.mark.parametrize("value", [0, 255])
def test_validate_channel_threshold_accepts_boundaries(value: int) -> None:
    assert cli_diff.validate_channel_threshold(value) == value


def test_validate_channel_threshold_accepts_numpy_integer() -> None:
    numpy = pytest.importorskip("numpy")
    value = numpy.int64(2)

    result = cli_diff.validate_channel_threshold(value)

    assert result == 2
    assert type(result) is int


def test_validate_channel_threshold_rejects_numpy_boolean() -> None:
    numpy = pytest.importorskip("numpy")

    with pytest.raises(ValueError, match="channel_threshold.*0 and 255"):
        cli_diff.validate_channel_threshold(numpy.bool_(True))


def test_visual_diff_result_preserves_existing_positional_field_order() -> None:
    result = VisualDiffResult(1, 1, 1, 0, 0.0, 0, 0.01, True, "diff.png")

    assert result.diff_image_path == "diff.png"
    assert result.channel_threshold == 2


@pytest.mark.parametrize("value", [True, 2.5, "2", -1, 256])
def test_visual_diff_entry_points_validate_channel_threshold_before_file_reads(
    tmp_path: Path, value: object
) -> None:
    missing_before = tmp_path / "missing-before.png"
    missing_after = tmp_path / "missing-after.png"
    with pytest.raises(ValueError, match="channel_threshold.*0 and 255"):
        compare_png_images(
            missing_before,
            missing_after,
            channel_threshold=value,
        )

    with pytest.raises(ValueError, match="channel_threshold.*0 and 255"):
        diff_projects(
            tmp_path / "missing-before.geolibre.json",
            tmp_path / "missing-after.geolibre.json",
            channel_threshold=value,
        )


def test_cli_diff_channel_threshold_controls_exact_channel_delta_and_json(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before = tmp_path / "before.geolibre.json"
    after = tmp_path / "after.geolibre.json"
    image_before = tmp_path / "before.png"
    image_after = tmp_path / "after.png"
    _write_project(before)
    _write_project(after)
    image_before.write_bytes(encode_png(1, 1, b"\x0a\x14\x1e\xff"))
    image_after.write_bytes(encode_png(1, 1, b"\x0c\x14\x1e\xff"))
    args = [
        "diff",
        str(before),
        str(after),
        "--image-before",
        str(image_before),
        "--image-after",
        str(image_after),
        "--json",
    ]

    assert main(args) == 0
    default_report = json.loads(capsys.readouterr().out)
    assert default_report["visual"]["changed_pixels"] == 0
    assert default_report["visual"]["channel_threshold"] == 2
    assert list(default_report["visual"])[-2:] == ["diff_image_path", "channel_threshold"]

    assert main([*args, "--channel-threshold", "1"]) == 1
    strict_report = json.loads(capsys.readouterr().out)
    assert strict_report["visual"]["changed_pixels"] == 1
    assert strict_report["visual"]["channel_threshold"] == 1

    assert main([*args, "--image-after", str(image_before), "--channel-threshold", "0"]) == 0
    identical_report = json.loads(capsys.readouterr().out)
    assert identical_report["visual"]["changed_pixels"] == 0
    assert identical_report["visual"]["channel_threshold"] == 0


@pytest.mark.parametrize("value", ["true", "2.5"])
def test_cli_diff_channel_threshold_rejects_non_integer_text(value: str) -> None:
    with pytest.raises(SystemExit) as excinfo:
        main(["diff", "before.json", "after.json", "--channel-threshold", value])
    assert excinfo.value.code == 2


@pytest.mark.parametrize("value", ["-1", "256"])
def test_cli_diff_channel_threshold_rejects_out_of_range_integer(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], value: str
) -> None:
    before = tmp_path / "before.geolibre.json"
    after = tmp_path / "after.geolibre.json"
    _write_project(before)
    _write_project(after)

    assert main(["diff", str(before), str(after), "--channel-threshold", value]) == 2
    assert "channel_threshold" in capsys.readouterr().err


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
