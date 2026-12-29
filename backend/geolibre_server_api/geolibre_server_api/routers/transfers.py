"""Project ownership transfer routes."""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from geolibre_server_api.account_lifecycle import (
    enforce_storage_quota,
    project_storage_bytes,
)
from geolibre_server_api.auth import (
    AuthPrincipal,
    get_session,
    now,
    require_scope,
)
from geolibre_server_api.auth_models import Account
from geolibre_server_api.org_models import (
    Organization,
)
from geolibre_server_api.policy import (
    require_organization_admin,
)
from geolibre_server_api.project_models import (
    Project,
    ProjectTransfer,
)
from geolibre_server_api.routers.context import (
    TRANSFER_EAGER_LOADS,
    AppContext,
)
from geolibre_server_api.schemas import (
    TRANSFER_INVALID,
    TRANSFER_PENDING,
    TRANSFER_SLUG_CONFLICT,
    ProjectTransferAccept,
    ProjectTransferCreate,
)
from geolibre_server_api.storage import slugify


def build_transfers_router(ctx: AppContext) -> APIRouter:
    router = APIRouter()

    @router.post("/api/projects/{project_id}/transfers", status_code=201)
    def create_project_transfer(
        project_id: str,
        body: ProjectTransferCreate,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Transfer a project to a user (pending their accept) or an administered org.

        A user target stays pending until they accept, so the project keeps its
        current address and owner in the meantime. An organization target is
        applied immediately: the initiator already administers the recipient.
        """
        account = principal.account
        project = ctx.owned(
            session, session.get(Project, project_id), principal, request, mutation=True
        )
        ctx.require_project_move_authority(session, project, principal, request)
        if (body.username is None) == (body.organization_id is None):
            raise HTTPException(422, "provide exactly one of username or organizationId")
        timestamp = now()

        if body.username is not None:
            # Serialize offers and immediate organization moves on the same project.
            project = ctx.lock_project_for_move(
                session,
                project_id,
                principal,
                request,
                reject_pending_transfer=True,
            )
            slug = slugify(body.slug) if body.slug else project.slug
            target = session.scalar(
                select(Account).where(Account.username == body.username.strip().lower())
            )
            if target is None:
                raise HTTPException(404, "user not found")
            if project.organization_id is None and project.owner_id == target.id:
                raise HTTPException(422, "project already belongs to that owner")
            if ctx.path_reserved(session, target.id, None, slug, project.id):
                raise HTTPException(409, TRANSFER_SLUG_CONFLICT)
            transfer = ProjectTransfer(
                id=str(uuid.uuid4()),
                project_id=project.id,
                from_account_id=account.id,
                to_account_id=target.id,
                slug=slug,
                status="pending",
                created_at=timestamp,
            )
            session.add(transfer)
            try:
                session.commit()
            except IntegrityError:
                session.rollback()
                if session.scalar(
                    select(ProjectTransfer.id).where(
                        ProjectTransfer.project_id == project_id,
                        ProjectTransfer.status == "pending",
                    )
                ):
                    raise HTTPException(409, TRANSFER_PENDING) from None
                raise HTTPException(409, TRANSFER_INVALID) from None
            return {
                "transfer": ctx.transfer_json(transfer),
                "project": ctx.project_json(project, session, account, request=request),
            }

        organization = require_organization_admin(
            session, body.organization_id, principal, request, mutation=True
        )
        # Lock and reload destination organization FOR NO KEY UPDATE BEFORE
        # locking the project row so lock ordering matches update_content /
        # create_project and apply_transfer sees the latest sharing policy.
        organization = session.scalar(
            select(Organization)
            .where(Organization.id == organization.id)
            .with_for_update(key_share=True)
            .execution_options(populate_existing=True)
        )
        if organization is None:
            raise HTTPException(404, "organization not found")
        project = ctx.lock_project_for_move(
            session,
            project_id,
            principal,
            request,
            reject_pending_transfer=True,
        )
        slug = slugify(body.slug) if body.slug else project.slug
        if project.organization_id == organization.id:
            raise HTTPException(422, "project already belongs to that owner")
        if ctx.path_reserved(session, None, organization.id, slug, project.id):
            raise HTTPException(409, TRANSFER_SLUG_CONFLICT)
        enforce_storage_quota(
            session,
            account_id=account.id,
            organization_id=organization.id,
            incoming_bytes=project_storage_bytes(session, project.id),
            user_quota_bytes=ctx.resolved_user_quota,
            org_quota_bytes=ctx.resolved_org_quota,
        )
        ctx.apply_transfer(
            session,
            project,
            account,
            to_account=None,
            to_organization=organization,
            slug=slug,
        )
        transfer = ProjectTransfer(
            id=str(uuid.uuid4()),
            project_id=project.id,
            from_account_id=account.id,
            to_organization_id=organization.id,
            slug=slug,
            status="accepted",
            created_at=timestamp,
            resolved_at=timestamp,
        )
        session.add(transfer)
        try:
            session.commit()
        except IntegrityError:
            session.rollback()
            raise HTTPException(409, TRANSFER_SLUG_CONFLICT) from None
        session.refresh(project)
        return {
            "transfer": ctx.transfer_json(transfer),
            "project": ctx.project_json(project, session, account, request=request),
        }

    @router.get("/api/transfers/incoming")
    def list_incoming_transfers(
        response: Response,
        limit: Annotated[int, Query(ge=1, le=100)] = 100,
        offset: Annotated[int, Query(ge=0)] = 0,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        """List transfers offered to the caller that are still pending."""
        where_clauses = (
            ProjectTransfer.to_account_id == principal.account.id,
            ProjectTransfer.status == "pending",
        )
        total = (
            session.scalar(select(func.count()).select_from(ProjectTransfer).where(*where_clauses))
            or 0
        )
        transfers = session.scalars(
            select(ProjectTransfer)
            .options(*TRANSFER_EAGER_LOADS)
            .where(*where_clauses)
            .order_by(ProjectTransfer.created_at.desc(), ProjectTransfer.id.desc())
            .offset(offset)
            .limit(limit)
        ).all()
        response.headers["Cache-Control"] = "private, no-store"
        return {
            "transfers": [ctx.transfer_json(item) for item in transfers],
            "limit": limit,
            "offset": offset,
            "total": total,
        }

    @router.get("/api/transfers/outgoing")
    def list_outgoing_transfers(
        response: Response,
        limit: Annotated[int, Query(ge=1, le=100)] = 100,
        offset: Annotated[int, Query(ge=0)] = 0,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        """List the caller's transfers that are still pending acceptance."""
        where_clauses = (
            ProjectTransfer.from_account_id == principal.account.id,
            ProjectTransfer.status == "pending",
        )
        total = (
            session.scalar(select(func.count()).select_from(ProjectTransfer).where(*where_clauses))
            or 0
        )
        transfers = session.scalars(
            select(ProjectTransfer)
            .options(*TRANSFER_EAGER_LOADS)
            .where(*where_clauses)
            .order_by(ProjectTransfer.created_at.desc(), ProjectTransfer.id.desc())
            .offset(offset)
            .limit(limit)
        ).all()
        response.headers["Cache-Control"] = "private, no-store"
        return {
            "transfers": [ctx.transfer_json(item) for item in transfers],
            "limit": limit,
            "offset": offset,
            "total": total,
        }

    @router.post("/api/transfers/{transfer_id}/accept")
    def accept_project_transfer(
        transfer_id: str,
        request: Request,
        # Optional so the body may be omitted: accepting with the proposed slug
        # is the common call. Same idiom as fork_project.
        body: ProjectTransferAccept | None = None,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Accept a pending transfer; the project moves to the caller's namespace."""
        account = principal.account
        transfer = session.scalar(
            select(ProjectTransfer).where(
                ProjectTransfer.id == transfer_id,
                ProjectTransfer.status == "pending",
                ProjectTransfer.to_account_id == account.id,
            )
        )
        if transfer is None:
            raise HTTPException(404, "transfer not found")
        # Lock destination account FOR NO KEY UPDATE BEFORE locking the project
        # row so lock ordering matches update_content / create_project without
        # conflicting with FK FOR KEY SHARE locks on reciprocal transfers.
        session.execute(
            select(Account.id).where(Account.id == account.id).with_for_update(key_share=True)
        )
        # Lock the same project row as transfer creation before rechecking
        # authority; a concurrent organization move cannot overtake acceptance.
        project = session.scalar(
            select(Project).where(Project.id == transfer.project_id).with_for_update()
        )
        if project is None:
            raise HTTPException(409, TRANSFER_INVALID)
        # The initiator may have lost the right to hand the project over (left
        # the organization, say) since offering it. Void the offer rather than
        # completing a transfer they can no longer authorize.
        if transfer.from_account is None or not ctx.can_transfer_project(
            session, project, transfer.from_account
        ):
            if ctx.resolve_pending_transfer(session, transfer.id, "cancelled"):
                session.commit()
            raise HTTPException(409, TRANSFER_INVALID)
        slug = slugify(body.slug) if body and body.slug else transfer.slug
        if ctx.path_reserved(session, account.id, None, slug, project.id):
            raise HTTPException(409, TRANSFER_SLUG_CONFLICT)
        enforce_storage_quota(
            session,
            account_id=account.id,
            organization_id=None,
            incoming_bytes=project_storage_bytes(session, project.id),
            user_quota_bytes=ctx.resolved_user_quota,
            org_quota_bytes=ctx.resolved_org_quota,
        )
        if not ctx.resolve_pending_transfer(session, transfer.id, "accepted"):
            raise HTTPException(409, TRANSFER_INVALID)
        ctx.apply_transfer(
            session,
            project,
            account,
            to_account=account,
            to_organization=None,
            slug=slug,
        )
        transfer.slug = slug
        try:
            session.commit()
        except IntegrityError:
            session.rollback()
            raise HTTPException(409, TRANSFER_SLUG_CONFLICT) from None
        session.refresh(project)
        session.refresh(transfer)
        return {
            "project": ctx.project_json(project, session, account, request=request),
            "transfer": ctx.transfer_json(transfer),
        }

    @router.post("/api/transfers/{transfer_id}/decline", status_code=204)
    def decline_project_transfer(
        transfer_id: str,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Decline a transfer offered to the caller."""
        transfer = session.scalar(
            select(ProjectTransfer).where(
                ProjectTransfer.id == transfer_id,
                ProjectTransfer.status == "pending",
                ProjectTransfer.to_account_id == principal.account.id,
            )
        )
        if transfer is None:
            raise HTTPException(404, "transfer not found")
        if not ctx.resolve_pending_transfer(session, transfer.id, "declined"):
            raise HTTPException(404, "transfer not found")
        session.commit()
        return Response(status_code=204)

    @router.delete("/api/transfers/{transfer_id}", status_code=204)
    def cancel_project_transfer(
        transfer_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Cancel a pending transfer the caller started or can still manage."""
        transfer = session.scalar(
            select(ProjectTransfer).where(
                ProjectTransfer.id == transfer_id,
                ProjectTransfer.status == "pending",
            )
        )
        if transfer is None:
            raise HTTPException(404, "transfer not found")
        if transfer.from_account_id != principal.account.id:
            if not ctx.can_transfer_project(session, transfer.project, principal.account):
                raise HTTPException(404, "transfer not found")
            if transfer.project.organization_id is not None:
                require_organization_admin(
                    session, transfer.project.organization_id, principal, request, mutation=True
                )
        if not ctx.resolve_pending_transfer(session, transfer.id, "cancelled"):
            raise HTTPException(404, "transfer not found")
        session.commit()
        return Response(status_code=204)

    return router
