"""ORM models for group-specific deployment policies (issue #2934).

Each row assigns one complete validated ``deployment.json`` v1 document and an
explicit integer priority to an organization-owned GeoLibre group. When a
signed-in user belongs to multiple assigned groups, the server selects the
single highest-priority policy (breaking ties deterministically by ascending
``group_id``) rather than merging competing policies.
"""

from __future__ import annotations

from sqlalchemy import ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from geolibre_server_api.auth_models import Base


class GroupDeploymentPolicy(Base):
    """One complete deployment.json policy assigned to an organization group."""

    __tablename__ = "group_deployment_policies"

    group_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("groups.id", ondelete="CASCADE"), primary_key=True
    )
    priority: Mapped[int] = mapped_column(Integer, default=0)
    policy_json: Mapped[str] = mapped_column(Text)
    updated_by_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("accounts.id", ondelete="SET NULL"), nullable=True
    )
    created_at: Mapped[str] = mapped_column(String(32))
    updated_at: Mapped[str] = mapped_column(String(32))


GROUP_DEPLOYMENT_POLICY_INDEXES = (
    Index(
        "ix_group_deployment_policies_priority",
        GroupDeploymentPolicy.priority,
        GroupDeploymentPolicy.group_id,
    ),
)
