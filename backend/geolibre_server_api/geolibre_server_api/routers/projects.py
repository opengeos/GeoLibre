"""Project CRUD, content versioning, forks, shares, activity, and thumbnail routes."""

from __future__ import annotations

import json
from contextlib import nullcontext
from dataclasses import replace
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from geolibre_server_api.account_lifecycle import (
    ProjectVersionUsage,
    enforce_storage_quota,
    project_storage_bytes,
    record_audit_event,
)
from geolibre_server_api.auth import (
    AuthPrincipal,
    bearer_challenge,
    ensure_scope,
    get_session,
    now,
    optional_principal,
    require_scope,
)
from geolibre_server_api.auth_models import Account
from geolibre_server_api.org_models import (
    GroupMember,
    Organization,
    OrganizationMember,
)
from geolibre_server_api.policy import (
    allowed_admin_organization_ids,
    require_organization_admin,
)
from geolibre_server_api.project_models import (
    Project,
    ProjectActivity,
    ProjectGroup,
    Version,
)
from geolibre_server_api.projects import (
    clear_share_settings,
    log_project_activity,
)
from geolibre_server_api.routers.context import (
    IMAGE_TYPES,
    LISTING_EAGER_LOADS,
    OPTIONAL_AUTH_OPENAPI,
    SHARE_EXPIRY_DELTAS,
    AppContext,
)
from geolibre_server_api.schemas import (
    DELETE_PROTECTED,
    ContentUpdate,
    ForkRequest,
    ProjectCreate,
    ProjectPatch,
    Visibility,
    activity_json,
)
from geolibre_server_api.storage import parse_content


def build_projects_router(ctx: AppContext) -> APIRouter:
    router = APIRouter()

    @router.get("/api/users/{username}/projects", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def get_user_projects(
        username: str,
        request: Request,
        response: Response,
        limit: Annotated[int, Query(ge=1, le=100)] = 24,
        offset: Annotated[int, Query(ge=0)] = 0,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """List a user's projects; the owner's own listing needs read:projects."""
        owner = session.scalar(select(Account).where(Account.username == username))
        if owner is None:
            raise HTTPException(404, "user not found")
        account = principal.account if principal is not None else None
        own = account is not None and account.id == owner.id
        if own:
            # The owner's listing includes unlisted and private records; that
            # breadth requires the read scope. A valid owner credential missing
            # it gets a 403 rather than a silently narrowed listing.
            ensure_scope(principal, "read:projects")
        query = select(Project).where(
            Project.owner_id == owner.id, Project.organization_id.is_(None)
        )
        if not own:
            query = query.where(Project.visibility == "public")
        projects = session.scalars(
            query.options(*LISTING_EAGER_LOADS)
            .order_by(Project.updated_at.desc())
            .offset(offset)
            .limit(limit)
        ).all()
        access_cache = ctx.preload_project_access(session, account, list(projects), request=request)
        if account is not None:
            response.headers["Cache-Control"] = "private, no-store"
        return {
            "projects": [
                ctx.project_json(
                    project, session, account, access_cache=access_cache, request=request
                )
                for project in projects
            ]
        }

    @router.post("/api/projects", status_code=201)
    def post_project(
        body: ProjectCreate,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Create a project; publishing to public additionally needs share:public.

        Without ``visibility`` the organization's ``defaultVisibility`` applies,
        or ``private`` for a personal project.
        """
        organization = (
            session.get(Organization, body.organization_id) if body.organization_id else None
        )
        visibility = body.visibility or (
            organization.default_visibility if organization is not None else "private"
        )
        if visibility == "public":
            ensure_scope(principal, "share:public")
        if visibility not in {"public", "unlisted"} and (
            body.password or body.role != "edit" or body.expires_in not in (None, "never")
        ):
            # Link settings gate readers who reach the project through the link.
            # On an organization or private project they would lock out members
            # who have no way to learn the password.
            raise HTTPException(
                422, "role, expiry, and password apply only to public or unlisted shares"
            )
        delta = SHARE_EXPIRY_DELTAS.get(body.expires_in or "never")
        expires_at = (
            (datetime.now(UTC) + delta).isoformat().replace("+00:00", "Z") if delta else None
        )
        return {
            "project": ctx.project_json(
                ctx.create_project(
                    session,
                    principal.account,
                    body.content,
                    body.filename,
                    visibility,
                    body.organization_id,
                    body.group_ids,
                    body.role,
                    expires_at,
                    body.password,
                    principal=principal,
                    request=request,
                ),
                session,
                principal.account,
                request=request,
            )
        }

    @router.get("/api/shares")
    def list_shares(
        request: Request,
        limit: Annotated[int, Query(ge=1, le=100)] = 100,
        offset: Annotated[int, Query(ge=0)] = 0,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        """The caller's active shares: managed public or unlisted projects.

        A share's id is its project id. Expired links stay listed so the owner can
        see and revoke them.
        """
        account = principal.account
        admin_org_ids = allowed_admin_organization_ids(session, account.id, request)
        creator_org_ids = select(OrganizationMember.organization_id).where(
            OrganizationMember.account_id == account.id,
            OrganizationMember.role.in_(("administrator", "publisher", "member")),
        )
        # Push manageable-project visibility (creator + allowed-network admin)
        # into SQL so pagination and total are exact without per-row queries.
        manageable = or_(
            Project.organization_id.is_(None) & (Project.owner_id == account.id),
            Project.organization_id.in_(admin_org_ids),
            (Project.created_by_id == account.id) & Project.organization_id.in_(creator_org_ids),
        )
        where_clauses = (manageable, Project.visibility.in_(("public", "unlisted")))
        total = session.scalar(select(func.count()).select_from(Project).where(*where_clauses)) or 0
        projects = list(
            session.scalars(
                select(Project)
                .options(*LISTING_EAGER_LOADS)
                .where(*where_clauses)
                .order_by(Project.created_at.desc(), Project.id.desc())
                .offset(offset)
                .limit(limit)
            ).all()
        )
        access_cache = ctx.preload_project_access(session, account, projects, request=request)
        return {
            "shares": [
                ctx.project_json(
                    project, session, account, access_cache=access_cache, request=request
                )
                | {"projectSlug": project.slug}
                for project in projects
            ],
            "limit": limit,
            "offset": offset,
            "total": total,
        }

    @router.delete("/api/shares/{share_id}", status_code=204)
    def revoke_share(
        share_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Revoke a share: make the project private and clear its link settings.

        The project and its versions are kept; only the link stops working.
        """
        project = ctx.owned(
            session, session.get(Project, share_id), principal, request, mutation=True
        )
        if project.visibility not in {"public", "unlisted"}:
            # Organization-wide access is not a link share; revoking it here would
            # silently remove it, so it stays managed through project settings.
            raise HTTPException(404, "share not found")
        project.visibility = "private"
        clear_share_settings(project)
        project.updated_at = now()
        record_audit_event(
            session,
            timestamp=ctx.clock_fn(),
            actor_account_id=principal.account.id,
            organization_id=project.organization_id,
            action="share.revoke",
            resource_type="project",
            resource_id=project.id,
        )
        session.commit()

    @router.get("/api/projects", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def list_projects(
        request: Request,
        response: Response,
        limit: Annotated[int, Query(ge=1, le=100)] = 24,
        offset: Annotated[int, Query(ge=0)] = 0,
        featured: bool = False,
        mine: bool = False,
        shared_with_me: bool = False,
        shared_source: Literal["organizations", "groups"] | None = None,
        q: Annotated[str | None, Query(max_length=200)] = None,
        visibility: Visibility | None = None,
        owner: Annotated[str | None, Query(max_length=39)] = None,
        sort: Literal["updated", "created", "name"] = "updated",
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """List public projects, the caller's own, or projects shared with the caller.

        ``mine`` and ``shared_with_me`` both need the read:projects scope.
        """
        account = principal.account if principal is not None else None
        query = select(Project)
        count = select(func.count()).select_from(Project)
        if mine and shared_with_me:
            raise HTTPException(422, "mine and shared_with_me cannot both be true")
        if shared_source and not shared_with_me:
            raise HTTPException(422, "shared_source requires shared_with_me=true")
        if mine:
            if principal is None:
                raise HTTPException(401, "authentication required", headers=bearer_challenge())
            ensure_scope(principal, "read:projects")
            query, count = (
                query.where(
                    Project.owner_id == principal.account.id, Project.organization_id.is_(None)
                ),
                count.where(
                    Project.owner_id == principal.account.id, Project.organization_id.is_(None)
                ),
            )
        elif shared_with_me:
            if principal is None or account is None:
                raise HTTPException(401, "authentication required", headers=bearer_challenge())
            ensure_scope(principal, "read:projects")
            organization_ids = select(OrganizationMember.organization_id).where(
                OrganizationMember.account_id == account.id
            )
            admin_organization_ids = allowed_admin_organization_ids(session, account.id, request)
            active_creator_organization_ids = select(OrganizationMember.organization_id).where(
                OrganizationMember.account_id == account.id,
                OrganizationMember.role.in_(["administrator", "publisher", "member"]),
            )
            group_project_ids = (
                select(ProjectGroup.project_id)
                .join(GroupMember, GroupMember.group_id == ProjectGroup.group_id)
                .where(
                    GroupMember.account_id == account.id,
                    GroupMember.status == "accepted",
                )
            )
            organization_condition = Project.organization_id.in_(organization_ids) & or_(
                Project.visibility.in_(["public", "organization"]),
                Project.organization_id.in_(admin_organization_ids),
                (
                    (Project.created_by_id == account.id)
                    & Project.organization_id.in_(active_creator_organization_ids)
                ),
            )
            group_condition = Project.id.in_(group_project_ids)
            condition = (
                organization_condition
                if shared_source == "organizations"
                else group_condition
                if shared_source == "groups"
                else or_(organization_condition, group_condition)
            )
            query, count = query.where(condition), count.where(condition)
        else:
            # Possession of a token must not broaden the public listing by itself.
            query, count = (
                query.where(Project.visibility == "public"),
                count.where(Project.visibility == "public"),
            )
        if featured:
            query, count = (
                query.where(Project.featured.is_(True)),
                count.where(Project.featured.is_(True)),
            )
        if visibility is not None:
            query, count = (
                query.where(Project.visibility == visibility),
                count.where(Project.visibility == visibility),
            )
        if owner and owner.strip():
            owner_ids = select(Account.id).where(Account.username == owner.strip().lower())
            query, count = (
                query.where(Project.owner_id.in_(owner_ids)),
                count.where(Project.owner_id.in_(owner_ids)),
            )
        if q and q.strip():
            escaped = q.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            pattern = f"%{escaped}%"
            search_cond = or_(
                Project.title.ilike(pattern, escape="\\"),
                Project.description.ilike(pattern, escape="\\"),
                Project.slug.ilike(pattern, escape="\\"),
            )
            query, count = query.where(search_cond), count.where(search_cond)
        if sort == "created":
            order_by = (Project.created_at.desc(), Project.id.desc())
        elif sort == "name":
            order_by = (func.lower(Project.title).asc(), Project.id.asc())
        else:
            order_by = (Project.updated_at.desc(), Project.id.desc())
        projects = list(
            session.scalars(
                query.options(*LISTING_EAGER_LOADS).order_by(*order_by).offset(offset).limit(limit)
            ).all()
        )
        access_cache = ctx.preload_project_access(session, account, projects, request=request)
        if account is not None:
            response.headers["Cache-Control"] = "private, no-store"
        return {
            "projects": [
                ctx.project_json(p, session, account, access_cache=access_cache, request=request)
                for p in projects
            ],
            "limit": limit,
            "offset": offset,
            "total": session.scalar(count),
        }

    @router.get("/api/projects/{project_id}", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def get_project(
        project_id: str,
        request: Request,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """Return one project; non-public reads need read:projects."""
        account = principal.account if principal is not None else None
        project = ctx.visible_read(
            session, session.get(Project, project_id), principal, request=request
        )
        response = JSONResponse(
            {"project": ctx.project_json(project, session, account, request=request)}
        )
        if ctx.protected(project) or account is not None:
            response.headers["Cache-Control"] = "private, no-store"
        return response

    @router.get("/api/projects/{project_id}/activity")
    def get_project_activity(
        project_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        """Return the activity log for one of the caller's own projects."""
        project = ctx.owned(
            session, session.get(Project, project_id), principal, request, mutation=False
        )
        activities = session.scalars(
            select(ProjectActivity)
            .where(ProjectActivity.project_id == project.id)
            .order_by(ProjectActivity.created_at.desc())
            .limit(100)
        ).all()
        return {"activity": [activity_json(act) for act in activities]}

    @router.delete("/api/projects/{project_id}/activity", status_code=204)
    def delete_project_activity(
        project_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Clear the activity log of one of the caller's own projects."""
        project = ctx.owned(
            session, session.get(Project, project_id), principal, request, mutation=True
        )
        session.execute(delete(ProjectActivity).where(ProjectActivity.project_id == project.id))
        session.commit()
        return Response(status_code=204)

    @router.patch("/api/projects/{project_id}")
    def patch_project(
        project_id: str,
        body: ProjectPatch,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Patch one of the caller's projects; raising to public needs share:public."""
        account = principal.account
        project = ctx.owned(
            session, session.get(Project, project_id), principal, request, mutation=True
        )
        old_visibility = project.visibility
        updates = body.model_dump(exclude_unset=True)
        final_visibility = updates.get("visibility", project.visibility)
        final_organization_id = updates.get("organization_id", project.organization_id)
        final_group_ids = updates.get("group_ids", ctx.shared_group_ids(session, project.id))
        if final_visibility is None:
            raise HTTPException(422, "visibility must not be null")
        # Existing targets may outlive the creator's membership. They must still
        # be able to remove a stale target or edit unrelated metadata; only a
        # submitted replacement target list requires current membership. Moving
        # the project to another organization re-checks every target, as creating
        # it there would, so groups outside the organization cannot come along.
        organization_changes = final_organization_id != project.organization_id
        group_ids_to_validate = (
            final_group_ids if "group_ids" in updates or organization_changes else []
        )
        ctx.validate_access_targets(
            session,
            account,
            final_visibility,
            final_organization_id,
            group_ids_to_validate or [],
            principal=principal,
            request=request,
            check_public_override=old_visibility != "public" or organization_changes,
        )
        if organization_changes or "organization_id" in updates:
            # The organization owns its projects: only its administrator may move
            # one out, honoring the source organization's IP allowlist and
            # re-authentication policy.
            if organization_changes and project.organization_id:
                require_organization_admin(
                    session, project.organization_id, principal, request, mutation=True
                )
            for _ in range(5):
                # A project leaving an organization returns to its creator, not
                # to whichever administrator moved it.
                candidate_owner_id = (
                    (project.created_by_id or account.id) if project.organization_id else account.id
                )
                # Lock the destination owner/org FOR NO KEY UPDATE BEFORE locking
                # the project row so lock ordering stays consistent with
                # update_content / create_project without blocking FK key-share locks.
                if final_organization_id is not None:
                    session.execute(
                        select(Organization.id)
                        .where(Organization.id == final_organization_id)
                        .with_for_update(key_share=True)
                    )
                else:
                    session.execute(
                        select(Account.id)
                        .where(Account.id == candidate_owner_id)
                        .with_for_update(key_share=True)
                    )
                project = ctx.lock_project_for_move(
                    session,
                    project_id,
                    principal,
                    request,
                    check_authority=False,
                )
                # Recompute visibility and target validation against the locked
                # project state so concurrent transitions cannot bypass
                # share:public or target membership rules.
                old_visibility = project.visibility
                final_visibility = updates.get("visibility", project.visibility)
                final_group_ids = updates.get(
                    "group_ids", ctx.shared_group_ids(session, project.id)
                )
                organization_changes = final_organization_id != project.organization_id
                resolved_owner_id = (
                    (project.created_by_id or account.id) if project.organization_id else account.id
                )
                if (
                    organization_changes
                    and final_organization_id is None
                    and resolved_owner_id != candidate_owner_id
                ):
                    # A concurrent move changed which personal owner would receive
                    # the project; release locks and retry so destination Account is
                    # always locked before Project.
                    session.rollback()
                    project = ctx.owned(
                        session,
                        session.get(Project, project_id),
                        principal,
                        request,
                        mutation=True,
                    )
                    continue
                ctx.validate_access_targets(
                    session,
                    account,
                    final_visibility,
                    final_organization_id,
                    (final_group_ids if "group_ids" in updates or organization_changes else [])
                    or [],
                    principal=principal,
                    request=request,
                    check_public_override=old_visibility != "public" or organization_changes,
                )
                if organization_changes:
                    ctx.require_project_move_authority(session, project, principal, request)
                    enforce_storage_quota(
                        session,
                        account_id=resolved_owner_id,
                        organization_id=final_organization_id,
                        incoming_bytes=project_storage_bytes(session, project.id),
                        user_quota_bytes=ctx.resolved_user_quota,
                        org_quota_bytes=ctx.resolved_org_quota,
                    )
                break
            else:
                raise HTTPException(409, "project changed concurrently; retry")
        if "title" in updates:
            if not updates["title"] or not updates["title"].strip():
                raise HTTPException(422, "title must not be empty")
            project.title = updates["title"].strip()
        if "description" in updates:
            project.description = updates["description"] or ""
        if "visibility" in updates:
            # exclude_unset keeps a field the client sent as an explicit null, so
            # these two need their own guards: null visibility would hit a
            # non-nullable column at commit, and null tags would reach len().
            # Both surfaced as an unhandled 500 rather than a 422.
            if updates["visibility"] is None:
                raise HTTPException(422, "visibility must not be null")
            if updates["visibility"] == "public" and old_visibility != "public":
                # Raising to public is a publication; reducing exposure is not.
                ensure_scope(principal, "share:public")
            project.visibility = updates["visibility"]
            if updates["visibility"] not in {"public", "unlisted"}:
                clear_share_settings(project)
        if "organization_id" in updates and updates["organization_id"] != project.organization_id:
            target_owner_id = (
                (project.created_by_id or account.id) if project.organization_id else account.id
            )
            project.slug = ctx.unique_slug(
                session, target_owner_id, project.slug, updates["organization_id"]
            )
            project.organization_id = updates["organization_id"]
            if not updates["organization_id"] or ctx.legacy_project_owner_required:
                project.owner_id = target_owner_id
            else:
                project.owner_id = None
        if "group_ids" in updates:
            ctx.replace_group_shares(session, project, updates["group_ids"] or [])
        if "delete_protected" in updates:
            # exclude_unset keeps an explicit null, which would hit the
            # non-nullable column at commit; answer 422 instead of a 500.
            if updates["delete_protected"] is None:
                raise HTTPException(422, "deleteProtected must not be null")
            project.delete_protected = updates["delete_protected"]
        if "tags" in updates:
            tags = updates["tags"] or []
            if len(tags) > 20 or any(not tag or len(tag) > 40 for tag in tags):
                raise HTTPException(422, "tags must contain at most 20 non-empty 40-character tags")
            project.tags_json = json.dumps(tags)
        project.updated_at = now()
        if old_visibility != project.visibility:
            log_project_activity(
                session,
                project.id,
                principal.account.id,
                "visibility_change",
                {"before": old_visibility, "after": project.visibility},
            )
        try:
            session.commit()
        except IntegrityError:
            session.rollback()
            raise HTTPException(409, "project slug already exists") from None
        return {"project": ctx.project_json(project, session, account, request=request)}

    @router.put("/api/projects/{project_id}/content", status_code=201)
    def update_content(
        project_id: str,
        body: ContentUpdate,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Write a new version of a project the caller owns or may shared-update."""
        project = ctx.editable(session.get(Project, project_id), principal, session, request)
        parse_content(body.content, ctx.max_project_bytes)
        content_bytes = body.content.encode()
        # Allocated from max(number) and committed *before* the object is
        # written. Deriving it from len(project.versions) let two concurrent
        # updates pick the same number: both wrote the same storage key, the
        # second lost the primary-key race with a 500, and the winner's content
        # had already been overwritten. Reserving the row first means a loser
        # fails before touching storage, and can retry on the next free number.
        # Quota enforcement runs inside each attempt so a rollback releasing the
        # owner row lock re-acquires the lock and re-checks usage on retry.
        for _ in range(5):
            expected_org_id = project.organization_id
            expected_owner_id = project.owner_id or principal.account.id
            enforce_storage_quota(
                session,
                account_id=expected_owner_id,
                organization_id=expected_org_id,
                incoming_bytes=len(content_bytes),
                user_quota_bytes=ctx.resolved_user_quota,
                org_quota_bytes=ctx.resolved_org_quota,
            )
            # Lock and reload the project after locking its quota namespace so
            # concurrent reparenting/transfers cannot move the version into an
            # unchecked namespace; retry if ownership drifted.
            project = ctx.editable(
                session.scalar(
                    select(Project)
                    .where(Project.id == project_id)
                    .with_for_update()
                    .execution_options(populate_existing=True)
                ),
                principal,
                session,
                request,
            )
            if (
                project.organization_id != expected_org_id
                or (project.owner_id or principal.account.id) != expected_owner_id
            ):
                session.rollback()
                project = ctx.editable(
                    session.get(Project, project_id), principal, session, request
                )
                continue
            number = (
                session.scalar(
                    select(func.max(Version.number)).where(Version.project_id == project.id)
                )
                or 0
            ) + 1
            key = f"projects/{project.id}/versions/{number}.json"
            session.add(
                Version(
                    project_id=project.id,
                    number=number,
                    object_key=key,
                    created_at=now(),
                )
            )
            try:
                session.flush()
                break
            except (IntegrityError, OperationalError):
                # See create_project: a SQLite lock is transient and retryable.
                session.rollback()
                project = ctx.editable(
                    session.get(Project, project_id), principal, session, request
                )
        else:
            raise HTTPException(409, "could not allocate a version number; retry")
        current_number = number - 1
        conflict = body.expected_version is not None and body.expected_version != current_number
        ctx.object_storage.put(key, content_bytes, "application/json")
        session.add(
            ProjectVersionUsage(project_id=project.id, number=number, size_bytes=len(content_bytes))
        )
        project.updated_at = now()
        log_project_activity(
            session, project.id, principal.account.id, "version_save", {"version": number}
        )
        session.commit()
        session.refresh(project)
        result = {
            "project": ctx.project_json(project, session, principal.account, request=request),
            "version": number,
        }
        if conflict:
            result["warning"] = (
                f"version conflict: expected {body.expected_version}, "
                f"but version {current_number} was current; update saved as version {number}"
            )
        return result

    @router.delete("/api/projects/{project_id}", status_code=204)
    def delete_project_route(
        project_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Delete one of the caller's projects and its stored objects."""
        project = ctx.owned(
            session, session.get(Project, project_id), principal, request, mutation=True
        )
        if project.delete_protected:
            raise HTTPException(409, DELETE_PROTECTED)
        session.delete(project)
        session.commit()
        ctx.object_storage.delete_project(project_id)

    @router.post("/api/projects/{project_id}/forks", status_code=201)
    def fork_project(
        project_id: str,
        request: Request,
        # Optional so the body may be omitted entirely: "fork this project" with
        # no options is the common call, and every field already has a default.
        # Without this FastAPI treats the body as required and answers 422. The
        # default is None rather than ForkRequest() so the model is not
        # constructed at import time (ruff B008).
        body: ForkRequest | None = None,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Fork a project; forking a protected source or publishing needs extra scopes."""
        source = ctx.visible_read(
            session, session.get(Project, project_id), principal, request=request
        )
        content = ctx.object_storage.get(source.versions[-1].object_key).decode()
        fork_visibility = (body or ForkRequest()).visibility
        if fork_visibility == "public":
            ensure_scope(principal, "share:public")
        # A fork of protected organization content stays inside the organization,
        # so the fork is held to the same roles and public-sharing policy.
        fork_organization_id = (
            source.organization_id
            if source.organization_id and source.visibility not in {"public", "unlisted"}
            else None
        )
        fork = ctx.create_project(
            session,
            principal.account,
            content,
            source.title + ".geolibre.json",
            fork_visibility,
            fork_organization_id,
            commit=False,
            principal=principal,
            request=request,
        )
        # Incremented in SQL rather than read-modify-write in Python, so
        # concurrent forks cannot lose each other's increments. The contract in
        # docs/server-api.md promises this counter rises atomically.
        session.execute(
            update(Project).where(Project.id == source.id).values(fork_count=Project.fork_count + 1)
        )
        log_project_activity(
            session, source.id, principal.account.id, "fork", {"forked_project_id": fork.id}
        )
        session.commit()
        session.refresh(fork)
        return {"project": ctx.project_json(fork, session, principal.account, request=request)}

    @router.get("/api/projects/{project_id}/versions")
    def list_versions(
        project_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        """List a visible project's versions, newest first (needs read:projects)."""
        project = ctx.visible(session, session.get(Project, project_id), principal, request=request)
        ctx.link_gate(session, project, principal, None, request=request)
        body = {
            "versions": [
                {
                    "number": version.number,
                    "createdAt": version.created_at,
                    "url": f"{ctx.base_url}/api/projects/{project.id}/versions/{version.number}",
                }
                for version in reversed(project.versions)
            ]
        }
        response = JSONResponse(body)
        if ctx.protected(project):
            response.headers["Cache-Control"] = "private, no-store"
        return response

    @router.get("/api/projects/{project_id}/versions/{number}", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def get_version(
        project_id: str,
        number: int,
        request: Request,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """Fetch one project version; non-public fetches need read:projects."""
        project = ctx.visible_read(
            session, session.get(Project, project_id), principal, request=request
        )
        version = session.get(Version, (project_id, number))
        if version is None:
            raise HTTPException(404, "project version not found")
        log_project_activity(
            session,
            project.id,
            principal.account.id if principal else None,
            "fetch",
            {"version": number},
        )
        session.commit()
        return ctx.raw_response(project, version, request)

    @router.put("/api/projects/{project_id}/thumbnail", status_code=204)
    async def put_thumbnail(
        project_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Upload a thumbnail image for one of the caller's projects."""
        account_id = principal.account.id
        # End the request-scoped dependency session before streaming or opening
        # threadpool sessions so SQLite read locks are never held across threads.
        await run_in_threadpool(session.close)

        def _verify_project_access() -> str:
            with ctx.sessions() as db:
                account = ctx._require_active_account(db, account_id)
                db_principal = replace(principal, account=account)
                project = ctx.owned(
                    db, db.get(Project, project_id), db_principal, request, mutation=True
                )
                return project.id

        verified_project_id = await run_in_threadpool(_verify_project_access)
        content_type = request.headers.get("content-type", "").split(";")[0]
        if content_type not in IMAGE_TYPES:
            raise HTTPException(422, "thumbnail must be PNG, JPEG, or WebP")
        # Streamed rather than `await request.body()`, which materializes the
        # whole upload before the size is ever checked: an authenticated caller
        # could otherwise push a multi-gigabyte body and exhaust worker memory to
        # earn a 413. Aborting mid-stream caps what is ever held.
        chunks: list[bytes] = []
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > ctx.max_thumbnail_bytes:
                raise HTTPException(
                    413, f"thumbnail exceeds the {ctx.max_thumbnail_bytes} byte limit"
                )
            chunks.append(chunk)
        data = b"".join(chunks)

        def _store_and_commit() -> None:
            # Re-verify ownership under a row lock in a dedicated thread-local
            # session so concurrent uploads serialize cleanly without blocking
            # the asyncio loop or sharing a Session across threads.
            lock_ctx = (
                ctx.sqlite_thumbnail_lock
                if ctx.sqlite_thumbnail_lock is not None
                else nullcontext()
            )
            with lock_ctx, ctx.sessions() as db:
                account = ctx._require_active_account(db, account_id)
                db_principal = replace(principal, account=account)
                project = ctx.owned(
                    db,
                    db.scalar(
                        select(Project)
                        .where(Project.id == verified_project_id)
                        .with_for_update(key_share=True)
                    ),
                    db_principal,
                    request,
                    mutation=True,
                )
                ctx.object_storage.put(f"projects/{project.id}/thumbnail", data, content_type)
                db.execute(
                    update(Project)
                    .where(Project.id == project.id)
                    .values(thumbnail_type=content_type, updated_at=now())
                )
                db.commit()

        await run_in_threadpool(_store_and_commit)

    @router.get("/api/projects/{project_id}/thumbnail", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def get_thumbnail(
        project_id: str,
        request: Request,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        """Fetch a project thumbnail; non-public reads need read:projects."""
        project = ctx.visible_read(
            session, session.get(Project, project_id), principal, request=request
        )
        if not project.thumbnail_type:
            raise HTTPException(404, "thumbnail not found")
        try:
            data = ctx.object_storage.get(f"projects/{project.id}/thumbnail")
        except KeyError:
            raise HTTPException(404, "thumbnail not found")
        cache = "private, no-store" if ctx.protected(project) else "public, max-age=3600"
        return Response(
            data,
            media_type=project.thumbnail_type,
            headers={"Cache-Control": cache, "X-Content-Type-Options": "nosniff"},
        )

    @router.delete("/api/projects/{project_id}/thumbnail", status_code=204)
    def delete_thumbnail(
        project_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Remove a project's thumbnail."""
        project = ctx.owned(
            session, session.get(Project, project_id), principal, request, mutation=True
        )
        ctx.object_storage.delete(f"projects/{project.id}/thumbnail")
        project.thumbnail_type = None
        project.updated_at = now()
        session.commit()

    return router
