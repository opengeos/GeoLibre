"""Headless GeoLibre CLI for CI/CD workflows (run, render, export-html, convert, validate, diff)."""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Sequence

from .. import authoring as _authoring
from .._html_export import render_project_html
from .convert import convert_dataset
from .diff import DEFAULT_CHANNEL_THRESHOLD, diff_projects
from .render import render_project
from .run import parse_param_overrides, run_workflow
from .validate import validate_project


@dataclass
class ExportHtmlReport:
    """Structured result from exporting a GeoLibre project to standalone HTML."""

    project_path: str
    output_path: str
    title: str
    bytes: int

    def to_dict(self) -> dict[str, Any]:
        """Serialize the report to a JSON-compatible dictionary."""
        return asdict(self)


def _default_html_output_path(project_path: Path) -> Path:
    name = project_path.name
    if name.endswith(".geolibre.json"):
        stem = name[: -len(".geolibre.json")]
    elif name.endswith(".json"):
        stem = name[: -len(".json")]
    else:
        stem = project_path.stem
    return project_path.parent / f"{stem}.html"


def export_project_html(
    project_path: Path,
    output_path: Path | None = None,
    *,
    title: str = "GeoLibre Map",
    width: str = "100%",
    height: str = "800px",
    app_url: str | None = None,
    layout: str | None = None,
    theme: str | None = None,
    chrome: dict[str, bool | None] | None = None,
) -> ExportHtmlReport:
    """Load a ``.geolibre.json`` project and write a standalone HTML export."""
    if not project_path.is_file():
        raise FileNotFoundError(f"Project file not found: {project_path}")
    project = _authoring.load_project(project_path)
    html_text = render_project_html(
        project,
        title=title,
        width=width,
        height=height,
        app_url=app_url,
        layout=layout,
        theme=theme,
        chrome=chrome,
    )
    destination = (
        output_path if output_path is not None else _default_html_output_path(project_path)
    ).expanduser()
    if destination.resolve() == project_path.expanduser().resolve():
        raise ValueError(
            f"Refusing to overwrite source project file with HTML output: {destination}"
        )
    payload = html_text.encode("utf-8")
    _authoring.write_bytes_atomic(destination, payload)
    return ExportHtmlReport(
        project_path=str(project_path),
        output_path=str(destination),
        title=title,
        bytes=len(payload),
    )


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
            "Headless GeoLibre CLI for CI/CD pipelines "
            "(run, render, export-html, convert, validate, diff)."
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
    p_run.add_argument(
        "--input",
        action="append",
        default=[],
        dest="inputs",
        help="Graph input node override in NODE_ID=LAYER_OR_PATH form (repeatable).",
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

    p_html = sub.add_parser(
        "export-html",
        help="Export a .geolibre.json project as a standalone HTML page.",
    )
    p_html.add_argument("project", type=Path, help="Path to a .geolibre.json project.")
    p_html.add_argument(
        "-o",
        "--output",
        type=Path,
        default=None,
        help="Output .html path (defaults to <project>.html alongside the project).",
    )
    p_html.add_argument("--title", default="GeoLibre Map", help="HTML document <title>.")
    p_html.add_argument("--width", default="100%", help="Embedded map CSS width.")
    p_html.add_argument("--height", default="800px", help="Embedded map CSS height.")
    p_html.add_argument(
        "--app-url",
        "--base-url",
        dest="app_url",
        default=None,
        help="Base URL of the GeoLibre app to embed (defaults to hosted viewer).",
    )
    p_html.add_argument(
        "--layout",
        choices=("embed", "full", "maponly"),
        default=None,
        help="Viewer chrome preset.",
    )
    p_html.add_argument(
        "--theme",
        choices=("light", "dark"),
        default=None,
        help="Viewer color scheme.",
    )
    p_html.add_argument(
        "--toolbar",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Show or hide the top toolbar.",
    )
    p_html.add_argument(
        "--layer-panel",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Show or hide the Layers panel.",
    )
    p_html.add_argument(
        "--style-panel",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Show or hide the Style panel.",
    )
    p_html.add_argument(
        "--status-bar",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Show or hide the bottom status bar.",
    )
    p_html.add_argument("--json", action="store_true", dest="as_json", help="Print JSON output.")

    p_convert = sub.add_parser(
        "convert",
        help=(
            "Convert between GeoJSON, NDJSON, CSV/TSV, GeoParquet, FlatGeobuf, "
            "GeoPackage, Shapefile, and KML."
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
        "--layer", default=None, help="Layer name for GeoPackage or KML inputs/outputs."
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
        "--diff-image",
        type=Path,
        default=None,
        help="Highlighted PNG diff output; requires --image-before and --image-after.",
    )
    p_diff.add_argument(
        "--tolerance",
        type=float,
        default=0.01,
        help="Max allowed changed-pixel ratio (0..1) for visual regression checks.",
    )
    p_diff.add_argument(
        "--channel-threshold",
        type=int,
        default=DEFAULT_CHANNEL_THRESHOLD,
        help=(
            "Per-channel difference (0-255) above which a pixel counts as changed "
            "in image comparisons. Pixels that are fully transparent in both images "
            "count as unchanged, whatever RGB they store."
        ),
    )
    p_diff.add_argument("--json", action="store_true", dest="as_json", help="Print JSON output.")

    return parser


def _parse_input_overrides(pairs: Sequence[str]) -> dict[str, Any]:
    """Parse ``NODE_ID=LAYER_OR_PATH`` CLI overrides without coercing scalar layer names."""
    parsed: dict[str, Any] = {}
    for pair in pairs:
        key, sep, raw = pair.partition("=")
        if not sep or not key.strip():
            raise ValueError(f"Invalid --input value '{pair}'; expected NODE_ID=LAYER_OR_PATH.")
        name = key.strip()
        if raw.lstrip().startswith("{"):
            try:
                parsed[name] = json.loads(raw)
            except json.JSONDecodeError as exc:
                raise ValueError(f"Invalid inline GeoJSON for --input '{name}': {exc}") from exc
        else:
            parsed[name] = raw
    return parsed


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entry point returning a POSIX exit code."""
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        if args.command == "run":
            overrides = parse_param_overrides(args.param)
            node_inputs = _parse_input_overrides(args.inputs)
            report = run_workflow(
                args.target,
                output_path=args.output,
                params=overrides,
                inputs=node_inputs or None,
            )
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

        if args.command == "export-html":
            chrome_flags = {
                "toolbar": args.toolbar,
                "layer_panel": args.layer_panel,
                "style_panel": args.style_panel,
                "status_bar": args.status_bar,
            }
            chrome = {k: v for k, v in chrome_flags.items() if v is not None} or None
            report = export_project_html(
                args.project,
                args.output,
                title=args.title,
                width=args.width,
                height=args.height,
                app_url=args.app_url,
                layout=args.layout,
                theme=args.theme,
                chrome=chrome,
            )
            if args.as_json:
                print(json.dumps(report.to_dict(), indent=2))
            else:
                print(f"Exported HTML ({report.bytes} bytes): {report.output_path}")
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
                channel_threshold=args.channel_threshold,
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
    "ExportHtmlReport",
    "build_parser",
    "convert_dataset",
    "diff_projects",
    "export_project_html",
    "main",
    "render_project",
    "run_workflow",
    "validate_project",
]
