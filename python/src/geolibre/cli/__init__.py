"""Headless GeoLibre CLI for CI/CD workflows (run, render, convert, validate, diff)."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Sequence

from .convert import convert_dataset
from .diff import diff_projects
from .render import render_project
from .run import parse_param_overrides, run_workflow
from .validate import validate_project


def _parse_bbox(raw: str | None) -> tuple[float, float, float, float] | None:
    if raw is None:
        return None
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 4:
        raise ValueError("Expected --bbox W,S,E,N with four comma-separated numbers.")
    west, south, east, north = (float(p) for p in parts)
    if west >= east or south >= north:
        raise ValueError("Invalid --bbox: require west < east and south < north.")
    return (west, south, east, north)


def build_parser() -> argparse.ArgumentParser:
    """Create the top-level ``geolibre`` CLI argument parser."""
    parser = argparse.ArgumentParser(
        prog="geolibre",
        description=(
            "Headless GeoLibre CLI for CI/CD pipelines (run, render, convert, validate, diff)."
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_run = sub.add_parser("run", help="Run a GeoLibre project or model pipeline headlessly.")
    p_run.add_argument("target", type=Path, help="Path to a .geolibre.json project or model JSON.")
    p_run.add_argument(
        "-o", "--output", type=Path, default=None, help="Output GeoJSON or project JSON path."
    )
    p_run.add_argument(
        "--param",
        action="append",
        default=[],
        help="Parameter override in KEY=VALUE form (repeatable).",
    )
    p_run.add_argument("--json", action="store_true", dest="as_json", help="Print JSON output.")

    p_render = sub.add_parser(
        "render",
        help="Render a project headlessly to PNG, SVG, GeoPDF, or a multi-page atlas.",
    )
    p_render.add_argument("project", type=Path, help="Path to a .geolibre.json project.")
    p_render.add_argument(
        "-o", "--output", type=Path, required=True, help="Output file or atlas directory."
    )
    p_render.add_argument(
        "--format",
        choices=("png", "svg", "geopdf", "atlas"),
        default=None,
        help="Output format (inferred from extension when omitted).",
    )
    p_render.add_argument("--width", type=int, default=800, help="Canvas width in pixels/points.")
    p_render.add_argument("--height", type=int, default=600, help="Canvas height in pixels/points.")
    p_render.add_argument("--bbox", default=None, help="Optional WGS84 extent as W,S,E,N.")
    p_render.add_argument(
        "--atlas-field", default=None, help="Feature property used for atlas page names."
    )
    p_render.add_argument("--json", action="store_true", dest="as_json", help="Print JSON output.")

    p_convert = sub.add_parser(
        "convert",
        help=(
            "Convert between GeoJSON, NDJSON, CSV/TSV, GeoParquet, FlatGeobuf, "
            "GeoPackage, and Shapefile."
        ),
    )
    p_convert.add_argument("input", type=Path, help="Input dataset path.")
    p_convert.add_argument("output", type=Path, help="Output dataset path.")
    p_convert.add_argument(
        "--lon-field", default=None, help="Longitude column name for CSV/TSV inputs."
    )
    p_convert.add_argument(
        "--lat-field", default=None, help="Latitude column name for CSV/TSV inputs."
    )
    p_convert.add_argument(
        "--layer", default=None, help="Layer name for GeoPackage inputs/outputs."
    )
    p_convert.add_argument("--json", action="store_true", dest="as_json", help="Print JSON output.")

    p_val = sub.add_parser("validate", help="Validate a .geolibre.json project for CI checks.")
    p_val.add_argument("project", type=Path, help="Path to a .geolibre.json project.")
    p_val.add_argument("--strict", action="store_true", help="Fail on warnings as well as errors.")
    p_val.add_argument(
        "--check-files", action="store_true", help="Verify local sourcePath files exist."
    )
    p_val.add_argument("--json", action="store_true", dest="as_json", help="Print JSON output.")

    p_diff = sub.add_parser(
        "diff",
        help=(
            "Diff two GeoLibre projects structurally and optionally compare rendered PNGs "
            "(when images are supplied, exit status gates on the visual tolerance while "
            "structural changes remain reported)."
        ),
    )
    p_diff.add_argument("before", type=Path, help="Baseline .geolibre.json project.")
    p_diff.add_argument("after", type=Path, help="Updated .geolibre.json project.")
    p_diff.add_argument("--image-before", type=Path, default=None, help="Baseline rendered PNG.")
    p_diff.add_argument("--image-after", type=Path, default=None, help="Updated rendered PNG.")
    p_diff.add_argument(
        "--diff-image", type=Path, default=None, help="Optional highlighted PNG diff output."
    )
    p_diff.add_argument(
        "--tolerance",
        type=float,
        default=0.01,
        help="Max allowed changed-pixel ratio (0..1) for visual regression checks.",
    )
    p_diff.add_argument("--json", action="store_true", dest="as_json", help="Print JSON output.")

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entry point returning a POSIX exit code."""
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        if args.command == "run":
            overrides = parse_param_overrides(args.param)
            report = run_workflow(args.target, output_path=args.output, params=overrides)
            if args.as_json:
                print(json.dumps(report.to_dict(), indent=2))
            else:
                print(
                    f"Executed {len(report.steps_executed)} step(s); "
                    f"output features: {report.output_feature_count}"
                )
            return 0

        if args.command == "render":
            report = render_project(
                args.project,
                args.output,
                fmt=args.format,
                width=args.width,
                height=args.height,
                bbox=_parse_bbox(args.bbox),
                atlas_field=args.atlas_field,
            )
            if args.as_json:
                print(json.dumps(report.to_dict(), indent=2))
            else:
                outputs_list = ", ".join(report.outputs)
                print(f"Rendered {report.format} ({len(report.outputs)} file(s)): {outputs_list}")
            return 0

        if args.command == "convert":
            report = convert_dataset(
                args.input,
                args.output,
                lon_field=args.lon_field,
                lat_field=args.lat_field,
                layer_name=args.layer,
            )
            if args.as_json:
                print(json.dumps(report.to_dict(), indent=2))
            else:
                print(
                    f"Converted {report.feature_count} feature(s) "
                    f"({report.input_format} -> {report.output_format}): {report.output_path}"
                )
            return 0

        if args.command == "validate":
            report = validate_project(
                args.project, strict=args.strict, check_files=args.check_files
            )
            if args.as_json:
                print(json.dumps(report.to_dict(), indent=2))
            else:
                status = "PASS" if report.passed else "FAIL"
                print(
                    f"[{status}] {report.path}: {report.layer_count} layer(s), "
                    f"{report.feature_count} feature(s), {len(report.errors)} error(s), "
                    f"{len(report.warnings)} warning(s)"
                )
            return 0 if report.passed else 1

        if args.command == "diff":
            report = diff_projects(
                args.before,
                args.after,
                image_before=args.image_before,
                image_after=args.image_after,
                diff_image=args.diff_image,
                tolerance=args.tolerance,
            )
            if args.as_json:
                print(json.dumps(report.to_dict(), indent=2))
            else:
                print(
                    f"Diff {report.before_path} -> {report.after_path}: "
                    f"+{len(report.added_layers)} / -{len(report.removed_layers)} / "
                    f"~{len(report.modified_layers)} layers"
                )
                if report.visual is not None:
                    print(
                        f"Visual diff: {report.visual.changed_pixels}/{report.visual.total_pixels} "
                        f"({report.visual.diff_ratio:.4%}), passed={report.visual.passed}"
                    )
            return 0 if report.passed else 1
    except Exception as exc:  # noqa: BLE001
        print(f"Error: {exc}", file=sys.stderr)
        return 2

    return 0


__all__ = [
    "build_parser",
    "convert_dataset",
    "diff_projects",
    "main",
    "render_project",
    "run_workflow",
    "validate_project",
]
