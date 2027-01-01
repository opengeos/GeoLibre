"""Organization CRUD, membership, invitation, and organization project routes."""

from __future__ import annotations

import json
import re
import secrets
import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy import delete, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload

from geolibre_server_api.account_lifecycle import (
    record_audit_event,
)
from geolibre_server_api.auth import (
    AuthPrincipal,
    get_session,
    now,
    require_any_scope,
    require_scope,
    token_digest,
)
from geolibre_server_api.auth_models import Account
from geolibre_server_api.org_models import (
    Group,
    GroupMember,
    Organization,
    OrganizationInvitation,
    OrganizationMember,
)
from geolibre_server_api.policy import (
    admin_ip_allowed,
    is_last_active_admin,
    organization_role,
    require_not_break_glass,
    require_organization_admin,
)
from geolibre_server_api.project_models import (
    Project,
    ProjectGroup,
)
from geolibre_server_api.projects import (
    demote_disallowed_public_projects,
)
from geolibre_server_api.routers.context import (
    LISTING_EAGER_LOADS,
    AppContext,
)
from geolibre_server_api.schemas import (
    DELETE_PROTECTED,
    OrganizationCreate,
    OrganizationInvitationCreate,
    OrganizationMemberChange,
    OrganizationSettingsPatch,
)


def build_organizations_router(ctx: AppContext) -> APIRouter:
    router = APIRouter()

    @router.post("/api/organizations", status_code=201)
    def create_organization(
        body: OrganizationCreate,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        slug = body.slug.strip().lower()
        if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{1,98}[a-z0-9])", slug):
            raise HTTPException(
                422,
                "organization slug must be 3-100 lowercase letters, digits, or hyphens",
            )
        if session.scalar(select(Organization.id).where(Organization.slug == slug)):
            raise HTTPException(409, "organization slug already exists")
        ctx.validate_default_visibility(body.public_sharing_policy, body.default_visibility)
        organization = Organization(
            id=str(uuid.uuid4()),
            slug=slug,
            name=body.name.strip(),
            public_sharing_policy=body.public_sharing_policy,
            default_visibility=body.default_visibility,
            categories_json=json.dumps(body.categories),
            created_at=now(),
        )
        session.add(organization)
        session.add(
            OrganizationMember(
                organization_id=organization.id,
                account_id=account.id,
                role="administrator",
                created_at=now(),
            )
        )
        try:
            session.commit()
        except IntegrityError:
            session.rollback()
            raise HTTPException(409, "organization slug already exists") from None
        return {"organization": ctx.organization_json(organization, "administrator")}

    @router.get("/api/organizations/mine")
    def list_my_organizations(
        response: Response,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        rows = session.execute(
            select(Organization, OrganizationMember.role)
            .join(OrganizationMember)
            .where(OrganizationMember.account_id == account.id)
            .order_by(Organization.name)
        ).all()
        response.headers["Cache-Control"] = "private, no-store"
        return {"organizations": [ctx.organization_json(org, role) for org, role in rows]}

    @router.get("/api/organizations/{organization_id}")
    def get_organization(
        organization_id: str,
        response: Response,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        organization = session.get(Organization, organization_id)
        if organization is None:
            raise HTTPException(404, "organization not found")
        role = organization_role(session, organization_id, account.id)
        if role is None:
            raise HTTPException(404, "organization not found")
        response.headers["Cache-Control"] = "private, no-store"
        return {"organization": ctx.organization_json(organization, role)}

    @router.patch("/api/organizations/{organization_id}")
    def patch_organization(
        organization_id: str,
        body: OrganizationSettingsPatch,
        request: Request,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        organization = require_organization_admin(
            session, organization_id, principal, request, mutation=True
        )
        updates = body.model_dump(exclude_unset=True)
        ctx.validate_default_visibility(
            updates.get("public_sharing_policy") or organization.public_sharing_policy,
            updates.get("default_visibility") or organization.default_visibility,
        )
        if updates.get("name") is not None:
            organization.name = updates["name"].strip()
        if updates.get("public_sharing_policy") is not None:
            organization.public_sharing_policy = updates["public_sharing_policy"]
        if updates.get("default_visibility") is not None:
            organization.default_visibility = updates["default_visibility"]
        if updates.get("categories") is not None:
            organization.categories_json = json.dumps(updates["categories"])
        if updates.get("public_sharing_policy") in {"no", "publishers"}:
            demote_disallowed_public_projects(session, organization, account.id)
        record_audit_event(
            session,
            timestamp=ctx.clock_fn(),
            actor_account_id=account.id,
            organization_id=organization.id,
            action="org.settings.update",
            resource_type="organization",
            resource_id=organization.id,
            detail={"fields": sorted(updates.keys())},
        )
        session.commit()
        return {"organization": ctx.organization_json(organization, "administrator")}

    @router.delete("/api/organizations/{organization_id}", status_code=204)
    def delete_organization(
        organization_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "write:projects")),
        session: Session = Depends(get_session),
    ):
        """Delete an organization with its projects, groups, members, and invitations."""
        organization = require_organization_admin(
            session, organization_id, principal, request, mutation=True
        )
        # Everything a project's delete cascades to is loaded up front, so the
        # number of queries does not grow with the number of projects.
        # ``populate_existing`` keeps ``delete_protected`` as read under the row lock,
        # even for a project this session already holds.
        projects = session.scalars(
            select(Project)
            .where(Project.organization_id == organization.id)
            .options(
                selectinload(Project.versions),
                selectinload(Project.group_shares),
                selectinload(Project.transfers),
                selectinload(Project.redirects),
            )
            .with_for_update()
            .execution_options(populate_existing=True)
        ).all()
        if any(project.delete_protected for project in projects):
            raise HTTPException(409, DELETE_PROTECTED)
        project_ids = [project.id for project in projects]
        for project in projects:
            session.delete(project)
        thumbnail_group_ids = ctx.delete_group_rows(
            session,
            list(session.scalars(select(Group.id).where(Group.organization_id == organization.id))),
        )
        session.execute(
            delete(OrganizationInvitation).where(
                OrganizationInvitation.organization_id == organization.id
            )
        )
        session.execute(
            delete(OrganizationMember).where(OrganizationMember.organization_id == organization.id)
        )
        record_audit_event(
            session,
            timestamp=ctx.clock_fn(),
            actor_account_id=principal.account.id,
            organization_id=organization.id,
            action="org.delete",
            resource_type="organization",
            resource_id=organization.id,
            detail={"slug": organization.slug, "projectCount": len(project_ids)},
        )
        session.delete(organization)
        session.commit()
        for project_id in project_ids:
            ctx.object_storage.delete_project(project_id)
        for group_id in thumbnail_group_ids:
            ctx.object_storage.delete(f"groups/{group_id}/thumbnail")

    @router.get("/api/organizations/{organization_id}/members")
    def list_organization_members(
        organization_id: str,
        response: Response,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        if organization_role(session, organization_id, account.id) is None:
            if session.get(Organization, organization_id) is None:
                raise HTTPException(404, "organization not found")
            raise HTTPException(403, "organization membership required")
        members = session.scalars(
            select(OrganizationMember)
            .where(OrganizationMember.organization_id == organization_id)
            .options(selectinload(OrganizationMember.account))
            .order_by(OrganizationMember.created_at)
        ).all()
        response.headers["Cache-Control"] = "private, no-store"
        return {"members": [ctx.member_json(member) for member in members]}

    @router.put("/api/organizations/{organization_id}/members")
    def put_organization_member(
        organization_id: str,
        body: OrganizationMemberChange,
        request: Request,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        require_organization_admin(session, organization_id, principal, request, mutation=True)
        target = session.scalar(select(Account).where(Account.username == body.username))
        if target is None:
            raise HTTPException(404, "user not found")
        member = session.get(OrganizationMember, (organization_id, target.id))
        previous_role = member.role if member is not None else None
        if member is None:
            member = OrganizationMember(
                organization_id=organization_id,
                account_id=target.id,
                role=body.role,
                created_at=now(),
            )
            session.add(member)
        else:
            if member.role == "administrator" and body.role != "administrator":
                if is_last_active_admin(session, organization_id, target.id):
                    raise HTTPException(409, "organization must have an administrator")
                require_not_break_glass(session, organization_id, target.id)
            member.role = body.role
        invitation_target_predicate = OrganizationInvitation.username == target.username
        if target.email:
            invitation_target_predicate = or_(
                invitation_target_predicate,
                OrganizationInvitation.email == target.email.strip().lower(),
            )
        session.execute(
            update(OrganizationInvitation)
            .where(
                OrganizationInvitation.organization_id == organization_id,
                OrganizationInvitation.status == "pending",
                invitation_target_predicate,
            )
            .values(status="revoked", revoked_at=now())
        )
        organization = session.get(Organization, organization_id)
        assert organization is not None
        # A lowered role may no longer publish what the member made public.
        demote_disallowed_public_projects(session, organization, account.id)
        record_audit_event(
            session,
            timestamp=ctx.clock_fn(),
            actor_account_id=account.id,
            organization_id=organization_id,
            action="org.member.upsert" if previous_role is None else "org.member.role_update",
            resource_type="organization_member",
            resource_id=target.id,
            detail={
                "username": target.username,
                "role": body.role,
                "previousRole": previous_role,
            },
        )
        session.commit()
        member.account = target
        return {"member": ctx.member_json(member)}

    @router.delete("/api/organizations/{organization_id}/members/{username}", status_code=204)
    def delete_organization_member(
        organization_id: str,
        username: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        if username == "me":
            if session.get(Organization, organization_id) is None:
                raise HTTPException(404, "organization not found")
            target = account
        else:
            require_organization_admin(session, organization_id, principal, request, mutation=True)
            target = session.scalar(select(Account).where(Account.username == username))
        member = session.get(OrganizationMember, (organization_id, target.id)) if target else None
        if member is None:
            raise HTTPException(404, "organization member not found")
        if is_last_active_admin(session, organization_id, target.id):
            raise HTTPException(409, "organization must have an administrator")
        require_not_break_glass(session, organization_id, target.id)
        removed_role = member.role
        session.delete(member)
        ctx.detach_from_organization_groups(session, organization_id, target, account)
        organization = session.get(Organization, organization_id)
        assert organization is not None
        session.flush()
        # A former member can no longer publish, so their public projects fall
        # back to organization visibility under a restrictive policy.
        demote_disallowed_public_projects(session, organization, account.id)
        record_audit_event(
            session,
            timestamp=ctx.clock_fn(),
            actor_account_id=account.id,
            organization_id=organization_id,
            action="org.member.leave" if username == "me" else "org.member.remove",
            resource_type="organization_member",
            resource_id=target.id,
            detail={"username": target.username, "role": removed_role},
        )
        session.commit()

    @router.post("/api/organizations/{organization_id}/invitations", status_code=201)
    def create_organization_invitation(
        organization_id: str,
        body: OrganizationInvitationCreate,
        request: Request,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        require_organization_admin(session, organization_id, principal, request, mutation=True)
        username, email = ctx.invitation_target(body.username, body.email)
        target = ctx.invitation_account(session, username, email)
        if username and target is None:
            raise HTTPException(404, "user not found")
        if target and session.get(OrganizationMember, (organization_id, target.id)):
            raise HTTPException(409, "user is already an organization member")
        target_predicate = (
            OrganizationInvitation.username == username
            if username
            else OrganizationInvitation.email == email
        )
        if session.scalar(
            select(OrganizationInvitation.id).where(
                OrganizationInvitation.organization_id == organization_id,
                OrganizationInvitation.status == "pending",
                target_predicate,
            )
        ):
            raise HTTPException(409, "invitation already pending")
        raw_token = secrets.token_urlsafe(32)
        invitation = OrganizationInvitation(
            id=str(uuid.uuid4()),
            organization_id=organization_id,
            invited_by_id=account.id,
            username=username,
            email=email,
            role=body.role,
            status="pending",
            token_digest=token_digest(raw_token),
            created_at=now(),
        )
        session.add(invitation)
        record_audit_event(
            session,
            timestamp=ctx.clock_fn(),
            actor_account_id=account.id,
            organization_id=organization_id,
            action="org.invitation.create",
            resource_type="organization_invitation",
            resource_id=invitation.id,
            detail={"role": body.role, "targetType": "username" if username else "email"},
        )
        session.commit()
        return {"invitation": ctx.invitation_json(invitation, raw_token)}

    @router.get("/api/organizations/{organization_id}/invitations")
    def list_organization_invitations(
        organization_id: str,
        response: Response,
        request: Request,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "read:projects")),
        session: Session = Depends(get_session),
    ):
        require_organization_admin(session, organization_id, principal, request, mutation=False)
        invitations = session.scalars(
            select(OrganizationInvitation)
            .where(OrganizationInvitation.organization_id == organization_id)
            .order_by(OrganizationInvitation.created_at)
        ).all()
        response.headers["Cache-Control"] = "private, no-store"
        return {"invitations": [ctx.invitation_json(item) for item in invitations]}

    @router.delete(
        "/api/organizations/{organization_id}/invitations/{invitation_id}",
        status_code=204,
    )
    def revoke_organization_invitation(
        organization_id: str,
        invitation_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "write:projects")),
        session: Session = Depends(get_session),
    ):
        require_organization_admin(session, organization_id, principal, request, mutation=True)
        invitation = session.get(OrganizationInvitation, invitation_id)
        if (
            invitation is None
            or invitation.organization_id != organization_id
            or invitation.status != "pending"
        ):
            raise HTTPException(404, "invitation not found")
        revoked = session.execute(
            update(OrganizationInvitation)
            .where(
                OrganizationInvitation.id == invitation.id,
                OrganizationInvitation.organization_id == organization_id,
                OrganizationInvitation.status == "pending",
            )
            .values(status="revoked", revoked_at=now())
        )
        if revoked.rowcount != 1:
            session.rollback()
            raise HTTPException(404, "invitation not found")
        record_audit_event(
            session,
            timestamp=ctx.clock_fn(),
            actor_account_id=principal.account.id,
            organization_id=organization_id,
            action="org.invitation.revoke",
            resource_type="organization_invitation",
            resource_id=invitation.id,
        )
        session.commit()

    @router.post("/api/organizations/invitations/{token}/accept", status_code=204)
    def accept_organization_invitation(
        token: str,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        invitation = session.scalar(
            select(OrganizationInvitation).where(
                OrganizationInvitation.token_digest == token_digest(token),
                OrganizationInvitation.status == "pending",
            )
        )
        if invitation is None:
            raise HTTPException(404, "invitation not found")
        if not ctx.invitation_belongs_to(session, invitation, account):
            raise HTTPException(403, "invitation belongs to another user")
        if session.get(OrganizationMember, (invitation.organization_id, account.id)):
            raise HTTPException(409, "user is already an organization member")
        claimed = session.execute(
            update(OrganizationInvitation)
            .where(
                OrganizationInvitation.id == invitation.id,
                OrganizationInvitation.status == "pending",
            )
            .values(status="accepted", accepted_at=now())
        )
        if claimed.rowcount != 1:
            session.rollback()
            raise HTTPException(409, "invitation is no longer pending")
        session.add(
            OrganizationMember(
                organization_id=invitation.organization_id,
                account_id=account.id,
                role=invitation.role,
                created_at=now(),
            )
        )
        try:
            session.commit()
        except IntegrityError:
            session.rollback()
            raise HTTPException(409, "user is already an organization member") from None

    @router.get("/api/organizations/{organization_id}/projects")
    def list_organization_projects(
        organization_id: str,
        request: Request,
        response: Response,
        limit: Annotated[int, Query(ge=1, le=100)] = 24,
        offset: Annotated[int, Query(ge=0)] = 0,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        role = organization_role(session, organization_id, account.id)
        if role is None:
            if session.get(Organization, organization_id) is None:
                raise HTTPException(404, "organization not found")
            raise HTTPException(403, "organization membership required")
        query = select(Project).where(Project.organization_id == organization_id)
        effective_admin = role == "administrator" and admin_ip_allowed(
            session, organization_id, request
        )
        if not effective_admin:
            group_ids = (
                select(ProjectGroup.project_id)
                .join(GroupMember, GroupMember.group_id == ProjectGroup.group_id)
                .where(
                    GroupMember.account_id == account.id,
                    GroupMember.status == "accepted",
                )
            )
            query = query.where(
                or_(
                    Project.visibility.in_(["public", "organization"]),
                    Project.id.in_(group_ids),
                    (
                        (Project.created_by_id == account.id)
                        & (role in {"administrator", "publisher", "member"})
                    ),
                )
            )
        projects = session.scalars(
            query.options(*LISTING_EAGER_LOADS)
            .order_by(Project.updated_at.desc())
            .offset(offset)
            .limit(limit)
        ).all()
        access_cache = ctx.preload_project_access(session, account, list(projects), request=request)
        response.headers["Cache-Control"] = "private, no-store"
        return {
            "projects": [
                ctx.project_json(
                    project, session, account, access_cache=access_cache, request=request
                )
                for project in projects
            ]
        }

    return router
