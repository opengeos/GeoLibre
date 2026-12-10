"""MCP Apps interactive map preview resource and session-bound write-back tools."""

from __future__ import annotations

import copy
import hashlib
import secrets
from pathlib import Path
from typing import Any, Callable

from .. import authoring
from .. import project as _project
from ._helpers import (
    _PREVIEW_ALLOWED_STYLE_KEYS,
    MCP_APP_MIME_TYPE,
    SHOW_MAP_HTML,
    SHOW_MAP_URI,
    _find_layer_by_exact_id,
    _require_previewable,
    _require_project,
    _StaleProjectConflict,
    _summarize,
    _validate_expected_version,
    _validate_preview_layer_visibility,
    _validate_preview_map_view,
    _validate_preview_style,
)
from .network import PreviewSessions, compute_file_version, fetch_resource, read_project_snapshot
from .workspace import PROJECT_SUFFIXES, Workspace, WorkspaceError


def register_preview_tools(
    resource: Callable[..., Callable[[Callable[..., Any]], Any]],
    tool: Callable[..., Callable[[Callable[..., Any]], Any]],
    workspace: Workspace,
    preview_sessions: PreviewSessions,
    show_map_html: Callable[[], Path] | None = None,
    missing_resource_error: Callable[[str], Exception] = FileNotFoundError,
    structured_tool_result: Callable[[dict[str, Any]], Any] | None = None,
) -> None:
    """Register MCP Apps interactive preview resource and write-back tools via SDK-neutral hooks."""
    get_show_map_html = show_map_html or (lambda: SHOW_MAP_HTML)
    wrap_structured_result = structured_tool_result or (lambda payload: payload)

    # -- in-chat preview (MCP Apps) -----------------------------------------

    @resource(
        SHOW_MAP_URI,
        name="show_map_view",
        title="GeoLibre map preview",
        description=(
            "Interactive map view used by show_map. Opens read-only and supports "
            "explicit user-triggered saves via session-bound app tools."
        ),
        mime_type=MCP_APP_MIME_TYPE,
        meta={
            "ui": {
                "prefersBorder": True,
                "csp": {"connectDomains": [], "resourceDomains": []},
            }
        },
    )
    def show_map_view() -> str:
        html_path = get_show_map_html()
        if not html_path.is_file():
            raise missing_resource_error(
                f"The map preview view is not built ({html_path} is missing). "
                "Run `npm run build:mcp-app` from a GeoLibre checkout, or install a geolibre wheel."
            )
        return html_path.read_text(encoding="utf-8")

    @tool(kind="read", meta={"ui": {"resourceUri": SHOW_MAP_URI}})
    def show_map(path: str) -> dict[str, Any]:
        """Show an existing project as an interactive map inline.

        Clients supporting MCP Apps render the map; other clients get only the
        summary. Opening the preview never modifies the file. Inside supported
        hosts, the user can explicitly save camera, layer visibility, or
        bounded layer styling back to the same session-bound project file
        (with on-disk version checks), or share a selected feature with the AI.

        Args:
            path: Path to an existing `.geolibre.json` project in the workspace.

        Returns:
            Project summary, saved camera, and redacted basemap.
        """
        file = workspace.resolve(path, must_exist=True)
        project = authoring.load_project(file)
        _require_previewable(file, project)
        return _summarize(
            file,
            project,
            mapView=project["mapView"],
            basemap=_project.redact_url(project.get("basemapStyleUrl") or ""),
        )

    # Opens an in-memory preview session; the file is only read.
    @tool(kind="read", meta={"ui": {"visibility": ["app"]}})
    def get_map_preview(path: str) -> dict[str, Any]:
        """Internal: the project data behind the show_map preview.

        Call show_map instead; this returns the full project, including inlined
        features, and binds the preview session to the resolved project path
        and on-disk SHA-256 fingerprint for version-checked write-backs.

        Args:
            path: Path to an existing `.geolibre.json` project in the workspace.

        Returns:
            Resolved path, detached credential-redacted project, preview session
            id, and on-disk SHA-256 `projectVersion`.
        """
        file = workspace.resolve(path, must_exist=True)
        with preview_sessions.project_write_lock(file):
            raw_bytes, version = read_project_snapshot(file, max_bytes=authoring.MAX_PROJECT_BYTES)
            project = authoring.parse_project_bytes(raw_bytes, file)
            _require_previewable(file, project)
        return {
            "path": str(file),
            "project": _project.redact_credentials(project, strip_non_exportable=False),
            "previewId": preview_sessions.create(project_path=file),
            "projectVersion": version,
        }

    def _stale_conflict_response(current_version: str) -> dict[str, Any]:
        return {
            "ok": False,
            "code": "STALE_PROJECT",
            "currentVersion": current_version,
            "error": (
                "The project file changed on disk since this preview opened. "
                "Reload the preview before saving."
            ),
        }

    def _preview_write_transaction(
        preview_id: str,
        expected_version: str,
        mutate: Callable[[dict[str, Any]], dict[str, Any]],
    ) -> dict[str, Any]:
        """Execute a session-bound, version-checked preview write through authoring APIs."""
        version = _validate_expected_version(expected_version)
        bound_file = preview_sessions.authorize_project_write(preview_id)
        file = workspace.resolve_output(str(bound_file), suffixes=PROJECT_SUFFIXES, overwrite=True)
        if file != bound_file:
            raise WorkspaceError("The bound project path is no longer valid in this workspace.")
        with preview_sessions.project_write_lock(file):
            # Re-verify session inside the write lock so a closed/expired session cannot race.
            if preview_sessions.authorize_project_write(preview_id) != file:
                raise WorkspaceError("The preview session is no longer bound to this project.")
            raw_bytes, current_version = read_project_snapshot(
                file, max_bytes=authoring.MAX_PROJECT_BYTES
            )
            if not secrets.compare_digest(current_version, version):
                return _stale_conflict_response(current_version)
            project = authoring.parse_project_bytes(raw_bytes, file)
            _require_project(file, project)
            _require_previewable(file, project)
            details = mutate(project)
            payload = authoring.serialize_project_bytes(
                project, max_bytes=authoring.MAX_PROJECT_BYTES
            )

            def _recheck_before_replace() -> None:
                latest_version = compute_file_version(file, max_bytes=authoring.MAX_PROJECT_BYTES)
                if not secrets.compare_digest(latest_version, version):
                    raise _StaleProjectConflict(latest_version)

            try:
                authoring.save_project_bytes(file, payload, before_replace=_recheck_before_replace)
            except _StaleProjectConflict as conflict:
                return _stale_conflict_response(conflict.current_version)
            new_version = hashlib.sha256(payload).hexdigest()
        return {
            "ok": True,
            "projectVersion": new_version,
            "path": str(file),
            "name": project.get("name"),
            **details,
        }

    @tool(kind="update", meta={"ui": {"visibility": ["app"]}})
    def save_map_preview_state(
        preview_id: str,
        expected_version: str,
        map_view: dict[str, Any] | None = None,
        layer_visibility: dict[str, bool] | None = None,
    ) -> dict[str, Any]:
        """Internal: persist explicit user-triggered camera or layer visibility changes.

        Operates strictly on the project file bound to ``preview_id`` under the
        in-process write lock and checks the file's SHA-256 fingerprint against
        ``expected_version`` before replacing it (best-effort optimistic check
        for external writers outside this server process).
        """
        if map_view is None and layer_visibility is None:
            raise ValueError("Provide map_view, layer_visibility, or both.")
        validated_view = _validate_preview_map_view(map_view) if map_view is not None else None
        validated_visibility = (
            _validate_preview_layer_visibility(layer_visibility)
            if layer_visibility is not None
            else None
        )

        def _apply(project: dict[str, Any]) -> dict[str, Any]:
            if validated_visibility is not None:
                # Verify every layer id exists before mutating anything.
                for lid in validated_visibility:
                    _find_layer_by_exact_id(project, lid)
            if validated_view is not None:
                authoring.set_view(
                    project,
                    center=validated_view.get("center"),
                    zoom=validated_view.get("zoom"),
                    bearing=validated_view.get("bearing"),
                    pitch=validated_view.get("pitch"),
                )
            if validated_visibility is not None:
                for lid, visible in validated_visibility.items():
                    authoring.update_layer(project, lid, visible=visible)
            return {
                "mapView": copy.deepcopy(project["mapView"]),
                "layerVisibility": {
                    str(layer["id"]): bool(layer.get("visible", True))
                    for layer in authoring.layers_of(project)
                    if isinstance(layer, dict) and isinstance(layer.get("id"), str)
                },
            }

        return _preview_write_transaction(preview_id, expected_version, _apply)

    @tool(kind="update", meta={"ui": {"visibility": ["app"]}})
    def apply_map_preview_style(
        preview_id: str,
        expected_version: str,
        layer_id: str,
        style: dict[str, Any],
    ) -> dict[str, Any]:
        """Internal: persist explicit user-triggered bounded style changes on one layer.

        Operates strictly on the project file bound to ``preview_id`` under the
        in-process write lock and checks the file's SHA-256 fingerprint against
        ``expected_version`` before replacing it (best-effort optimistic check
        for external writers outside this server process).
        """
        if not isinstance(layer_id, str) or not layer_id.strip():
            raise ValueError("layer_id must be a non-empty string.")
        if not isinstance(style, dict) or not style:
            raise ValueError("style must be a non-empty object.")
        unknown = sorted(set(style) - _PREVIEW_ALLOWED_STYLE_KEYS)
        if unknown:
            raise ValueError(f"Unsupported preview style keys: {', '.join(unknown)}.")

        def _apply(project: dict[str, Any]) -> dict[str, Any]:
            layer = _find_layer_by_exact_id(project, layer_id)
            opacity, style_patch = _validate_preview_style(style, layer)
            if opacity is not None:
                authoring.update_layer(project, layer_id, opacity=opacity)
            if style_patch:
                authoring.apply_style(project, layer_id, style_patch)
            applied: dict[str, Any] = dict(style_patch)
            if opacity is not None:
                applied["opacity"] = layer.get("opacity")
            return {
                "layer": authoring.layer_summary(layer),
                "appliedStyle": applied,
            }

        return _preview_write_transaction(preview_id, expected_version, _apply)

    @tool(kind="update", meta={"ui": {"visibility": ["app"]}})
    def approve_map_origin(preview_id: str, origin: str) -> dict[str, Any]:
        """Internal: grant this preview five minutes of access to one public origin."""
        return preview_sessions.approve(preview_id, origin)

    @tool(kind="read", open_world=True, meta={"ui": {"visibility": ["app"]}})
    async def fetch_map_resource(
        preview_id: str,
        grant: str,
        url: str,
        offset: int | None = None,
        length: int | None = None,
    ) -> Any:
        """Internal: fetch bounded binary resource bytes through an approved grant.

        ``offset`` and ``length`` request one byte range (at most 4 MiB), which
        is how the preview reads PMTiles archives and Cloud Optimized GeoTIFFs.
        """
        result = await fetch_resource(preview_sessions, preview_id, grant, url, offset, length)
        # Avoid emitting a second, plain-text JSON copy of a potentially 4 MiB body.
        return wrap_structured_result(result)

    @tool(kind="update", meta={"ui": {"visibility": ["app"]}})
    def close_map_preview(preview_id: str) -> dict[str, bool]:
        """Internal: revoke one preview session; safe to call repeatedly."""
        return preview_sessions.close(preview_id)
