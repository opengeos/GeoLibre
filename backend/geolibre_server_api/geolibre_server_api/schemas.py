"""Pydantic request/response schemas and activity serializer for GeoLibre Server API."""

from __future__ import annotations

import json
from typing import Literal

from pydantic import BaseModel, Field

from geolibre_server_api.org_models import GroupRole, OrganizationRole
from geolibre_server_api.project_models import ProjectActivity

Visibility = Literal["public", "unlisted", "private", "organization"]
PublicSharingPolicy = Literal["yes", "publishers", "no"]
JoinPolicy = Literal["invite", "request", "open"]


class ProjectCreate(BaseModel):
    filename: str = Field(max_length=255)
    content: str
    visibility: Visibility | None = None
    organization_id: str | None = Field(default=None, alias="organizationId")
    group_ids: list[str] = Field(default_factory=list, alias="groupIds", max_length=20)
    role: Literal["view", "comment", "edit"] = "edit"
    expires_in: Literal["24h", "7d", "30d", "never"] | None = Field(default=None, alias="expiresIn")
    password: str | None = Field(default=None, min_length=1, max_length=200)


class ProjectPatch(BaseModel):
    title: str | None = Field(default=None, max_length=100)
    description: str | None = Field(default=None, max_length=2000)
    visibility: Visibility | None = None
    tags: list[str] | None = None
    organization_id: str | None = Field(default=None, alias="organizationId")
    group_ids: list[str] | None = Field(default=None, alias="groupIds", max_length=20)
    delete_protected: bool | None = Field(default=None, alias="deleteProtected")


class OrganizationCreate(BaseModel):
    slug: str = Field(min_length=3, max_length=100)
    name: str = Field(min_length=1, max_length=100)
    public_sharing_policy: PublicSharingPolicy = Field(default="yes", alias="publicSharingPolicy")
    default_visibility: Visibility = Field(default="organization", alias="defaultVisibility")
    categories: list[str] = Field(default_factory=list, max_length=50)


class OrganizationMemberChange(BaseModel):
    username: str
    role: OrganizationRole


class OrganizationInvitationCreate(BaseModel):
    username: str | None = None
    email: str | None = Field(default=None, max_length=320)
    role: OrganizationRole = "member"

    model_config = {"extra": "forbid"}


class OrganizationSettingsPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    public_sharing_policy: PublicSharingPolicy | None = Field(
        default=None, alias="publicSharingPolicy"
    )
    default_visibility: Visibility | None = Field(default=None, alias="defaultVisibility")
    categories: list[str] | None = Field(default=None, max_length=50)

    model_config = {"extra": "forbid"}


class GroupCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=2000)
    organization_id: str | None = Field(default=None, alias="organizationId")
    join_policy: JoinPolicy = Field(default="invite", alias="joinPolicy")
    shared_update: bool = Field(default=False, alias="sharedUpdate")


class GroupMemberChange(BaseModel):
    username: str
    role: GroupRole = "member"


class GroupInvitationCreate(BaseModel):
    username: str | None = None
    email: str | None = Field(default=None, max_length=320)
    role: GroupRole = "member"

    model_config = {"extra": "forbid"}


class GroupSettingsPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=2000)
    join_policy: JoinPolicy | None = Field(default=None, alias="joinPolicy")

    model_config = {"extra": "forbid"}


class JoinRequestDecision(BaseModel):
    decision: Literal["accept", "reject"]


class ContentUpdate(BaseModel):
    content: str
    expected_version: int | None = Field(default=None, alias="expectedVersion", ge=1)


class ForkRequest(BaseModel):
    visibility: Visibility = "private"


class ShareAccessRequest(BaseModel):
    password: str = Field(min_length=1, max_length=200)


class ProjectTransferCreate(BaseModel):
    """Start a transfer: exactly one of ``username`` / ``organizationId``."""

    username: str | None = None
    organization_id: str | None = Field(default=None, alias="organizationId")
    slug: str | None = Field(default=None, min_length=1, max_length=100)

    model_config = {"extra": "forbid"}


class ProjectTransferAccept(BaseModel):
    """Accept a pending transfer, optionally choosing a new slug."""

    slug: str | None = Field(default=None, min_length=1, max_length=100)

    model_config = {"extra": "forbid"}


# Stable refusal phrases. The client maps these substrings to typed error codes
# (see share-gallery.ts), so they are part of the v1 contract; changing one is a
# breaking change even though the status code stays the same.
TRANSFER_SLUG_CONFLICT = "slug already exists for the new owner"
TRANSFER_PENDING = "a transfer is already pending for this project"
TRANSFER_INVALID = "transfer is no longer valid"
DELETE_PROTECTED = "project is delete-protected; turn off deleteProtected before deleting it"


def activity_json(act: ProjectActivity) -> dict:
    """Serialize an activity row with the API's camelCase field names."""
    details = json.loads(act.details_json)
    if act.bucket_key is not None:
        details["count"] = act.count
    return {
        "id": act.id,
        "action": act.action,
        "actorId": act.actor_id,
        "details": details,
        "createdAt": act.created_at,
    }
