"""ORM models for the server-side credential broker (issue #1679).

A broker credential stores an encrypted upstream API secret owned by a signed-in
account along with strict egress rules (exact upstream host + path prefix,
origin/referrer allowlist, method allowlist, per-minute rate limit, monthly
request cap, optional expiry, and revocation). Shared and embedded projects
reference the opaque ``/broker/<id>`` URL instead of carrying the secret.
"""

from __future__ import annotations

from sqlalchemy import ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from geolibre_server_api.auth_models import Base
from geolibre_server_api.secret_crypto import EncryptedText


class BrokerCredential(Base):
    """One registered upstream credential owned by an account."""

    __tablename__ = "broker_credentials"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    owner_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("accounts.id", ondelete="CASCADE"), index=True
    )
    name: Mapped[str] = mapped_column(String(100))
    upstream_base_url: Mapped[str] = mapped_column(Text)
    upstream_host: Mapped[str] = mapped_column(String(255))
    upstream_path_prefix: Mapped[str] = mapped_column(Text)
    auth_type: Mapped[str] = mapped_column(String(16))
    auth_name: Mapped[str] = mapped_column(String(64))
    auth_prefix: Mapped[str] = mapped_column(String(64), default="")
    encrypted_secret: Mapped[str | None] = mapped_column(EncryptedText(), nullable=True)
    allowed_origins: Mapped[str] = mapped_column(Text)
    allowed_methods: Mapped[str] = mapped_column(Text)
    rate_limit_per_minute: Mapped[int] = mapped_column(Integer, default=120)
    monthly_cap: Mapped[int] = mapped_column(Integer, default=50000)
    usage_month: Mapped[str] = mapped_column(String(7))
    month_requests: Mapped[int] = mapped_column(Integer, default=0)
    total_requests: Mapped[int] = mapped_column(Integer, default=0)
    expires_at: Mapped[str | None] = mapped_column(String(64), nullable=True)
    revoked_at: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[str] = mapped_column(String(64))
    updated_at: Mapped[str] = mapped_column(String(64))


BROKER_INDEXES = (
    Index(
        "ix_broker_credentials_owner_created",
        BrokerCredential.owner_id,
        BrokerCredential.created_at,
    ),
)
