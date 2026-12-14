"""Regression tests for visual-diff output argument validation."""

import os
from pathlib import Path

import pytest

from geolibre.cli import main
from geolibre.cli.diff import compare_png_images, diff_projects, encode_png

ERROR = "Both --image-before and --image-after must be supplied when --diff-image is used."
COLLISION_ERROR = "--diff-image must not refer to an input file."


def _write_project(path: Path) -> None:
    path.write_text('{"version": 1, "name": "Diff image", "layers": []}', encoding="utf-8")


def _write_png(path: Path, color: tuple[int, int, int, int]) -> None:
    path.write_bytes(encode_png(1, 1, bytes(color)))


def test_diff_image_without_image_pair_is_rejected(tmp_path: Path) -> None:
    before = tmp_path / "before.geolibre.json"
    after = tmp_path / "after.geolibre.json"
    _write_project(before)
    _write_project(after)

    with pytest.raises(ValueError) as excinfo:
        diff_projects(
            before,
            after,
            diff_image=tmp_path / "diff.png",
        )
    assert str(excinfo.value) == ERROR


def test_cli_diff_image_without_image_pair_reports_error(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before = tmp_path / "before.geolibre.json"
    after = tmp_path / "after.geolibre.json"
    output = tmp_path / "diff.png"
    _write_project(before)
    _write_project(after)

    code = main(["diff", str(before), str(after), "--diff-image", str(output)])

    captured = capsys.readouterr()
    assert code == 2
    assert captured.out == ""
    assert captured.err == f"Error: {ERROR}\n"
    assert not output.exists()


def test_cli_half_image_pair_with_diff_image_keeps_pair_error(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before = tmp_path / "before.geolibre.json"
    after = tmp_path / "after.geolibre.json"
    output = tmp_path / "diff.png"
    _write_project(before)
    _write_project(after)

    code = main(
        [
            "diff",
            str(before),
            str(after),
            "--image-before",
            "x.png",
            "--diff-image",
            str(output),
        ]
    )

    captured = capsys.readouterr()
    pair_error = "Both --image-before and --image-after must be supplied together for visual diff."
    assert code == 2
    assert captured.out == ""
    assert captured.err == f"Error: {pair_error}\n"
    assert not output.exists()


@pytest.mark.parametrize("input_name", ["before", "after"])
def test_compare_rejects_diff_image_input_collision(tmp_path: Path, input_name: str) -> None:
    before = tmp_path / "before.png"
    after = tmp_path / "after.png"
    _write_png(before, (0, 0, 0, 255))
    _write_png(after, (255, 255, 255, 255))
    output = before if input_name == "before" else after
    original = output.read_bytes()

    with pytest.raises(ValueError, match=COLLISION_ERROR):
        compare_png_images(before, after, diff_image_path=output)

    assert output.read_bytes() == original


@pytest.mark.parametrize("alias_kind", ["symlink", "hardlink"])
def test_compare_rejects_diff_image_alias_to_input(tmp_path: Path, alias_kind: str) -> None:
    before = tmp_path / "before.png"
    after = tmp_path / "after.png"
    alias = tmp_path / "alias.png"
    _write_png(before, (0, 0, 0, 255))
    _write_png(after, (255, 255, 255, 255))
    if alias_kind == "symlink":
        alias.symlink_to(before)
    else:
        os.link(before, alias)
    original = before.read_bytes()

    with pytest.raises(ValueError, match=COLLISION_ERROR):
        compare_png_images(before, after, diff_image_path=alias)

    assert before.read_bytes() == original


def test_compare_rejects_relative_diff_image_spelling(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = tmp_path / "before.png"
    after = tmp_path / "after.png"
    _write_png(before, (0, 0, 0, 255))
    _write_png(after, (255, 255, 255, 255))
    original = before.read_bytes()
    monkeypatch.chdir(tmp_path)

    with pytest.raises(ValueError, match=COLLISION_ERROR):
        compare_png_images(before, after, diff_image_path=Path("./before.png"))

    assert before.read_bytes() == original


@pytest.mark.parametrize("project_name", ["before", "after"])
def test_diff_projects_rejects_diff_image_project_collision(
    tmp_path: Path, project_name: str
) -> None:
    before = tmp_path / "before.geolibre.json"
    after = tmp_path / "after.geolibre.json"
    image_before = tmp_path / "before.png"
    image_after = tmp_path / "after.png"
    _write_project(before)
    _write_project(after)
    _write_png(image_before, (0, 0, 0, 255))
    _write_png(image_after, (255, 255, 255, 255))
    output = before if project_name == "before" else after
    original = output.read_bytes()

    with pytest.raises(ValueError, match=COLLISION_ERROR):
        diff_projects(
            before,
            after,
            image_before=image_before,
            image_after=image_after,
            diff_image=output,
        )

    assert output.read_bytes() == original


def test_cli_diff_image_input_collision_reports_error_without_writing(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before = tmp_path / "before.geolibre.json"
    after = tmp_path / "after.geolibre.json"
    image_before = tmp_path / "before.png"
    image_after = tmp_path / "after.png"
    _write_project(before)
    _write_project(after)
    _write_png(image_before, (0, 0, 0, 255))
    _write_png(image_after, (255, 255, 255, 255))
    original = image_before.read_bytes()

    code = main(
        [
            "diff",
            str(before),
            str(after),
            "--image-before",
            str(image_before),
            "--image-after",
            str(image_after),
            "--diff-image",
            str(image_before),
        ]
    )

    captured = capsys.readouterr()
    assert code == 2
    assert captured.out == ""
    assert captured.err == f"Error: {COLLISION_ERROR}\n"
    assert image_before.read_bytes() == original
