"""Tests for docker-compose.yml and GitHub Actions workflow hygiene."""

from __future__ import annotations

import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS = ROOT / ".github" / "workflows"


def test_compose_forwards_collab_origin_and_proxy_settings() -> None:
    compose = yaml.safe_load((ROOT / "docker-compose.yml").read_text(encoding="utf-8"))
    collab_env = compose["services"]["geolibre-collab"]["environment"]
    assert collab_env["ALLOWED_ORIGINS"] == "${COLLAB_ALLOWED_ORIGINS:-${GEOLIBRE_CORS_ORIGINS:-}}"
    assert "TRUST_PROXY" in collab_env
    assert "COLLAB_TRUST_PROXY" in collab_env["TRUST_PROXY"]
    assert "TRUST_PROXY_HOPS" in collab_env
    assert "COLLAB_TRUST_PROXY_HOPS" in collab_env["TRUST_PROXY_HOPS"]


def test_pages_workflow_scopes_permissions_and_disables_persisted_credentials() -> None:
    workflow = yaml.safe_load((WORKFLOWS / "pages.yml").read_text(encoding="utf-8"))
    assert workflow["permissions"] == {"contents": "read"}

    build_steps = workflow["jobs"]["build"]["steps"]
    checkout = next(
        s for s in build_steps if str(s.get("uses", "")).startswith("actions/checkout@")
    )
    assert checkout.get("with", {}).get("persist-credentials") is False

    deploy_perms = workflow["jobs"]["deploy"]["permissions"]
    assert deploy_perms.get("pages") == "write"
    assert deploy_perms.get("id-token") == "write"


def test_publish_container_workflow_splits_pr_verify_and_publish_permissions() -> None:
    workflow = yaml.safe_load((WORKFLOWS / "publish-container.yml").read_text(encoding="utf-8"))
    assert workflow["permissions"] == {"contents": "read"}

    jobs = workflow["jobs"]
    verify = jobs["verify"]
    publish = jobs["publish"]

    assert verify["if"] == "github.event_name == 'pull_request'"
    assert verify["permissions"] == {"contents": "read"}
    verify_checkout = next(
        s for s in verify["steps"] if str(s.get("uses", "")).startswith("actions/checkout@")
    )
    assert verify_checkout.get("with", {}).get("persist-credentials") is False
    verify_build = next(
        s for s in verify["steps"] if str(s.get("uses", "")).startswith("docker/build-push-action@")
    )
    assert verify_build["with"]["push"] is False
    assert "build-args" not in verify_build["with"]
    assert "cache-to" not in verify_build["with"]

    assert publish["if"] == "github.event_name != 'pull_request'"
    assert publish["permissions"] == {"contents": "read", "packages": "write"}
    publish_checkout = next(
        s for s in publish["steps"] if str(s.get("uses", "")).startswith("actions/checkout@")
    )
    assert publish_checkout.get("with", {}).get("persist-credentials") is False
    publish_build = next(
        s
        for s in publish["steps"]
        if str(s.get("uses", "")).startswith("docker/build-push-action@")
    )
    assert publish_build["with"]["push"] is True


def test_claude_autofix_disallowed_tools_and_upload_artifact_env() -> None:
    workflow = yaml.safe_load((WORKFLOWS / "claude-autofix.yml").read_text(encoding="utf-8"))
    fix_steps = workflow["jobs"]["fix"]["steps"]

    required_paths = [
        "//proc/**",
        "//sys/**",
        "/${{ runner.temp }}/**",
        "~/.claude/**",
        "~/.npmrc",
        "~/.docker/**",
        "~/.git-credentials",
        "~/.gitconfig",
        "~/.bash_history",
        "~/.netrc",
        "~/.pypirc",
        "~/.ssh/**",
        "~/.config/**",
        ".git/**",
    ]
    tools = ("Read", "Grep", "Glob", "Edit", "Write")

    for step_name in ("Resolve the conflicts", "Fix the review threads"):
        step = next(s for s in fix_steps if s.get("name") == step_name)
        claude_args = step["with"]["claude_args"]
        match = re.search(r'--disallowedTools "([^"]+)"', claude_args)
        assert match is not None, f"Missing --disallowedTools in {step_name}"
        entries = set(match.group(1).split(","))
        for tool in tools:
            for path in required_paths:
                assert f"{tool}({path})" in entries, f"Missing {tool}({path}) in {step_name}"
        assert not any(".autofix" in item for item in entries)

    upload_step = next(
        s for s in fix_steps if str(s.get("uses", "")).startswith("actions/upload-artifact@")
    )
    assert upload_step.get("env", {}).get("NODE_OPTIONS") == ""
