"""Add shared rate_limit_windows table for multi-worker PostgreSQL rate limiting.

Revision ID: 0007_rate_limit_windows
Revises: 0006_security_policy_upgrades
Create Date: 2026-12-13 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import context, op

revision: str = "0007_rate_limit_windows"
down_revision: str | Sequence[str] | None = "0006_security_policy_upgrades"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    if context.is_offline_mode():
        op.create_table(
            "rate_limit_windows",
            sa.Column("bucket", sa.Text(), nullable=False),
            sa.Column("client", sa.Text(), nullable=False),
            sa.Column("window_expires_at", sa.Float(), nullable=False),
            sa.Column("hit_count", sa.Integer(), nullable=False),
            sa.PrimaryKeyConstraint("bucket", "client"),
        )
        op.create_index(
            "ix_rate_limit_windows_expires",
            "rate_limit_windows",
            ["window_expires_at"],
            unique=False,
        )
        return
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if not inspector.has_table("rate_limit_windows"):
        op.create_table(
            "rate_limit_windows",
            sa.Column("bucket", sa.Text(), nullable=False),
            sa.Column("client", sa.Text(), nullable=False),
            sa.Column("window_expires_at", sa.Float(), nullable=False),
            sa.Column("hit_count", sa.Integer(), nullable=False),
            sa.PrimaryKeyConstraint("bucket", "client"),
        )
    existing_indexes = {idx["name"] for idx in inspector.get_indexes("rate_limit_windows")}
    if "ix_rate_limit_windows_expires" not in existing_indexes:
        op.create_index(
            "ix_rate_limit_windows_expires",
            "rate_limit_windows",
            ["window_expires_at"],
            unique=False,
        )


def downgrade() -> None:
    if context.is_offline_mode():
        op.drop_index("ix_rate_limit_windows_expires", table_name="rate_limit_windows")
        op.drop_table("rate_limit_windows")
        return
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if inspector.has_table("rate_limit_windows"):
        existing_indexes = {idx["name"] for idx in inspector.get_indexes("rate_limit_windows")}
        if "ix_rate_limit_windows_expires" in existing_indexes:
            op.drop_index("ix_rate_limit_windows_expires", table_name="rate_limit_windows")
        op.drop_table("rate_limit_windows")
