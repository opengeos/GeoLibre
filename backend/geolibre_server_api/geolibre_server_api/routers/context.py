"""Shared application context and domain helpers for server API routers."""

from __future__ import annotations

import json
import re
import threading
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, Callable
from urllib.parse import quote

from fastapi import HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session, selectinload, sessionmaker

from geolibre_server_api.account_lifecycle import (
    ProjectVersionUsage,
    enforce_storage_quota,
    has_verified_email,
)
from geolibre_server_api.auth import (
    AuthPrincipal,
    OAuthConfig,
    bearer_challenge,
    ensure_scope,
    now,
    password_hash,
    password_matches,
)
from geolibre_server_api.auth_models import Account
from geolibre_server_api.group_policy_models import GroupDeploymentPolicy
from geolibre_server_api.org_models import (
    Group,
    GroupInvitation,
    GroupMember,
    Organization,
    OrganizationInvitation,
    OrganizationMember,
)
from geolibre_server_api.policy import (
    admin_ip_allowed,
    organization_role,
    require_organization_admin,
)
from geolibre_server_api.project_models import (
    Project,
    ProjectGroup,
    ProjectRedirect,
    ProjectTransfer,
    Version,
)
from geolibre_server_api.projects import (
    clear_share_settings,
    log_project_activity,
)
from geolibre_server_api.schemas import (
    TRANSFER_PENDING,
    Visibility,
)
from geolibre_server_api.storage import parse_content, slugify, title_from

SHARE_ACCESS_MAX_FAILURES = 10
SHARE_ACCESS_WINDOW_SECONDS = 300
SHARE_ACCESS_MAX_TRACKED_KEYS = 4096
SHARE_EXPIRY_DELTAS = {
    "24h": timedelta(hours=24),
    "7d": timedelta(days=7),
    "30d": timedelta(days=30),
}
# One entity-tag (RFC 9110 §8.8.3): optional weak prefix, then a quoted opaque
# value. Matching whole tags keeps a comma inside the quotes part of the tag.
ENTITY_TAG_RE = re.compile(r'(?:W/)?"[^"]*"')
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp"}
OPTIONAL_AUTH_OPENAPI = {"security": [{"HTTPBearer": []}, {}]}

# project_json reads project.owner.username and len(project.versions), both lazy.
# Without these a single listing page (up to 100 rows) fires ~201 queries instead
# of three.
LISTING_EAGER_LOADS = (
    selectinload(Project.owner),
    selectinload(Project.organization),
    selectinload(Project.versions),
    selectinload(Project.group_shares).selectinload(ProjectGroup.group),
)

# transfer_json reads project, from_account, to_account, and to_organization.
TRANSFER_EAGER_LOADS = (
    selectinload(ProjectTransfer.project),
    selectinload(ProjectTransfer.from_account),
    selectinload(ProjectTransfer.to_account),
    selectinload(ProjectTransfer.to_organization),
)


@dataclass
class AppContext:
    """Shared runtime configuration and domain helpers passed to API routers."""

    base_url: str
    viewer_url: str
    object_storage: Any
    sessions: sessionmaker
    clock_fn: Callable[[], int]
    is_sqlite: bool
    legacy_project_owner_required: bool
    max_project_bytes: int
    max_thumbnail_bytes: int
    resolved_user_quota: int | None
    resolved_org_quota: int | None
    oauth_config: OAuthConfig | None
    sqlite_thumbnail_lock: threading.Lock | None = field(default=None)

    def __post_init__(self) -> None:
        if self.is_sqlite and self.sqlite_thumbnail_lock is None:
            self.sqlite_thumbnail_lock = threading.Lock()

    def unique_slug(
        self,
        session: Session,
        owner_id: str | None,
        desired: str,
        organization_id: str | None = None,
    ) -> str:
        """Allocate a free slug in a namespace, skipping live projects and redirects.

        A slug a previous transfer vacated still has a 301 pointing at it, so it
        stays reserved: a new upload of the same title gets ``-2`` rather than
        stealing an address that old links depend on.
        """
        base = slugify(desired)

        def taken(candidate: str) -> bool:
            if organization_id:
                if session.scalar(
                    select(Project.id).where(
                        Project.slug == candidate,
                        or_(
                            Project.organization_id == organization_id,
                            *(
                                [Project.owner_id == owner_id]
                                if self.legacy_project_owner_required
                                else []
                            ),
                        ),
                    )
                ):
                    return True
                return (
                    session.scalar(
                        select(ProjectRedirect.id).where(
                            ProjectRedirect.slug == candidate,
                            ProjectRedirect.organization_id == organization_id,
                        )
                    )
                    is not None
                )
            if session.scalar(
                select(Project.id).where(Project.owner_id == owner_id, Project.slug == candidate)
            ):
                return True
            return (
                session.scalar(
                    select(ProjectRedirect.id).where(
                        ProjectRedirect.slug == candidate,
                        ProjectRedirect.account_id == owner_id,
                    )
                )
                is not None
            )

        candidate = base
        suffix = 2
        while taken(candidate):
            tail = f"-{suffix}"
            candidate = base[: 100 - len(tail)].rstrip("-") + tail
            suffix += 1
        return candidate

    def path_reserved(
        self,
        session: Session,
        account_id: str | None,
        organization_id: str | None,
        slug: str,
        except_project_id: str | None = None,
    ) -> bool:
        """Whether a namespace already answers for ``slug``.

        Covers both a live project and a redirect a transfer left behind. A
        transfer names the destination slug explicitly, so unlike ``unique_slug``
        it reports a conflict instead of silently picking another name.
        """
        if organization_id:
            project_query = select(Project.id).where(
                Project.slug == slug, Project.organization_id == organization_id
            )
            redirect_query = select(ProjectRedirect.id).where(
                ProjectRedirect.slug == slug, ProjectRedirect.organization_id == organization_id
            )
        else:
            project_query = select(Project.id).where(
                Project.slug == slug,
                Project.owner_id == account_id,
                Project.organization_id.is_(None),
            )
            redirect_query = select(ProjectRedirect.id).where(
                ProjectRedirect.slug == slug, ProjectRedirect.account_id == account_id
            )
        if except_project_id is not None:
            project_query = project_query.where(Project.id != except_project_id)
            redirect_query = redirect_query.where(ProjectRedirect.project_id != except_project_id)
        return (
            session.scalar(project_query) is not None or session.scalar(redirect_query) is not None
        )

    def group_membership(
        self, session: Session, group_id: str, account_id: str
    ) -> GroupMember | None:
        member = session.get(GroupMember, (group_id, account_id))
        return member if member is not None and member.status == "accepted" else None

    def require_group(self, session: Session, group_id: str) -> Group:
        group = session.get(Group, group_id)
        if group is None:
            raise HTTPException(404, "group not found")
        return group

    def require_group_manager(self, session: Session, group_id: str, account: Account) -> Group:
        group = self.require_group(session, group_id)
        membership = self.group_membership(session, group_id, account.id)
        if membership is None or membership.role not in {"owner", "manager"}:
            raise HTTPException(403, "group manager permission required")
        return group

    def require_group_owner(self, session: Session, group_id: str, account: Account) -> Group:
        group = self.require_group(session, group_id)
        membership = self.group_membership(session, group_id, account.id)
        if membership is None or membership.role != "owner":
            raise HTTPException(403, "group owner permission required")
        return group

    def require_group_organization_member(
        self, session: Session, group: Group, account_id: str
    ) -> None:
        """An organization's group only admits members of that organization."""
        if (
            group.organization_id
            and organization_role(session, group.organization_id, account_id) is None
        ):
            raise HTTPException(403, "organization membership required for this group")

    def detach_from_organization_groups(
        self, session: Session, organization_id: str, target: Account, actor: Account
    ) -> None:
        """Drop ``target``'s memberships and pending invitations in the organization's groups.

        Called when ``target`` leaves or is removed, so group shares stop granting
        them organization content. Groups ``target`` owns pass to ``actor`` (an
        administrator removing them); leaving while owning one is a 409, matching
        the group rule that ownership is transferred before the owner goes.
        """
        group_ids = list(
            session.scalars(select(Group.id).where(Group.organization_id == organization_id))
        )
        if not group_ids:
            return
        owned_groups = session.scalars(
            select(Group).where(Group.id.in_(group_ids), Group.owner_id == target.id)
        ).all()
        if owned_groups and actor.id == target.id:
            raise HTTPException(
                409, "transfer ownership of your organization groups before leaving"
            )
        session.execute(
            delete(GroupMember).where(
                GroupMember.group_id.in_(group_ids), GroupMember.account_id == target.id
            )
        )
        for group in owned_groups:
            group.owner_id = actor.id
            member = session.get(GroupMember, (group.id, actor.id))
            if member is None:
                session.add(
                    GroupMember(
                        group_id=group.id,
                        account_id=actor.id,
                        role="owner",
                        status="accepted",
                        created_at=now(),
                    )
                )
            else:
                member.role = "owner"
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
                GroupInvitation.group_id.in_(group_ids),
                GroupInvitation.status == "pending",
                invitation_target_predicate,
            )
            .values(status="revoked", revoked_at=now())
        )

    def shared_group_ids(self, session: Session, project_id: str) -> list[str]:
        return list(
            session.scalars(
                select(ProjectGroup.group_id).where(ProjectGroup.project_id == project_id)
            )
        )

    def can_publish_public(
        self, session: Session, organization: Organization | None, account: Account
    ) -> bool:
        if organization is None:
            return True
        role = organization_role(session, organization.id, account.id)
        if role == "administrator":
            return True
        return organization.public_sharing_policy == "yes" or (
            organization.public_sharing_policy == "publishers" and role == "publisher"
        )

    def validate_default_visibility(self, policy: str, default: str) -> None:
        """Reject a default visibility the organization's own policy forbids."""
        if default == "public" and policy != "yes":
            raise HTTPException(422, "defaultVisibility public requires publicSharingPolicy yes")

    def delete_group_rows(self, session: Session, group_ids: list[str]) -> list[str]:
        """Delete groups with their project shares, invitations, and members; no commit.

        Explicit deletes rather than FK cascades: ``Group`` has no relationship to
        shares or invitations, and SQLite cascades depend on the connect pragma.
        Returns the ids of deleted groups that had a stored thumbnail.
        """
        if not group_ids:
            return []
        thumbnail_group_ids = list(
            session.scalars(
                select(Group.id).where(Group.id.in_(group_ids), Group.thumbnail_type.is_not(None))
            )
        )
        session.execute(delete(ProjectGroup).where(ProjectGroup.group_id.in_(group_ids)))
        session.execute(
            delete(GroupDeploymentPolicy).where(GroupDeploymentPolicy.group_id.in_(group_ids))
        )
        session.execute(delete(GroupInvitation).where(GroupInvitation.group_id.in_(group_ids)))
        session.execute(delete(GroupMember).where(GroupMember.group_id.in_(group_ids)))
        session.execute(delete(Group).where(Group.id.in_(group_ids)))
        return thumbnail_group_ids

    def validate_access_targets(
        self,
        session: Session,
        account: Account,
        visibility: str,
        organization_id: str | None,
        group_ids: list[str],
        *,
        principal: AuthPrincipal | None = None,
        request: Request | None = None,
    ) -> Organization | None:
        organization = session.get(Organization, organization_id) if organization_id else None
        if organization_id and organization is None:
            raise HTTPException(404, "organization not found")
        role = organization_role(session, organization_id, account.id) if organization_id else None
        if organization is not None and role not in {
            "administrator",
            "publisher",
            "member",
        }:
            raise HTTPException(403, "organization publishing permission required")
        if visibility == "organization" and organization is None:
            raise HTTPException(422, "organization visibility requires an organization")
        if visibility == "public":
            if not self.can_publish_public(session, organization, account):
                raise HTTPException(403, "your organization does not allow public sharing")
            if (
                organization is not None
                and organization.public_sharing_policy == "no"
                and role == "administrator"
                and principal is not None
                and request is not None
            ):
                require_organization_admin(
                    session, organization.id, principal, request, mutation=True
                )
        if len(set(group_ids)) != len(group_ids):
            raise HTTPException(422, "groupIds must not contain duplicates")
        for group_id in group_ids:
            group = session.get(Group, group_id)
            if group is None:
                raise HTTPException(404, "group not found")
            if self.group_membership(session, group_id, account.id) is None:
                raise HTTPException(403, "group membership required")
            # Only an administrator may widen organization content beyond the
            # organization; everyone else shares within the organization's groups.
            if organization is not None and group.organization_id != organization.id:
                if role != "administrator":
                    raise HTTPException(
                        403,
                        "organization projects can only be shared with the organization's groups",
                    )
                if principal is not None and request is not None:
                    require_organization_admin(
                        session, organization.id, principal, request, mutation=True
                    )
        return organization

    def organization_json(self, organization: Organization, role: str | None = None) -> dict:
        value = {
            "id": organization.id,
            "slug": organization.slug,
            "name": organization.name,
            "publicSharingPolicy": organization.public_sharing_policy,
            "defaultVisibility": organization.default_visibility,
            "categories": json.loads(organization.categories_json),
        }
        if role is not None:
            value["role"] = role
        return value

    def group_json(self, group: Group, membership: GroupMember | None = None) -> dict:
        return {
            "id": group.id,
            "name": group.name,
            "description": group.description,
            "organizationId": group.organization_id,
            "ownerId": group.owner_id,
            "joinPolicy": group.join_policy,
            "sharedUpdate": group.shared_update,
            "thumbnailUrl": (f"/api/groups/{group.id}/thumbnail" if group.thumbnail_type else None),
            "role": membership.role if membership else None,
            "membershipStatus": membership.status if membership else None,
            "createdAt": group.created_at,
        }

    def member_json(self, member: OrganizationMember | GroupMember) -> dict:
        return {
            "id": member.account.id,
            "username": member.account.username,
            "role": member.role,
            "status": getattr(member, "status", "accepted"),
            "createdAt": member.created_at,
        }

    def invitation_target(
        self, username: str | None, email: str | None
    ) -> tuple[str | None, str | None]:
        username = username.strip().lower() if username else None
        email = email.strip().lower() if email else None
        if bool(username) == bool(email):
            raise HTTPException(422, "provide exactly one of username or email")
        return username, email

    def invitation_account(
        self, session: Session, username: str | None, email: str | None
    ) -> Account | None:
        if username:
            return session.scalar(select(Account).where(Account.username == username))
        return session.scalar(select(Account).where(func.lower(Account.email) == email))

    def invitation_belongs_to(
        self,
        session: Session,
        invitation: OrganizationInvitation | GroupInvitation,
        account: Account,
    ) -> bool:
        if invitation.username:
            return invitation.username == account.username
        if invitation.email and account.email:
            normalized = account.email.strip().lower()
            return invitation.email == normalized and has_verified_email(session, account)
        return False

    def invitation_json(
        self,
        invitation: OrganizationInvitation | GroupInvitation,
        raw_token: str | None = None,
    ) -> dict:
        value = {
            "id": invitation.id,
            "username": invitation.username,
            "email": invitation.email,
            "role": invitation.role,
            "status": invitation.status,
            "createdAt": invitation.created_at,
            "acceptedAt": invitation.accepted_at,
            "revokedAt": invitation.revoked_at,
        }
        if isinstance(invitation, OrganizationInvitation):
            value["organizationId"] = invitation.organization_id
        else:
            value["groupId"] = invitation.group_id
        if raw_token is not None:
            value["token"] = raw_token
        return value

    def replace_group_shares(
        self, session: Session, project: Project, group_ids: list[str]
    ) -> None:
        session.execute(delete(ProjectGroup).where(ProjectGroup.project_id == project.id))
        session.add_all(
            ProjectGroup(project_id=project.id, group_id=group_id) for group_id in group_ids
        )

    def preload_project_access(
        self,
        session: Session,
        account: Account | None,
        projects: list[Project],
        *,
        request: Request | None = None,
    ) -> tuple[dict[str, str], set[str], set[str] | None] | None:
        """Batch-load the caller's org roles and accepted shared-update groups for a page.

        Avoids 1-3 per-project queries inside ``can_edit_project`` when serializing
        ``list_projects``, ``list_shares``, and org/group/user listings.
        """
        if account is None or not projects:
            return None
        org_ids = {
            project.organization_id for project in projects if project.organization_id is not None
        }
        org_roles: dict[str, str] = {}
        allowed_admin_orgs: set[str] | None = set() if request is not None else None
        if org_ids:
            rows = session.execute(
                select(OrganizationMember.organization_id, OrganizationMember.role).where(
                    OrganizationMember.account_id == account.id,
                    OrganizationMember.organization_id.in_(org_ids),
                )
            ).all()
            org_roles = {org_id: role for org_id, role in rows}
            if request is not None:
                assert allowed_admin_orgs is not None
                allowed_admin_orgs = {
                    org_id
                    for org_id, role in org_roles.items()
                    if role == "administrator" and admin_ip_allowed(session, org_id, request)
                }
        shared_group_ids = {
            share.group_id
            for project in projects
            for share in project.group_shares
            if share.group and share.group.shared_update
        }
        member_groups: set[str] = set()
        if shared_group_ids:
            member_groups = set(
                session.scalars(
                    select(GroupMember.group_id).where(
                        GroupMember.account_id == account.id,
                        GroupMember.status == "accepted",
                        GroupMember.group_id.in_(shared_group_ids),
                    )
                ).all()
            )
        return org_roles, member_groups, allowed_admin_orgs

    def can_edit_project(
        self,
        session: Session,
        project: Project,
        account: Account | None,
        *,
        access_cache: tuple[dict[str, str], set[str], set[str] | None] | None = None,
        request: Request | None = None,
    ) -> bool:
        if account is None:
            return False
        if project.organization_id is None and project.owner_id == account.id:
            return True
        if project.organization_id:
            role = (
                access_cache[0].get(project.organization_id)
                if access_cache is not None
                else organization_role(session, project.organization_id, account.id)
            )
            if project.created_by_id == account.id and role in {
                "administrator",
                "publisher",
                "member",
            }:
                return True
            if role == "administrator":
                if access_cache is not None and access_cache[2] is not None:
                    if project.organization_id in access_cache[2]:
                        return True
                elif request is not None:
                    if admin_ip_allowed(session, project.organization_id, request):
                        return True
                else:
                    return True
        if access_cache is not None:
            for share in project.group_shares:
                if share.group.shared_update and share.group_id in access_cache[1]:
                    return True
            return False
        return (
            session.scalar(
                select(ProjectGroup.group_id)
                .join(Group, Group.id == ProjectGroup.group_id)
                .join(GroupMember, GroupMember.group_id == ProjectGroup.group_id)
                .where(
                    ProjectGroup.project_id == project.id,
                    Group.shared_update.is_(True),
                    GroupMember.account_id == account.id,
                    GroupMember.status == "accepted",
                )
                .limit(1)
            )
            is not None
        )

    def canonical_urls(self, project: Project) -> tuple[str, str]:
        """The project's own current raw-JSON and page URLs (raw, page)."""
        if project.organization is not None:
            org_slug = project.organization.slug
            return (
                f"{self.base_url}/org/{quote(org_slug)}/{quote(project.slug)}.geolibre.json",
                f"{self.base_url}/org/{quote(org_slug)}/{quote(project.slug)}",
            )
        username = project.owner.username if project.owner and project.owner.username else ""
        return (
            f"{self.base_url}/{quote(username)}/{quote(project.slug)}.geolibre.json",
            f"{self.base_url}/{quote(username)}/{quote(project.slug)}",
        )

    def redirect_response(
        self,
        session: Session,
        redirect: ProjectRedirect | None,
        principal: AuthPrincipal | None,
        *,
        page: bool,
        request: Request | None = None,
    ) -> RedirectResponse | None:
        """Follow a transfer redirect with a permanent 301, or return None.

        Visibility is checked against the *target* project, so an old address
        never discloses where a private project went to someone who could not
        open it themselves. The hop does not count a view or an activity event;
        the target route does that.
        """
        if redirect is None:
            return None
        target = self.visible_read(
            session, session.get(Project, redirect.project_id), principal, request=request
        )
        raw, page_url = self.canonical_urls(target)
        response = RedirectResponse(page_url if page else raw, status_code=301)
        response.headers["Cache-Control"] = (
            "private, no-store" if self.protected(target) else "public, no-cache"
        )
        return response

    def project_json(
        self,
        project: Project,
        session: Session | None = None,
        account: Account | None = None,
        *,
        access_cache: tuple[dict[str, str], set[str], set[str] | None] | None = None,
        request: Request | None = None,
    ) -> dict:
        raw, page = self.canonical_urls(project)
        value = {
            "id": project.id,
            "username": (
                project.owner.username
                if project.organization_id is None and project.owner
                else None
            ),
            "slug": project.slug,
            "title": project.title,
            "description": project.description,
            "visibility": project.visibility,
            "organization": (
                {
                    "id": project.organization.id,
                    "slug": project.organization.slug,
                    "name": project.organization.name,
                }
                if project.organization
                else None
            ),
            "groupIds": [share.group_id for share in project.group_shares],
            "thumbnailUrl": (
                f"/api/projects/{project.id}/thumbnail" if project.thumbnail_type else None
            ),
            "views": project.views,
            "forkCount": project.fork_count,
            "versionCount": len(project.versions),
            "featured": project.featured,
            "deleteProtected": project.delete_protected,
            "role": project.share_role,
            "expiresAt": project.share_expires_at,
            "hasPassword": project.share_password_hash is not None,
            "createdAt": project.created_at,
            "updatedAt": project.updated_at,
            "tags": json.loads(project.tags_json),
            "rawJsonUrl": raw,
            "projectUrl": page,
            "viewerUrl": self.viewer_url + "?project=" + quote(raw, safe=""),
        }
        if account is not None:
            assert session is not None
            value["canEdit"] = self.can_edit_project(
                session, project, account, access_cache=access_cache, request=request
            )
        return value

    def visible(
        self,
        session: Session,
        project: Project | None,
        principal: AuthPrincipal | None,
        request: Request | None = None,
    ) -> Project:
        """Return the project or 404 when the caller may not see it."""
        if project is None:
            raise HTTPException(404, "project not found")
        if project.visibility in {"public", "unlisted"}:
            return project
        account = principal.account if principal is not None else None
        if (
            account is not None
            and project.organization_id is None
            and project.owner_id == account.id
        ):
            return project
        org_role: str | None = None
        if account is not None and project.organization_id:
            org_role = organization_role(session, project.organization_id, account.id)
            if project.visibility == "organization" and org_role is not None:
                return project
            if project.created_by_id == account.id and org_role in {
                "administrator",
                "publisher",
                "member",
            }:
                return project
        if account is not None and (
            session.scalar(
                select(ProjectGroup.group_id)
                .join(GroupMember, GroupMember.group_id == ProjectGroup.group_id)
                .where(
                    ProjectGroup.project_id == project.id,
                    GroupMember.account_id == account.id,
                    GroupMember.status == "accepted",
                )
                .limit(1)
            )
            is not None
        ):
            return project
        if account is not None and project.organization_id and org_role == "administrator":
            if request is not None and principal is not None:
                require_organization_admin(
                    session, project.organization_id, principal, request, mutation=False
                )
            return project
        raise HTTPException(404, "project not found")

    def link_gate(
        self,
        session: Session,
        project: Project,
        principal: AuthPrincipal | None,
        password: str | None,
        request: Request | None = None,
    ) -> None:
        """Enforce a share link's expiry and password against a non-manager reader.

        Managers always read their own projects. Everyone else gets 410 once the
        link has expired, and 401 until the project's password is supplied.
        """
        if project.share_expires_at is None and project.share_password_hash is None:
            return
        if principal is not None and self.can_manage_project(session, project, principal.account):
            if (
                project.organization_id is None
                or project.created_by_id == principal.account.id
                or request is None
                or admin_ip_allowed(session, project.organization_id, request)
            ):
                return
        if project.share_expires_at is not None and (
            datetime.fromisoformat(project.share_expires_at.replace("Z", "+00:00"))
            <= datetime.now(UTC)
        ):
            raise HTTPException(410, "share link expired")
        if project.share_password_hash is not None and not (
            password is not None and password_matches(password, project.share_password_hash)
        ):
            raise HTTPException(401, "share password required")

    def visible_read(
        self,
        session: Session,
        project: Project | None,
        principal: AuthPrincipal | None,
        password: str | None = None,
        request: Request | None = None,
    ) -> Project:
        """visible() plus the read:projects scope for any non-public read.

        A public or unlisted project is readable anonymously, so no scope is
        needed. Anything else (private, organization, or reached only through
        a group share) is the caller's protected data and needs read:projects.
        A share link's expiry and password are enforced here for every reader.
        """
        project = self.visible(session, project, principal, request=request)
        if project.visibility not in {"public", "unlisted"}:
            # visible() 404s callers without access, so a protected project
            # reaching here implies an authenticated principal.
            assert principal is not None
            ensure_scope(principal, "read:projects")
        self.link_gate(session, project, principal, password, request=request)
        return project

    def can_manage_project(self, session: Session, project: Project, account: Account) -> bool:
        """Whether the account owns, or administers, the project's namespace."""
        if project.organization_id is None and project.owner_id == account.id:
            return True
        if project.organization_id:
            role = organization_role(session, project.organization_id, account.id)
            if role == "administrator" or (
                project.created_by_id == account.id and role in {"publisher", "member"}
            ):
                return True
        return False

    def require_project_move_authority(
        self,
        session: Session,
        project: Project,
        principal: AuthPrincipal,
        request: Request,
    ) -> None:
        """Require org-admin mutation authority (or personal ownership) to move a project."""
        if project.organization_id is not None:
            require_organization_admin(
                session, project.organization_id, principal, request, mutation=True
            )
        elif project.owner_id != principal.account.id:
            raise HTTPException(
                403, "organization administrator permission required to move a project"
            )

    def lock_project_for_move(
        self,
        session: Session,
        project_id: str,
        principal: AuthPrincipal,
        request: Request,
        *,
        check_authority: bool = True,
        reject_pending_transfer: bool = False,
    ) -> Project:
        """Lock and reload a project, checking ownership, move authority, and pending transfers."""
        project = self.owned(
            session,
            session.scalar(
                select(Project)
                .where(Project.id == project_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            ),
            principal,
            request,
            mutation=True,
        )
        if check_authority:
            self.require_project_move_authority(session, project, principal, request)
        if reject_pending_transfer and session.scalar(
            select(ProjectTransfer.id).where(
                ProjectTransfer.project_id == project.id,
                ProjectTransfer.status == "pending",
            )
        ):
            raise HTTPException(409, TRANSFER_PENDING)
        return project

    def can_transfer_project(self, session: Session, project: Project, account: Account) -> bool:
        """An organization owns its projects; only an administrator can move one."""
        if project.organization_id is not None:
            return (
                organization_role(session, project.organization_id, account.id) == "administrator"
            )
        return project.owner_id == account.id

    def owned(
        self,
        session: Session,
        project: Project | None,
        principal: AuthPrincipal,
        request: Request | None = None,
        *,
        mutation: bool = True,
    ) -> Project:
        """Return the project or 403/404 when the caller cannot manage it.

        When an organization administrator acts on a project created by another
        member, enforce the organization's administrator IP allowlist (and
        re-authentication window on mutations). Ordinary creator management is
        preserved without administrator-only network restrictions.
        """
        if project is None:
            raise HTTPException(404, "project not found")
        if project.organization_id is None:
            if project.owner_id == principal.account.id:
                return project
            raise HTTPException(403, "project ownership required")
        role = organization_role(session, project.organization_id, principal.account.id)
        if project.created_by_id == principal.account.id and role in {
            "administrator",
            "publisher",
            "member",
        }:
            return project
        if role == "administrator":
            if request is not None:
                require_organization_admin(
                    session, project.organization_id, principal, request, mutation=mutation
                )
            return project
        raise HTTPException(403, "project ownership required")

    def editable(
        self,
        project: Project | None,
        principal: AuthPrincipal,
        session: Session,
        request: Request | None = None,
    ) -> Project:
        """Return the project or 403/404 when the caller cannot save content to it."""
        if project is None:
            raise HTTPException(404, "project not found")
        account = principal.account
        if project.organization_id is None and project.owner_id == account.id:
            return project
        org_role: str | None = None
        if project.organization_id is not None:
            org_role = organization_role(session, project.organization_id, account.id)
            if project.created_by_id == account.id and org_role in {
                "administrator",
                "publisher",
                "member",
            }:
                return project
        has_shared_group = (
            session.scalar(
                select(ProjectGroup.group_id)
                .join(Group, Group.id == ProjectGroup.group_id)
                .join(GroupMember, GroupMember.group_id == ProjectGroup.group_id)
                .where(
                    ProjectGroup.project_id == project.id,
                    Group.shared_update.is_(True),
                    GroupMember.account_id == account.id,
                    GroupMember.status == "accepted",
                )
                .limit(1)
            )
            is not None
        )
        if has_shared_group:
            return project
        if project.organization_id is not None and org_role == "administrator":
            if request is not None:
                require_organization_admin(
                    session, project.organization_id, principal, request, mutation=True
                )
            return project
        raise HTTPException(403, "project edit permission required")

    def protected(self, project: Project) -> bool:
        """Whether a project's responses must not be publicly cached."""
        return project.visibility in {"private", "organization"} or (
            project.share_password_hash is not None
        )

    def transfer_json(self, transfer: ProjectTransfer) -> dict:
        """Serialize a transfer row with the API's camelCase field names."""
        return {
            "id": transfer.id,
            "projectId": transfer.project_id,
            "projectTitle": transfer.project.title,
            "projectSlug": transfer.project.slug,
            "fromUsername": transfer.from_account.username,
            "toUsername": transfer.to_account.username if transfer.to_account else None,
            "toOrganization": (
                {
                    "id": transfer.to_organization.id,
                    "slug": transfer.to_organization.slug,
                    "name": transfer.to_organization.name,
                }
                if transfer.to_organization
                else None
            ),
            "slug": transfer.slug,
            "status": transfer.status,
            "createdAt": transfer.created_at,
            "resolvedAt": transfer.resolved_at,
        }

    def resolve_pending_transfer(self, session: Session, transfer_id: str, status: str) -> bool:
        """Only one concurrent accept, decline, or cancel may resolve an offer."""
        result = session.execute(
            update(ProjectTransfer)
            .where(ProjectTransfer.id == transfer_id, ProjectTransfer.status == "pending")
            .values(status=status, resolved_at=now())
        )
        return result.rowcount == 1

    def apply_transfer(
        self,
        session: Session,
        project: Project,
        actor: Account,
        *,
        to_account: Account | None,
        to_organization: Organization | None,
        slug: str,
    ) -> None:
        """Move a project to its new owner; the caller commits.

        Keeps the project id, views, fork count, versions and activity: only the
        namespace moves. Leaves a redirect covering the vacated address, clears
        group shares (they were grants to the old audience), and clamps the
        visibility to what the new owner can actually keep.
        """
        old_account_id = project.owner_id if project.organization_id is None else None
        old_organization_id = project.organization_id
        old_slug = project.slug
        if old_organization_id is not None:
            from_label = f"org:{project.organization.slug}"
        else:
            from_label = project.owner.username if project.owner and project.owner.username else ""
        if to_organization is not None:
            to_label = f"org:{to_organization.slug}"
        else:
            to_label = to_account.username if to_account and to_account.username else ""
        # A transfer back to a former home must not leave a redirect shadowing
        # the project's own new address.
        if to_organization is not None:
            namespace_filter = ProjectRedirect.organization_id == to_organization.id
        else:
            namespace_filter = ProjectRedirect.account_id == to_account.id
        session.execute(
            delete(ProjectRedirect).where(
                ProjectRedirect.project_id == project.id,
                ProjectRedirect.slug == slug,
                namespace_filter,
            )
        )
        session.add(
            ProjectRedirect(
                id=str(uuid.uuid4()),
                project_id=project.id,
                account_id=old_account_id,
                organization_id=old_organization_id,
                slug=old_slug,
                created_at=now(),
            )
        )
        if to_organization is not None:
            project.organization_id = to_organization.id
            # Matches patch_project: a legacy SQLite install keeps a compat owner
            # because its uq_project_owner_slug cannot span NULLs.
            project.owner_id = actor.id if self.legacy_project_owner_required else None
        else:
            project.owner_id = to_account.id
            project.organization_id = None
        project.slug = slug
        self.replace_group_shares(session, project, [])
        before = project.visibility
        if to_organization is not None:
            if project.visibility == "public" and to_organization.public_sharing_policy != "yes":
                project.visibility = "organization"
        elif project.visibility == "organization":
            # An organization-only project has no organization any more.
            project.visibility = "private"
        if project.visibility != before:
            if project.visibility not in {"public", "unlisted"}:
                clear_share_settings(project)
            log_project_activity(
                session,
                project.id,
                actor.id,
                "visibility_change",
                {"before": before, "after": project.visibility},
            )
        project.updated_at = now()
        log_project_activity(
            session, project.id, actor.id, "transfer", {"from": from_label, "to": to_label}
        )

    def create_project(
        self,
        session: Session,
        account: Account,
        content: str,
        filename: str,
        visibility: Visibility,
        organization_id: str | None = None,
        group_ids: list[str] | None = None,
        share_role: str = "edit",
        share_expires_at: str | None = None,
        share_password: str | None = None,
        *,
        commit: bool = True,
        principal: AuthPrincipal | None = None,
        request: Request | None = None,
    ) -> Project:
        group_ids = group_ids or []
        self.validate_access_targets(
            session,
            account,
            visibility,
            organization_id,
            group_ids,
            principal=principal,
            request=request,
        )
        document = parse_content(content, self.max_project_bytes)
        content_bytes = content.encode()
        title = title_from(document, filename)
        timestamp = now()

        if not account.username:
            raise HTTPException(400, "username required")

        # unique_slug SELECTs and this INSERTs, so two concurrent creates with
        # the same title from one account can pick the same slug and the loser
        # hits uq_project_owner_slug or uq_project_org_slug. Retry the allocation
        # instead of surfacing that as a 500, matching how version numbers are
        # allocated below. Quota enforcement runs inside each attempt so a
        # rollback releasing the owner lock re-acquires it before committing.
        for _ in range(5):
            enforce_storage_quota(
                session,
                account_id=account.id,
                organization_id=organization_id,
                incoming_bytes=len(content_bytes),
                user_quota_bytes=self.resolved_user_quota,
                org_quota_bytes=self.resolved_org_quota,
            )
            project = Project(
                id=str(uuid.uuid4()),
                owner_id=(
                    account.id
                    if organization_id is None or self.legacy_project_owner_required
                    else None
                ),
                created_by_id=account.id,
                organization_id=organization_id,
                slug=self.unique_slug(session, account.id, title or filename, organization_id),
                title=title,
                description="",
                visibility=visibility,
                tags_json="[]",
                share_role=share_role,
                share_expires_at=share_expires_at,
                share_password_hash=password_hash(share_password) if share_password else None,
                created_at=timestamp,
                updated_at=timestamp,
            )
            session.add(project)
            try:
                session.flush()
                break
            except (IntegrityError, OperationalError):
                # OperationalError covers SQLite's "database is locked", which is how
                # a concurrent writer usually surfaces on the default deployment;
                # it is transient, so it belongs in the retry rather than in a 500.
                session.rollback()
                account = session.get(Account, account.id)
                if account is None:
                    raise HTTPException(401, "authentication required") from None
        else:
            raise HTTPException(409, "could not allocate a project slug; retry")
        key = f"projects/{project.id}/versions/1.json"
        self.object_storage.put(key, content_bytes, "application/json")
        session.add(Version(project_id=project.id, number=1, object_key=key, created_at=timestamp))
        session.add(
            ProjectVersionUsage(project_id=project.id, number=1, size_bytes=len(content_bytes))
        )
        session.add_all(
            ProjectGroup(project_id=project.id, group_id=group_id) for group_id in group_ids
        )
        if commit:
            session.commit()
            session.refresh(project)
        return project

    def _require_active_account(self, db: Session, account_id: str) -> Account:
        account = db.get(Account, account_id)
        if account is None:
            raise HTTPException(
                401, "invalid or expired token", headers=bearer_challenge("invalid_token")
            )
        return account

    def raw_response(self, project: Project, version: Version, request: Request) -> Response:
        """Serve a stored project body with cache headers matching its visibility.

        Protected bodies are never stored by caches. Public and unlisted bodies
        carry a strong ETag and ``no-cache``, so every cached copy is revalidated
        against the origin: a project made private (or demoted by an organization
        policy change) stops being served at once instead of after a max-age.

        A version's stored body is written once and never changed, so the
        project id and version number identify the bytes exactly. The ETag is
        derived from them, and a matching ``If-None-Match`` is answered before
        the body is read, so revalidation costs no storage read or hashing.
        """
        if not self.protected(project):
            etag = f'"{project.id}-v{version.number}"'
            headers = {"Cache-Control": "public, no-cache", "ETag": etag}
            if_none_match = request.headers.get("if-none-match", "").strip()
            # Either the bare wildcard or a list of entity-tags; a "*" inside a
            # quoted tag is part of that tag, not a wildcard.
            candidates = {tag.removeprefix("W/") for tag in ENTITY_TAG_RE.findall(if_none_match)}
            if if_none_match == "*" or etag in candidates:
                return Response(status_code=304, headers=headers)
        try:
            content = self.object_storage.get(version.object_key)
        except KeyError:
            raise HTTPException(404, "project content not found")
        if self.protected(project):
            return Response(
                content,
                media_type="application/json",
                headers={"Cache-Control": "private, no-store"},
            )
        return Response(content, media_type="application/json", headers=headers)
