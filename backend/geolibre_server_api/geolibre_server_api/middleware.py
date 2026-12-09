"""HTTP middleware and stored-secret startup checks for GeoLibre Server API."""

from __future__ import annotations

import logging
import os

from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import func, inspect, select

from geolibre_server_api.account_lifecycle import AccountMfaTotp
from geolibre_server_api.broker import BROKER_ID_PREFIX
from geolibre_server_api.broker_models import BrokerCredential
from geolibre_server_api.enterprise_models import OrganizationIdentityProvider
from geolibre_server_api.secret_crypto import (
    SECRET_KEYS_ENV,
    SecretKeyError,
    is_production_url,
    plaintext_secrets_enabled,
    reencrypt_stored_secrets,
    secret_ciphers,
    secret_storage_policy,
)

logger = logging.getLogger(__name__)


class PathCORSMiddleware:
    """Route CORS by request path.

    API routes keep the deployment's configured CORS (including its wildcard
    default). OAuth endpoints use only explicitly registered browser origins:
    registered web callbacks plus, from ``GEOLIBRE_CORS_ORIGINS``, the packaged
    Tauri origins and desktop development origins. CORS is never authorization:
    it only decides which origins may *read* cross-origin responses, and a
    wildcard API policy must not overwrite the narrow OAuth choice.

    The two CORSMiddleware instances are built from the incoming ``app`` (the
    chain this middleware wraps) rather than captured around an outer object:
    wrapping the FastAPI app itself would regenerate the full middleware stack
    -- including this dispatcher -- on every request, recursing forever.
    """

    def __init__(self, app, api_origins, api_credentials, oauth_origins):
        self.app = app
        self.api = CORSMiddleware(
            app,
            allow_origins=api_origins,
            allow_credentials=api_credentials,
            allow_methods=["*"],
            allow_headers=["Authorization", "Content-Type"],
            expose_headers=["WWW-Authenticate"],
        )
        self.oauth = CORSMiddleware(
            app,
            allow_origins=oauth_origins,
            allow_credentials=False,
            allow_methods=["*"],
            allow_headers=["Authorization", "Content-Type"],
            expose_headers=["WWW-Authenticate"],
        )

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        root_path = (scope.get("root_path") or "").rstrip("/")
        if root_path and (path == root_path or path.startswith(root_path + "/")):
            rel_path = path[len(root_path) :] or "/"
        else:
            rel_path = path
        if rel_path.startswith(f"/broker/{BROKER_ID_PREFIX}"):
            # Broker routes enforce per-registration origin allowlists and CORS.
            await self.app(scope, receive, send)
        elif rel_path.startswith("/oauth/") or rel_path.startswith(
            "/.well-known/oauth-authorization-server"
        ):
            await self.oauth(scope, receive, send)
        else:
            await self.api(scope, receive, send)


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in {"0", "false", "no", "off"}


def _env_optional_int(name: str) -> int | None:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return None
    value = int(raw.strip())
    return value if value > 0 else None


def _prepare_stored_secrets(engine, base_url: str) -> bool:
    """Validate the secret key configuration and encrypt stored secrets.

    Encrypts legacy plaintext identity-provider secrets and re-keys secrets
    written under an older key, so a database upgraded without Alembic is
    protected too. Row locks serialize rotation with provider updates.

    Args:
        engine: The SQLAlchemy engine.
        base_url: The public API URL, used to restrict the development opt-out.

    Returns:
        True when secret writes must be refused until a key is configured.

    Raises:
        RuntimeError: If the key is malformed, cannot decrypt a stored secret,
            or is required while identity-provider secrets exist.
    """
    production = is_production_url(base_url)
    plaintext_allowed = not production and plaintext_secrets_enabled()
    try:
        ciphers = secret_ciphers()
        secret_columns = (
            (
                OrganizationIdentityProvider.__table__,
                OrganizationIdentityProvider.__table__.c.client_secret,
                OrganizationIdentityProvider.__table__.c.id,
                "organization identity provider secret(s)",
            ),
            (
                BrokerCredential.__table__,
                BrokerCredential.__table__.c.encrypted_secret,
                BrokerCredential.__table__.c.id,
                "broker credential secret(s)",
            ),
            (
                AccountMfaTotp.__table__,
                AccountMfaTotp.__table__.c.secret_b32,
                AccountMfaTotp.__table__.c.account_id,
                "account TOTP MFA secret(s)",
            ),
        )
        inspector = inspect(engine)
        for table, column, pk_column, label in secret_columns:
            if not inspector.has_table(table.name):
                continue
            with engine.begin() as connection:
                if ciphers is None and not plaintext_allowed:
                    stored = connection.scalar(
                        select(func.count()).select_from(table).where(column.is_not(None))
                    )
                    if stored:
                        raise SecretKeyError(
                            f"{SECRET_KEYS_ENV} is required: {stored} {label} "
                            "are stored. Only loopback development may "
                            "opt out with GEOLIBRE_ALLOW_PLAINTEXT_SECRETS=1"
                        )
                reencrypt_stored_secrets(connection, table, column, pk_column=pk_column)
    except SecretKeyError as exc:
        engine.dispose()
        raise RuntimeError(str(exc)) from exc
    if ciphers is None:
        if plaintext_allowed:
            logger.warning(
                "%s is not set; GEOLIBRE_ALLOW_PLAINTEXT_SECRETS explicitly enables "
                "unencrypted identity-provider secrets for loopback development",
                SECRET_KEYS_ENV,
            )
        else:
            logger.warning(
                "%s is not set; storing identity-provider client secrets is disabled",
                SECRET_KEYS_ENV,
            )
    return ciphers is None and not plaintext_allowed


class SecretStoragePolicyMiddleware:
    """Apply the app's storage URL without wrapping streamed receive errors."""

    def __init__(self, app, public_url: str) -> None:
        """Retain the application and its effective public URL.

        Args:
            app: The downstream ASGI application.
            public_url: The URL selected by the application factory.
        """
        self.app = app
        self.public_url = public_url

    async def __call__(self, scope, receive, send) -> None:
        """Scope route handlers and their worker threads to this app's policy.

        Args:
            scope: The ASGI connection scope.
            receive: The incoming ASGI message callback.
            send: The outgoing ASGI message callback.
        """
        with secret_storage_policy(self.public_url):
            await self.app(scope, receive, send)
