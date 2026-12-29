"""Group CRUD, membership, invitation, join-request, project moderation, and thumbnail routes."""

from __future__ import annotations

import secrets
import uuid
from contextlib import nullcontext
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy import or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload
from starlette.concurrency import run_in_threadpool

from geolibre_server_api.auth import (
    AuthPrincipal,
    ensure_scope,
    get_session,
    now,
    optional_principal,
    require_scope,
    token_digest,
)
from geolibre_server_api.auth_models import Account
from geolibre_server_api.org_models import (
    Group,
    GroupInvitation,
    GroupMember,
    Organization,
)
from geolibre_server_api.policy import (
    organization_role,
    require_organization_admin,
)
from geolibre_server_api.project_models import (
    Project,
    ProjectGroup,
)
from geolibre_server_api.routers.context import (
    IMAGE_TYPES,
    LISTING_EAGER_LOADS,
    OPTIONAL_AUTH_OPENAPI,
    AppContext,
)
from geolibre_server_api.schemas import (
    GroupCreate,
    GroupInvitationCreate,
    GroupMemberChange,
    GroupSettingsPatch,
    JoinRequestDecision,
)


def build_groups_router(ctx: AppContext) -> APIRouter:
    router = APIRouter()

    @router.post("/api/groups", status_code=201)
    def create_group(
        body: GroupCreate,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        if body.organization_id:
            role = organization_role(session, body.organization_id, account.id)
            if session.get(Organization, body.organization_id) is None:
                raise HTTPException(404, "organization not found")
            if role not in {"administrator", "publisher", "member"}:
                raise HTTPException(403, "organization membership required")
        group = Group(
            id=str(uuid.uuid4()),
            organization_id=body.organization_id,
            owner_id=account.id,
            name=body.name.strip(),
            description=body.description,
            join_policy=body.join_policy,
            shared_update=body.shared_update,
            created_at=now(),
        )
        session.add(group)
        member = GroupMember(
            group_id=group.id,
            account_id=account.id,
            role="owner",
            status="accepted",
            created_at=now(),
        )
        session.add(member)
        session.commit()
        return {"group": ctx.group_json(group, member)}

    @router.get("/api/groups/mine")
    def list_my_groups(
        response: Response,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        rows = session.execute(
            select(Group, GroupMember)
            .join(GroupMember)
            .where(GroupMember.account_id == account.id, GroupMember.status == "accepted")
            .order_by(Group.name)
        ).all()
        response.headers["Cache-Control"] = "private, no-store"
        return {"groups": [ctx.group_json(group, member) for group, member in rows]}

    @router.get("/api/groups/{group_id}")
    def get_group(
        group_id: str,
        request: Request,
        response: Response,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        group = ctx.require_group(session, group_id)
        member = ctx.group_membership(session, group_id, account.id)
        if member is None:
            org_role = (
                organization_role(session, group.organization_id, account.id)
                if group.organization_id is not None
                else None
            )
            member_visible = group.join_policy in {"open", "request"} and (
                group.organization_id is None or org_role is not None
            )
            if not member_visible:
                if group.organization_id is not None and org_role == "administrator":
                    require_organization_admin(
                        session, group.organization_id, principal, request, mutation=False
                    )
                else:
                    raise HTTPException(404, "group not found")
        response.headers["Cache-Control"] = "private, no-store"
        return {"group": ctx.group_json(group, member)}

    @router.patch("/api/groups/{group_id}")
    def patch_group(
        group_id: str,
        body: GroupSettingsPatch,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        group = ctx.require_group_manager(session, group_id, account)
        updates = body.model_dump(exclude_unset=True)
        if updates.get("name") is not None:
            group.name = updates["name"].strip()
        if updates.get("description") is not None:
            group.description = updates["description"]
        if updates.get("join_policy") is not None:
            group.join_policy = updates["join_policy"]
        session.commit()
        return {"group": ctx.group_json(group, ctx.group_membership(session, group_id, account.id))}

    @router.delete("/api/groups/{group_id}", status_code=204)
    def delete_group(
        group_id: str,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Delete a group (owner only); shared projects survive without the group target."""
        ctx.require_group_owner(session, group_id, principal.account)
        thumbnail_group_ids = ctx.delete_group_rows(session, [group_id])
        session.commit()
        for thumbnail_group_id in thumbnail_group_ids:
            ctx.object_storage.delete(f"groups/{thumbnail_group_id}/thumbnail")

    @router.get("/api/groups/{group_id}/members")
    def list_group_members(
        group_id: str,
        response: Response,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        if ctx.group_membership(session, group_id, account.id) is None:
            ctx.require_group(session, group_id)
            raise HTTPException(403, "group membership required")
        membership = ctx.group_membership(session, group_id, account.id)
        query = select(GroupMember).where(GroupMember.group_id == group_id)
        if membership is None or membership.role not in {"owner", "manager"}:
            query = query.where(GroupMember.status == "accepted")
        members = session.scalars(
            query.options(selectinload(GroupMember.account)).order_by(GroupMember.created_at)
        ).all()
        response.headers["Cache-Control"] = "private, no-store"
        return {"members": [ctx.member_json(member) for member in members]}

    @router.put("/api/groups/{group_id}/members")
    def put_group_member(
        group_id: str,
        body: GroupMemberChange,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        group = ctx.require_group_manager(session, group_id, account)
        actor = ctx.group_membership(session, group_id, account.id)
        target = session.scalar(select(Account).where(Account.username == body.username))
        if target is None:
            raise HTTPException(404, "user not found")
        ctx.require_group_organization_member(session, group, target.id)
        member = session.get(GroupMember, (group_id, target.id))
        if target.id == group.owner_id and body.role != "owner":
            raise HTTPException(409, "transfer group ownership before changing the owner role")
        if body.role == "owner":
            if actor is None or actor.role != "owner":
                raise HTTPException(403, "only the group owner can transfer ownership")
            # PostgreSQL serializes competing transfers on the group row. SQLite
            # ignores FOR UPDATE but serializes writers and the partial unique
            # index below still enforces the final invariant.
            group = session.scalar(select(Group).where(Group.id == group_id).with_for_update())
            assert group is not None
            session.execute(
                update(GroupMember)
                .where(
                    GroupMember.group_id == group_id,
                    GroupMember.role == "owner",
                    GroupMember.account_id != target.id,
                )
                .values(role="manager")
            )
            group.owner_id = target.id
        elif actor is None or (
            actor.role != "owner"
            and (body.role == "manager" or (member and member.role in {"owner", "manager"}))
        ):
            raise HTTPException(403, "only the group owner can manage managers")
        if member is None:
            member = GroupMember(
                group_id=group_id,
                account_id=target.id,
                role=body.role,
                status="accepted",
                created_at=now(),
            )
            session.add(member)
        else:
            member.role = body.role
            member.status = "accepted"
        invitation_target_predicate = GroupInvitation.username == target.username
        if target.email:
            invitation_target_predicate = or_(
                invitation_target_predicate,
                GroupInvitation.email == target.email.strip().lower(),
            )
        session.execute(
            update(GroupInvitation)
            .where(
                GroupInvitation.group_id == group_id,
                GroupInvitation.status == "pending",
                invitation_target_predicate,
            )
            .values(status="revoked", revoked_at=now())
        )
        session.commit()
        member.account = target
        return {"member": ctx.member_json(member)}

    @router.delete("/api/groups/{group_id}/members/{username}", status_code=204)
    def delete_group_member(
        group_id: str,
        username: str,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        ctx.require_group(session, group_id)
        actor = ctx.group_membership(session, group_id, account.id)
        leaving = username == "me"
        if leaving:
            target = account
        else:
            if actor is None or actor.role not in {"owner", "manager"}:
                raise HTTPException(403, "group manager permission required")
            target = session.scalar(select(Account).where(Account.username == username))
        member = session.get(GroupMember, (group_id, target.id)) if target else None
        if member is None:
            raise HTTPException(404, "group member not found")
        if member.role == "owner":
            raise HTTPException(409, "transfer group ownership before removing the owner")
        if not leaving and (actor is None or (actor.role != "owner" and member.role == "manager")):
            raise HTTPException(403, "only the group owner can remove a manager")
        session.delete(member)
        session.commit()

    @router.post("/api/groups/{group_id}/invitations", status_code=201)
    def create_group_invitation(
        group_id: str,
        body: GroupInvitationCreate,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        group = ctx.require_group_manager(session, group_id, account)
        actor = ctx.group_membership(session, group_id, account.id)
        username, email = ctx.invitation_target(body.username, body.email)
        if body.role == "owner":
            raise HTTPException(422, "ownership must be transferred through the member route")
        if body.role == "manager" and actor and actor.role != "owner":
            raise HTTPException(403, "only the group owner can invite a manager")
        target = ctx.invitation_account(session, username, email)
        if username and target is None:
            raise HTTPException(404, "user not found")
        if target:
            ctx.require_group_organization_member(session, group, target.id)
        if target and ctx.group_membership(session, group_id, target.id):
            raise HTTPException(409, "user is already a group member")
        target_predicate = (
            GroupInvitation.username == username if username else GroupInvitation.email == email
        )
        existing = session.scalar(
            select(GroupInvitation.id).where(
                GroupInvitation.group_id == group_id,
                GroupInvitation.status == "pending",
                target_predicate,
            )
        )
        if existing:
            raise HTTPException(409, "invitation already pending")
        raw_token = secrets.token_urlsafe(32)
        invitation = GroupInvitation(
            id=str(uuid.uuid4()),
            group_id=group.id,
            invited_by_id=account.id,
            username=username,
            email=email,
            role=body.role,
            status="pending",
            token_digest=token_digest(raw_token),
            created_at=now(),
        )
        session.add(invitation)
        session.commit()
        return {"invitation": ctx.invitation_json(invitation, raw_token)}

    @router.get("/api/groups/{group_id}/invitations")
    def list_group_invitations(
        group_id: str,
        response: Response,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        ctx.require_group_manager(session, group_id, account)
        invitations = session.scalars(
            select(GroupInvitation)
            .where(GroupInvitation.group_id == group_id)
            .order_by(GroupInvitation.created_at)
        ).all()
        response.headers["Cache-Control"] = "private, no-store"
        return {"invitations": [ctx.invitation_json(item) for item in invitations]}

    @router.delete("/api/groups/{group_id}/invitations/{invitation_id}", status_code=204)
    def revoke_group_invitation(
        group_id: str,
        invitation_id: str,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        ctx.require_group_manager(session, group_id, account)
        invitation = session.get(GroupInvitation, invitation_id)
        if invitation is None or invitation.group_id != group_id or invitation.status != "pending":
            raise HTTPException(404, "invitation not found")
        revoked = session.execute(
            update(GroupInvitation)
            .where(
                GroupInvitation.id == invitation.id,
                GroupInvitation.group_id == group_id,
                GroupInvitation.status == "pending",
            )
            .values(status="revoked", revoked_at=now())
        )
        if revoked.rowcount != 1:
            session.rollback()
            raise HTTPException(404, "invitation not found")
        session.commit()

    @router.post("/api/groups/invitations/{token}/accept", status_code=204)
    def accept_group_invitation(
        token: str,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        invitation = session.scalar(
            select(GroupInvitation).where(
                GroupInvitation.token_digest == token_digest(token),
                GroupInvitation.status == "pending",
            )
        )
        if invitation is None:
            raise HTTPException(404, "invitation not found")
        if not ctx.invitation_belongs_to(session, invitation, account):
            raise HTTPException(403, "invitation belongs to another user")
        ctx.require_group_organization_member(
            session, ctx.require_group(session, invitation.group_id), account.id
        )
        member = session.get(GroupMember, (invitation.group_id, account.id))
        if member is not None and member.status == "accepted":
            raise HTTPException(409, "user is already a group member")
        claimed = session.execute(
            update(GroupInvitation)
            .where(
                GroupInvitation.id == invitation.id,
                GroupInvitation.status == "pending",
            )
            .values(status="accepted", accepted_at=now())
        )
        if claimed.rowcount != 1:
            session.rollback()
            raise HTTPException(409, "invitation is no longer pending")
        if member is None:
            session.add(
                GroupMember(
                    group_id=invitation.group_id,
                    account_id=account.id,
                    role=invitation.role,
                    status="accepted",
                    created_at=now(),
                )
            )
        else:
            member.role = invitation.role
            member.status = "accepted"
        try:
            session.commit()
        except IntegrityError:
            session.rollback()
            raise HTTPException(409, "already a group member") from None

    @router.post("/api/groups/{group_id}/join", status_code=204)
    def join_group(
        group_id: str,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        group = ctx.require_group(session, group_id)
        ctx.require_group_organization_member(session, group, account.id)
        existing = session.get(GroupMember, (group_id, account.id))
        if existing and existing.status == "accepted":
            raise HTTPException(409, "already a group member")
        if group.join_policy == "invite":
            raise HTTPException(403, "group is invitation-only")
        status = "accepted" if group.join_policy == "open" else "pending"
        if existing is None:
            session.add(
                GroupMember(
                    group_id=group_id,
                    account_id=account.id,
                    role="member",
                    status=status,
                    created_at=now(),
                )
            )
        elif existing.status == "pending":
            raise HTTPException(409, "join request already pending")
        else:
            existing.status = status
            existing.role = "member"
        try:
            session.commit()
        except IntegrityError:
            session.rollback()
            raise HTTPException(409, "already a group member") from None

    @router.post("/api/groups/{group_id}/members/{username}/decide", status_code=204)
    def decide_group_join_request(
        group_id: str,
        username: str,
        body: JoinRequestDecision,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        group = ctx.require_group_manager(session, group_id, account)
        target = session.scalar(select(Account).where(Account.username == username))
        member = session.get(GroupMember, (group_id, target.id)) if target else None
        if member is None or member.status != "pending":
            raise HTTPException(404, "join request not found")
        if body.decision == "accept":
            ctx.require_group_organization_member(session, group, target.id)
            member.status = "accepted"
        else:
            session.delete(member)
        session.commit()

    @router.get("/api/groups/{group_id}/projects")
    def list_group_projects(
        group_id: str,
        request: Request,
        response: Response,
        limit: Annotated[int, Query(ge=1, le=100)] = 24,
        offset: Annotated[int, Query(ge=0)] = 0,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        if ctx.group_membership(session, group_id, account.id) is None:
            ctx.require_group(session, group_id)
            raise HTTPException(403, "group membership required")
        projects = session.scalars(
            select(Project)
            .join(ProjectGroup)
            .where(ProjectGroup.group_id == group_id)
            .options(*LISTING_EAGER_LOADS)
            .order_by(Project.updated_at.desc())
            .limit(limit)
            .offset(offset)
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

    @router.delete("/api/groups/{group_id}/projects/{project_id}", status_code=204)
    def moderate_group_project(
        group_id: str,
        project_id: str,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        ctx.require_group_manager(session, group_id, account)
        share = session.get(ProjectGroup, (project_id, group_id))
        if share is None:
            raise HTTPException(404, "group project not found")
        session.delete(share)
        session.commit()

    @router.put("/api/groups/{group_id}/thumbnail", status_code=204)
    async def put_group_thumbnail(
        group_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account_id = principal.account.id
        # End the request-scoped dependency session before streaming or opening
        # threadpool sessions so SQLite read locks are never held across threads.
        await run_in_threadpool(session.close)

        def _verify_group_access() -> str:
            with ctx.sessions() as db:
                account = ctx._require_active_account(db, account_id)
                group = ctx.require_group_manager(db, group_id, account)
                return group.id

        verified_group_id = await run_in_threadpool(_verify_group_access)
        content_type = request.headers.get("content-type", "").split(";")[0]
        if content_type not in IMAGE_TYPES:
            raise HTTPException(422, "thumbnail must be PNG, JPEG, or WebP")
        data = bytearray()
        async for chunk in request.stream():
            data.extend(chunk)
            if len(data) > ctx.max_thumbnail_bytes:
                raise HTTPException(
                    413, f"thumbnail exceeds the {ctx.max_thumbnail_bytes} byte limit"
                )
        payload = bytes(data)

        def _store_and_commit() -> None:
            # Re-verify permissions under a row lock in a dedicated thread-local
            # session so concurrent uploads serialize cleanly without blocking
            # the asyncio loop or sharing a Session across threads.
            lock_ctx = (
                ctx.sqlite_thumbnail_lock
                if ctx.sqlite_thumbnail_lock is not None
                else nullcontext()
            )
            with lock_ctx, ctx.sessions() as db:
                account = ctx._require_active_account(db, account_id)
                group = db.scalar(
                    select(Group)
                    .where(Group.id == verified_group_id)
                    .with_for_update(key_share=True)
                )
                if group is None:
                    raise HTTPException(404, "group not found")
                membership = ctx.group_membership(db, group.id, account.id)
                if membership is None or membership.role not in {"owner", "manager"}:
                    raise HTTPException(403, "group manager permission required")
                ctx.object_storage.put(f"groups/{group.id}/thumbnail", payload, content_type)
                db.execute(
                    update(Group).where(Group.id == group.id).values(thumbnail_type=content_type)
                )
                db.commit()

        await run_in_threadpool(_store_and_commit)

    @router.get("/api/groups/{group_id}/thumbnail", openapi_extra=OPTIONAL_AUTH_OPENAPI)
    def get_group_thumbnail(
        group_id: str,
        request: Request,
        principal: AuthPrincipal | None = Depends(optional_principal),
        session: Session = Depends(get_session),
    ):
        account = principal.account if principal is not None else None
        group = ctx.require_group(session, group_id)
        confined = group.join_policy != "open" or group.organization_id is not None
        if confined:
            if account is None:
                raise HTTPException(404, "thumbnail not found")
            if ctx.group_membership(session, group_id, account.id) is None:
                org_role = (
                    organization_role(session, group.organization_id, account.id)
                    if group.organization_id is not None
                    else None
                )
                member_visible = (
                    group.organization_id is not None
                    and group.join_policy in {"open", "request"}
                    and org_role is not None
                )
                if not member_visible:
                    if (
                        group.organization_id is not None
                        and org_role == "administrator"
                        and principal is not None
                    ):
                        require_organization_admin(
                            session, group.organization_id, principal, request, mutation=False
                        )
                    else:
                        raise HTTPException(404, "thumbnail not found")
            # A confined group's thumbnail is member-only data, like a private
            # project's: reading it needs the read scope.
            assert principal is not None
            ensure_scope(principal, "read:projects")
        if not group.thumbnail_type:
            raise HTTPException(404, "thumbnail not found")
        try:
            data = ctx.object_storage.get(f"groups/{group.id}/thumbnail")
        except KeyError:
            raise HTTPException(404, "thumbnail not found")
        cache = "private, no-store" if confined else "public, max-age=3600"
        return Response(
            data,
            media_type=group.thumbnail_type,
            headers={"Cache-Control": cache, "X-Content-Type-Options": "nosniff"},
        )

    @router.delete("/api/groups/{group_id}/thumbnail", status_code=204)
    def delete_group_thumbnail(
        group_id: str,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        group = ctx.require_group_manager(session, group_id, account)
        ctx.object_storage.delete(f"groups/{group.id}/thumbnail")
        group.thumbnail_type = None
        session.commit()

    return router
