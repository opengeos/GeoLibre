"""Add the server-side credential broker table.

Revision ID: 0004_credential_broker
Revises: 0003_encrypt_idp_secrets
Create Date: 2026-11-30 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import context, op

revision: str = "0004_credential_broker"
down_revision: str | Sequence[str] | None = "0003_encrypt_idp_secrets"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _create_broker_table() -> None:
    op.create_table(
        "broker_credentials",
        sa.Column("id", sa.String(40), primary_key=True),
        sa.Column(
            "owner_id",
            sa.String(36),
            sa.ForeignKey("accounts.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("upstream_base_url", sa.Text(), nullable=False),
        sa.Column("upstream_host", sa.String(255), nullable=False),
        sa.Column("upstream_path_prefix", sa.Text(), nullable=False),
        sa.Column("auth_type", sa.String(16), nullable=False),
        sa.Column("auth_name", sa.String(64), nullable=False),
        sa.Column("auth_prefix", sa.String(64), nullable=False, server_default=""),
        sa.Column("encrypted_secret", sa.Text(), nullable=True),
        sa.Column("allowed_origins", sa.Text(), nullable=False),
        sa.Column("allowed_methods", sa.Text(), nullable=False),
        sa.Column("rate_limit_per_minute", sa.Integer(), nullable=False, server_default="120"),
        sa.Column("monthly_cap", sa.Integer(), nullable=False, server_default="50000"),
        sa.Column("usage_month", sa.String(7), nullable=False),
        sa.Column("month_requests", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("total_requests", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("expires_at", sa.String(64), nullable=True),
        sa.Column("revoked_at", sa.String(64), nullable=True),
        sa.Column("created_at", sa.String(64), nullable=False),
        sa.Column("updated_at", sa.String(64), nullable=False),
    )


def upgrade() -> None:
    """Create the broker_credentials table and indexes."""
    if context.is_offline_mode():
        _create_broker_table()
        op.create_index("ix_broker_credentials_owner_id", "broker_credentials", ["owner_id"])
        op.create_index(
            "ix_broker_credentials_owner_created",
            "broker_credentials",
            ["owner_id", "created_at"],
        )
        return

    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if not inspector.has_table("broker_credentials"):
        _create_broker_table()
        existing_indexes: set[str] = set()
    else:
        existing_indexes = {
            idx["name"]
            for idx in inspector.get_indexes("broker_credentials")
            if idx.get("name")
        }

    if "ix_broker_credentials_owner_id" not in existing_indexes:
        op.create_index("ix_broker_credentials_owner_id", "broker_credentials", ["owner_id"])
    if "ix_broker_credentials_owner_created" not in existing_indexes:
        op.create_index(
            "ix_broker_credentials_owner_created",
            "broker_credentials",
            ["owner_id", "created_at"],
        )


def downgrade() -> None:
    """Drop the broker_credentials table."""
    if context.is_offline_mode() or sa.inspect(op.get_bind()).has_table("broker_credentials"):
        op.drop_table("broker_credentials")
