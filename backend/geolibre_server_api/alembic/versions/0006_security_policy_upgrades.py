"""Encrypt account TOTP MFA secrets and persist OIDC requested_max_age.

Widens ``account_mfa_totp.secret_b32`` to ``TEXT``, encrypts any existing
plaintext TOTP secrets under ``GEOLIBRE_SECRET_KEYS`` (and re-keys values
written under an older key), and adds ``requested_max_age`` to
``oauth_authorization_codes`` so step-up ``max_age`` constraints are persisted
server-side rather than trusted from form submissions.

Revision ID: 0006_security_policy_upgrades
Revises: 0005_group_deployment_policies
Create Date: 2026-12-09 00:00:00.000000
"""

from __future__ import annotations

import logging
import os
import time
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import context, op
from geolibre_server_api.secret_crypto import (
    SECRET_KEYS_ENV,
    SecretKeyError,
    decrypt_secret,
    is_encrypted,
    is_production_url,
    plaintext_secrets_enabled,
    reencrypt_stored_secrets,
    secret_ciphers,
)

revision: str = "0006_security_policy_upgrades"
down_revision: str | Sequence[str] | None = "0005_group_deployment_policies"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

logger = logging.getLogger("alembic.runtime.migration")

_mfa_totp = sa.table(
    "account_mfa_totp",
    sa.column("account_id", sa.String(36)),
    sa.column("secret_b32", sa.Text()),
)


def _column_names(inspector, table_name: str) -> set[str]:
    return {col["name"] for col in inspector.get_columns(table_name)}


def _alter_mfa_secret_column(bind, target_type: sa.types.TypeEngine) -> None:
    if bind.dialect.name == "sqlite":
        inspector = sa.inspect(bind)
        col = next(
            (c for c in inspector.get_columns("account_mfa_totp") if c["name"] == "secret_b32"),
            None,
        )
        if col is not None and isinstance(col["type"], type(target_type)):
            if not isinstance(target_type, sa.String) or (
                getattr(col["type"], "length", None) == target_type.length
            ):
                return
        with op.batch_alter_table("account_mfa_totp") as batch_op:
            batch_op.alter_column(
                "secret_b32",
                type_=target_type,
                existing_nullable=False,
            )
    else:
        op.alter_column(
            "account_mfa_totp",
            "secret_b32",
            type_=target_type,
            existing_nullable=False,
        )


def _validate_existing_mfa_secrets(bind) -> None:
    """Validate key configuration and decryptability before executing any DDL.

    Checking every existing ciphertext row up front guarantees a rejected
    upgrade (missing or wrong key) leaves SQLite tables untouched so the
    operator can fix ``GEOLIBRE_SECRET_KEYS`` and retry cleanly.
    """
    ciphers = secret_ciphers()
    rows = bind.execute(
        sa.select(_mfa_totp.c.account_id, _mfa_totp.c.secret_b32).where(
            _mfa_totp.c.secret_b32.is_not(None)
        )
    ).all()
    if not rows:
        return
    if ciphers is None:
        if any(is_encrypted(value) for _account_id, value in rows):
            raise SecretKeyError(
                f"encrypted secrets are stored but {SECRET_KEYS_ENV} is not set; "
                "restore the key the database was written with"
            )
        public_url = os.getenv("GEOLIBRE_PUBLIC_URL", "http://localhost:8000")
        plaintext_allowed = not is_production_url(public_url) and plaintext_secrets_enabled()
        if not plaintext_allowed:
            raise SecretKeyError(
                f"set {SECRET_KEYS_ENV} before upgrading: {len(rows)} account TOTP MFA "
                "secret(s) would stay unencrypted. Only loopback development may "
                "opt out with GEOLIBRE_ALLOW_PLAINTEXT_SECRETS=1"
            )
        logger.warning(
            "%s is not set; leaving %d development account TOTP MFA secret(s) unencrypted",
            SECRET_KEYS_ENV,
            len(rows),
        )
        return
    for account_id, value in rows:
        if is_encrypted(value):
            try:
                decrypt_secret(value)
            except SecretKeyError as exc:
                raise SecretKeyError(
                    f"a stored secret cannot be decrypted with any key in {SECRET_KEYS_ENV} "
                    f"for account_mfa_totp row {account_id!r}. Restore the original key "
                    "before retrying the migration."
                ) from exc


def upgrade() -> None:
    """Widen and encrypt TOTP secrets and add oauth_authorization_codes.requested_max_age."""
    if context.is_offline_mode():
        raise SecretKeyError(
            "account TOTP MFA secret encryption requires an online migration; "
            "SQL generation cannot read and encrypt the stored values"
        )
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    has_mfa_table = inspector.has_table("account_mfa_totp")

    if has_mfa_table:
        _validate_existing_mfa_secrets(bind)

    if inspector.has_table("oauth_authorization_codes"):
        if "requested_max_age" not in _column_names(inspector, "oauth_authorization_codes"):
            # On SQLite, explicitly open a driver transaction when none is active
            # so adding requested_max_age and invalidating pre-upgrade pending
            # consent interactions commit or roll back atomically.
            driver_conn = (
                bind.connection.driver_connection if bind.dialect.name == "sqlite" else None
            )
            started_tx = False
            try:
                if driver_conn is not None and not getattr(driver_conn, "in_transaction", False):
                    bind.exec_driver_sql("BEGIN")
                    started_tx = True
                op.add_column(
                    "oauth_authorization_codes",
                    sa.Column("requested_max_age", sa.Integer(), nullable=True),
                )
                bind.execute(
                    sa.text(
                        "UPDATE oauth_authorization_codes "
                        "SET consumed_at = :now_ts "
                        "WHERE approved_at IS NULL AND consumed_at IS NULL"
                    ),
                    {"now_ts": int(time.time())},
                )
                if started_tx:
                    bind.exec_driver_sql("COMMIT")
            except Exception:
                if started_tx:
                    bind.exec_driver_sql("ROLLBACK")
                raise

    if not has_mfa_table:
        return

    _alter_mfa_secret_column(bind, sa.Text())
    reencrypt_stored_secrets(
        bind,
        _mfa_totp,
        _mfa_totp.c.secret_b32,
        pk_column=_mfa_totp.c.account_id,
    )


def downgrade() -> None:
    """Decrypt TOTP secrets back to plaintext and drop requested_max_age.

    Warning: downgrading decrypts every ``account_mfa_totp.secret_b32`` value
    and stores it as unencrypted plaintext at rest so older server releases can
    read existing MFA enrollments.
    """
    if context.is_offline_mode():
        raise SecretKeyError(
            "account TOTP MFA secret decryption requires an online migration; "
            "SQL generation cannot read and decrypt the stored values"
        )
    bind = op.get_bind()
    inspector = sa.inspect(bind)

    if inspector.has_table("account_mfa_totp"):
        rows = bind.execute(sa.select(_mfa_totp.c.account_id, _mfa_totp.c.secret_b32)).all()
        for account_id, value in rows:
            if is_encrypted(value):
                bind.execute(
                    sa.update(_mfa_totp)
                    .where(_mfa_totp.c.account_id == account_id)
                    .values(secret_b32=decrypt_secret(value))
                )
        _alter_mfa_secret_column(bind, sa.String(length=64))

    if inspector.has_table("oauth_authorization_codes"):
        if "requested_max_age" in _column_names(inspector, "oauth_authorization_codes"):
            op.drop_column("oauth_authorization_codes", "requested_max_age")
