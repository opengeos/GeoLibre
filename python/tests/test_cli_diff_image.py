"""Regression tests for visual-diff output argument validation."""

from pathlib import Path

import pytest

from geolibre.cli import main
from geolibre.cli.diff import diff_projects

ERROR = "Both --image-before and --image-after must be supplied when --diff-image is used."


def _write_project(path: Path) -> None:
    path.write_text('{"version": 1, "name": "Diff image", "layers": []}', encoding="utf-8")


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
