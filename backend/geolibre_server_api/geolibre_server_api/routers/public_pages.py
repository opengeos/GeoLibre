"""Public raw project JSON, password-protected share access, and viewer redirect routes."""

from __future__ import annotations

import json
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from geolibre_server_api.auth import (
    AuthPrincipal,
    get_session,
    optional_principal,
)
from geolibre_server_api.auth_models import Account
from geolibre_server_api.limits import BoundedAttemptTracker, client_rate_limit_key
from geolibre_server_api.org_models import (
    Organization,
)
from geolibre_server_api.project_models import (
    Project,
    ProjectRedirect,
)
from geolibre_server_api.projects import (
    log_project_activity,
)
from geolibre_server_api.proxy_identity import client_ip
from geolibre_server_api.routers.context import (
    OPTIONAL_AUTH_OPENAPI,
    SHARE_ACCESS_MAX_FAILURES,
    SHARE_ACCESS_MAX_TRACKED_KEYS,
    SHARE_ACCESS_WINDOW_SECONDS,
    AppContext,
)
from geolibre_server_api.schemas import (
    ShareAccessRequest,
)


def build_public_pages_router(ctx: AppContext) -> APIRouter:
    router = APIRouter()

    @router.get(
        "/org/{organization_slug}/{slug}.geolibre.json", openapi_extra=OPTIONAL_AUTH_OPENAPI
    )
    def latest_organization_raw(
        organization_slug: str,
        slug: str,
        request: Request,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """Serve an organization project's latest raw JSON, counting a view."""
        project = session.scalar(
            select(Project)
            .join(Organization)
            .where(Organization.slug == organization_slug, Project.slug == slug)
        )
        if project is None:
            redirect = session.scalar(
                select(ProjectRedirect)
                .join(Organization, ProjectRedirect.organization_id == Organization.id)
                .where(Organization.slug == organization_slug, ProjectRedirect.slug == slug)
            )
            response = ctx.redirect_response(
                session, redirect, principal, page=False, request=request
            )
            if response is not None:
                return response
        project = ctx.visible_read(session, project, principal, request=request)
        body = ctx.raw_response(project, project.versions[-1], request)
        session.execute(
            update(Project).where(Project.id == project.id).values(views=Project.views + 1)
        )
        log_project_activity(
            session,
            project.id,
            principal.account.id if principal else None,
            "fetch",
            {"version": project.versions[-1].number},
        )
        session.commit()
        return body

    @router.get("/org/{organization_slug}/{slug}", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def organization_project_page(
        organization_slug: str,
        slug: str,
        request: Request,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """Redirect to the viewer for an organization project, counting an open."""
        project = session.scalar(
            select(Project)
            .join(Organization)
            .where(Organization.slug == organization_slug, Project.slug == slug)
        )
        if project is None:
            redirect = session.scalar(
                select(ProjectRedirect)
                .join(Organization, ProjectRedirect.organization_id == Organization.id)
                .where(Organization.slug == organization_slug, ProjectRedirect.slug == slug)
            )
            response = ctx.redirect_response(
                session, redirect, principal, page=True, request=request
            )
            if response is not None:
                return response
        project = ctx.visible_read(session, project, principal, request=request)
        log_project_activity(
            session, project.id, principal.account.id if principal else None, "open"
        )
        session.commit()
        raw = f"{ctx.base_url}/org/{quote(organization_slug)}/{quote(slug)}.geolibre.json"
        return RedirectResponse(ctx.viewer_url + "?project=" + quote(raw, safe=""), status_code=302)

    @router.get("/{username}/{slug}.geolibre.json", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def latest_raw(
        username: str,
        slug: str,
        request: Request,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """Serve the latest raw project JSON, counting a view for anonymous fetches."""
        project = session.scalar(
            select(Project)
            .join(Account, Project.owner_id == Account.id)
            .where(
                Account.username == username,
                Project.slug == slug,
                Project.organization_id.is_(None),
            )
        )
        if project is None:
            # The address may have been vacated by a transfer; follow it rather
            # than 404 so old links keep working.
            redirect = session.scalar(
                select(ProjectRedirect)
                .join(Account, ProjectRedirect.account_id == Account.id)
                .where(Account.username == username, ProjectRedirect.slug == slug)
            )
            response = ctx.redirect_response(
                session, redirect, principal, page=False, request=request
            )
            if response is not None:
                return response
        project = ctx.visible_read(session, project, principal, request=request)
        # Read the object first: a missing object is a 404 that should not count
        # as a view. Incremented in SQL so concurrent reads do not lose counts.
        body = ctx.raw_response(project, project.versions[-1], request)
        session.execute(
            update(Project).where(Project.id == project.id).values(views=Project.views + 1)
        )
        log_project_activity(
            session,
            project.id,
            principal.account.id if principal else None,
            "fetch",
            {"version": project.versions[-1].number},
        )
        session.commit()
        return body

    access_attempt_tracker = BoundedAttemptTracker(
        max_failures=SHARE_ACCESS_MAX_FAILURES,
        window_seconds=SHARE_ACCESS_WINDOW_SECONDS,
        max_keys=SHARE_ACCESS_MAX_TRACKED_KEYS,
    )

    def reserve_access_attempt(key: tuple[str, str]) -> float:
        """Count one attempt against ``key`` or raise 429, atomically.

        The attempt is reserved before the password is checked so concurrent
        requests cannot all pass the limit check ahead of any recorded failure.
        """
        stamp = access_attempt_tracker.reserve(key)
        if stamp is None:
            raise HTTPException(429, "too many incorrect passwords; try again later")
        return stamp

    def release_access_attempt(key: tuple[str, str], stamp: float) -> None:
        """Give back a reserved attempt that was not a wrong password."""
        access_attempt_tracker.release(key, stamp)

    def share_access_response(
        request: Request,
        session: Session,
        project: Project | None,
        principal: AuthPrincipal | None,
        password: str,
    ) -> Response:
        """Return the latest content and share role once the link password checks out.

        Wrong guesses are throttled per project and client address (with IPv6
        clients normalized to their /64 prefix), because each check costs a
        scrypt hash and the route is anonymous.
        """
        project = ctx.visible(session, project, principal, request=request)
        key = (project.id, client_rate_limit_key(client_ip(request)))
        stamp = reserve_access_attempt(key)
        try:
            project = ctx.visible_read(session, project, principal, password, request=request)
        except HTTPException as error:
            if error.status_code != 401:
                release_access_attempt(key, stamp)
            raise
        release_access_attempt(key, stamp)
        try:
            content = ctx.object_storage.get(project.versions[-1].object_key)
        except KeyError:
            raise HTTPException(404, "project content not found")
        return Response(
            json.dumps({"content": content.decode(), "role": project.share_role}),
            media_type="application/json",
            headers={"Cache-Control": "private, no-store"},
        )

    @router.post("/org/{organization_slug}/{slug}/access", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def organization_share_access(
        organization_slug: str,
        slug: str,
        body: ShareAccessRequest,
        request: Request,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """Unlock a password-protected organization project link."""
        project = session.scalar(
            select(Project)
            .join(Organization)
            .where(Organization.slug == organization_slug, Project.slug == slug)
        )
        return share_access_response(request, session, project, principal, body.password)

    @router.post("/{username}/{slug}/access", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def share_access(
        username: str,
        slug: str,
        body: ShareAccessRequest,
        request: Request,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """Unlock a password-protected personal project link."""
        project = session.scalar(
            select(Project)
            .join(Account, Project.owner_id == Account.id)
            .where(
                Account.username == username,
                Project.slug == slug,
                Project.organization_id.is_(None),
            )
        )
        return share_access_response(request, session, project, principal, body.password)

    @router.get("/{username}/{slug}", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def project_page(
        username: str,
        slug: str,
        request: Request,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """Redirect to the viewer for a project, counting an anonymous open."""
        project = session.scalar(
            select(Project)
            .join(Account, Project.owner_id == Account.id)
            .where(
                Account.username == username,
                Project.slug == slug,
                Project.organization_id.is_(None),
            )
        )
        if project is None:
            redirect = session.scalar(
                select(ProjectRedirect)
                .join(Account, ProjectRedirect.account_id == Account.id)
                .where(Account.username == username, ProjectRedirect.slug == slug)
            )
            response = ctx.redirect_response(
                session, redirect, principal, page=True, request=request
            )
            if response is not None:
                return response
        project = ctx.visible_read(session, project, principal, request=request)
        log_project_activity(
            session, project.id, principal.account.id if principal else None, "open"
        )
        session.commit()
        raw = f"{ctx.base_url}/{quote(username)}/{quote(slug)}.geolibre.json"
        return RedirectResponse(ctx.viewer_url + "?project=" + quote(raw, safe=""), status_code=302)

    return router
