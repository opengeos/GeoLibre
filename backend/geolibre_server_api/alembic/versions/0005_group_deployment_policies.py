"""Add the group_deployment_policies table.

Revision ID: 0005_group_deployment_policies
Revises: 0004_credential_broker
Create Date: 2026-11-30 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import context, op

revision: str = "0005_group_deployment_policies"
down_revision: str | Sequence[str] | None = "0004_credential_broker"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _create_table() -> None:
    op.create_table(
        "group_deployment_policies",
        sa.Column(
            "group_id",
            sa.String(36),
            sa.ForeignKey("groups.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("priority", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("policy_json", sa.Text(), nullable=False),
        sa.Column(
            "updated_by_id",
            sa.String(36),
            sa.ForeignKey("accounts.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("created_at", sa.String(32), nullable=False),
        sa.Column("updated_at", sa.String(32), nullable=False),
    )


def upgrade() -> None:
    """Create the group_deployment_policies table and priority index."""
    if context.is_offline_mode():
        _create_table()
        op.create_index(
            "ix_group_deployment_policies_priority",
            "group_deployment_policies",
            ["priority", "group_id"],
        )
        return

    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if not inspector.has_table("group_deployment_policies"):
        _create_table()
        existing_indexes: set[str] = set()
    else:
        existing_indexes = {
            idx["name"]
            for idx in inspector.get_indexes("group_deployment_policies")
            if idx.get("name")
        }

    if "ix_group_deployment_policies_priority" not in existing_indexes:
        op.create_index(
            "ix_group_deployment_policies_priority",
            "group_deployment_policies",
            ["priority", "group_id"],
        )


def downgrade() -> None:
    """Drop the group_deployment_policies table."""
    if context.is_offline_mode() or sa.inspect(op.get_bind()).has_table(
        "group_deployment_policies"
    ):
        op.drop_table("group_deployment_policies")
