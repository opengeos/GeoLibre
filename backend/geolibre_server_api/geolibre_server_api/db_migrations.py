"""Idempotent SQLite and PostgreSQL schema upgrade routines for GeoLibre Server API."""

from __future__ import annotations

from sqlalchemy import inspect, text
from sqlalchemy.engine import Connection


def postgresql_upgrade_statements() -> list[str]:
    """Return idempotent DDL for databases created by pre-organization releases."""
    return [
        "ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email VARCHAR(320)",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_accounts_email ON accounts (email)",
        "ALTER TABLE projects ADD COLUMN IF NOT EXISTS organization_id VARCHAR(36)",
        "ALTER TABLE projects ADD COLUMN IF NOT EXISTS created_by_id VARCHAR(36)",
        "ALTER TABLE projects ADD COLUMN IF NOT EXISTS delete_protected "
        "BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE projects ADD COLUMN IF NOT EXISTS share_role VARCHAR(8) "
        "NOT NULL DEFAULT 'edit'",
        "ALTER TABLE projects ADD COLUMN IF NOT EXISTS share_expires_at VARCHAR(32)",
        "ALTER TABLE projects ADD COLUMN IF NOT EXISTS share_password_hash VARCHAR(200)",
        "ALTER TABLE projects ALTER COLUMN visibility TYPE VARCHAR(16)",
        "ALTER TABLE projects ALTER COLUMN owner_id DROP NOT NULL",
        "UPDATE projects SET created_by_id = owner_id WHERE created_by_id IS NULL",
        "CREATE INDEX IF NOT EXISTS ix_projects_owner_id ON projects (owner_id)",
        "CREATE INDEX IF NOT EXISTS ix_projects_organization_id ON projects (organization_id)",
        "CREATE INDEX IF NOT EXISTS ix_projects_created_by_id ON projects (created_by_id)",
        "CREATE INDEX IF NOT EXISTS ix_projects_updated_at ON projects (updated_at)",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_project_org_slug_idx "
        "ON projects (organization_id, slug)",
        """
        DO $$
        DECLARE constraint_name text;
        BEGIN
          FOR constraint_name IN
            SELECT c.conname
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid
              AND a.attnum = ANY (c.conkey)
            WHERE c.conrelid = 'projects'::regclass
              AND c.contype = 'f'
              AND a.attname = 'owner_id'
              AND c.confdeltype <> 'n'
          LOOP
            EXECUTE format('ALTER TABLE projects DROP CONSTRAINT %I', constraint_name);
          END LOOP;
          IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid
              AND a.attnum = ANY (c.conkey)
            WHERE c.conrelid = 'projects'::regclass
              AND c.contype = 'f'
              AND a.attname = 'owner_id'
          ) THEN
            ALTER TABLE projects ADD CONSTRAINT fk_projects_owner_id
              FOREIGN KEY (owner_id) REFERENCES accounts(id) ON DELETE SET NULL;
          END IF;
        END $$
        """,
        """
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid
              AND a.attnum = ANY (c.conkey)
            WHERE c.conrelid = 'projects'::regclass
              AND c.contype = 'f'
              AND a.attname = 'created_by_id'
          ) THEN
            ALTER TABLE projects ADD CONSTRAINT fk_projects_created_by_id
              FOREIGN KEY (created_by_id) REFERENCES accounts(id) ON DELETE SET NULL;
          END IF;
          IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid
              AND a.attnum = ANY (c.conkey)
            WHERE c.conrelid = 'projects'::regclass
              AND c.contype = 'f'
              AND a.attname = 'organization_id'
          ) THEN
            ALTER TABLE projects ADD CONSTRAINT fk_projects_organization_id
              FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL;
          END IF;
        END $$
        """,
        """
        UPDATE group_members AS member
        SET role = 'manager'
        FROM groups AS owning_group
        WHERE member.group_id = owning_group.id
          AND member.role = 'owner'
          AND member.account_id <> owning_group.owner_id
        """,
        """
        UPDATE group_members AS member
        SET role = 'owner', status = 'accepted'
        FROM groups AS owning_group
        WHERE member.group_id = owning_group.id
          AND member.account_id = owning_group.owner_id
        """,
        """
        CREATE UNIQUE INDEX IF NOT EXISTS uq_group_accepted_owner
        ON group_members (group_id)
        WHERE role = 'owner' AND status = 'accepted'
        """,
        "ALTER TABLE oauth_authorization_codes ADD COLUMN IF NOT EXISTS authenticated_at INTEGER",
        """
        DO $$
        DECLARE target_table regclass;
        BEGIN
          target_table := to_regclass('oauth_authorization_codes');
          IF target_table IS NOT NULL AND NOT EXISTS (
            SELECT 1
            FROM pg_attribute
            WHERE attrelid = target_table
              AND attname = 'requested_max_age'
              AND NOT attisdropped
          ) THEN
            EXECUTE format(
              'ALTER TABLE %s ADD COLUMN requested_max_age INTEGER',
              target_table
            );
            EXECUTE format(
              'UPDATE %s SET consumed_at = EXTRACT(EPOCH FROM NOW())::INTEGER '
              'WHERE approved_at IS NULL AND consumed_at IS NULL',
              target_table
            );
          END IF;
        END $$
        """,
        "ALTER TABLE oauth_sessions ADD COLUMN IF NOT EXISTS authenticated_at INTEGER",
        "ALTER TABLE federated_identities ADD COLUMN IF NOT EXISTS claimed_username VARCHAR(255)",
        "ALTER TABLE federated_identities ADD COLUMN IF NOT EXISTS claimed_email VARCHAR(320)",
        """
        DO $$
        DECLARE target_table regclass;
        BEGIN
          target_table := to_regclass('account_mfa_totp');
          IF target_table IS NOT NULL AND EXISTS (
            SELECT 1
            FROM pg_attribute
            WHERE attrelid = target_table
              AND attname = 'secret_b32'
              AND NOT attisdropped
              AND format_type(atttypid, atttypmod) <> 'text'
          ) THEN
            EXECUTE format(
              'ALTER TABLE %s ALTER COLUMN secret_b32 TYPE TEXT',
              target_table
            );
          END IF;
        END $$
        """,
    ]


def upgrade_postgresql_schema(bind) -> None:
    if isinstance(bind, Connection):
        for statement in postgresql_upgrade_statements():
            bind.execute(text(statement))
        return
    with bind.begin() as connection:
        for statement in postgresql_upgrade_statements():
            connection.execute(text(statement))


def upgrade_sqlite_schema(bind) -> None:
    """Add nullable columns introduced after the initial SQLite release.

    SQLAlchemy's create_all creates new tables but deliberately does not alter
    existing ones. These additive changes keep old installations bootable; a
    fresh database still receives the complete constraints from the models.
    Accepts either a SQLAlchemy ``Engine`` or an active ``Connection`` (for
    Alembic migrations running inside an existing transaction).
    """
    inspector = inspect(bind)
    tables = set(inspector.get_table_names())
    additions = {
        "accounts": [("email", "VARCHAR(320)")],
        "federated_identities": [
            ("claimed_username", "VARCHAR(255)"),
            ("claimed_email", "VARCHAR(320)"),
        ],
        "oauth_authorization_codes": [
            ("authenticated_at", "INTEGER"),
            ("requested_max_age", "INTEGER"),
        ],
        "oauth_sessions": [("authenticated_at", "INTEGER")],
        "projects": [
            ("organization_id", "VARCHAR(36)"),
            ("created_by_id", "VARCHAR(36)"),
            ("delete_protected", "BOOLEAN NOT NULL DEFAULT 0"),
            ("share_role", "VARCHAR(8) NOT NULL DEFAULT 'edit'"),
            ("share_expires_at", "VARCHAR(32)"),
            ("share_password_hash", "VARCHAR(200)"),
        ],
    }

    def _apply_additive(connection: Connection) -> None:
        for table_name, columns in additions.items():
            if table_name not in tables:
                continue
            existing = {column["name"] for column in inspector.get_columns(table_name)}
            for column_name, column_type in columns:
                if column_name not in existing:
                    if (
                        table_name == "oauth_authorization_codes"
                        and column_name == "requested_max_age"
                    ):
                        # Explicitly begin a SQLite transaction when none is active so
                        # adding the column and invalidating pre-upgrade pending
                        # consent interactions commit or roll back atomically.
                        driver_conn = connection.connection.driver_connection
                        started_tx = False
                        try:
                            if not getattr(driver_conn, "in_transaction", False):
                                connection.exec_driver_sql("BEGIN")
                                started_tx = True
                            connection.execute(
                                text(
                                    f"ALTER TABLE {table_name} "
                                    f"ADD COLUMN {column_name} {column_type}"
                                )
                            )
                            connection.execute(
                                text(
                                    "UPDATE oauth_authorization_codes "
                                    "SET consumed_at = CAST(strftime('%s', 'now') AS INTEGER) "
                                    "WHERE approved_at IS NULL AND consumed_at IS NULL"
                                )
                            )
                            if started_tx:
                                connection.exec_driver_sql("COMMIT")
                        except Exception:
                            if started_tx:
                                connection.exec_driver_sql("ROLLBACK")
                            raise
                    else:
                        connection.execute(
                            text(f"ALTER TABLE {table_name} ADD COLUMN {column_name} {column_type}")
                        )
            if table_name == "projects" and "organization_id" not in existing:
                connection.execute(
                    text(
                        "CREATE UNIQUE INDEX IF NOT EXISTS uq_project_org_slug_idx "
                        "ON projects (organization_id, slug)"
                    )
                )
            if table_name == "projects" and "created_by_id" not in existing:
                connection.execute(text("UPDATE projects SET created_by_id = owner_id"))
        if "projects" in tables:
            connection.execute(
                text(
                    "CREATE INDEX IF NOT EXISTS ix_projects_organization_id "
                    "ON projects (organization_id)"
                )
            )
            connection.execute(
                text(
                    "CREATE INDEX IF NOT EXISTS ix_projects_created_by_id "
                    "ON projects (created_by_id)"
                )
            )
        if "accounts" in tables:
            connection.execute(
                text("CREATE UNIQUE INDEX IF NOT EXISTS uq_accounts_email ON accounts (email)")
            )
        if "group_members" in tables:
            connection.execute(
                text(
                    "UPDATE group_members SET role = 'manager' "
                    "WHERE role = 'owner' AND EXISTS ("
                    "SELECT 1 FROM groups WHERE groups.id = group_members.group_id "
                    "AND groups.owner_id <> group_members.account_id)"
                )
            )
            connection.execute(
                text(
                    "UPDATE group_members SET role = 'owner', status = 'accepted' "
                    "WHERE EXISTS (SELECT 1 FROM groups "
                    "WHERE groups.id = group_members.group_id "
                    "AND groups.owner_id = group_members.account_id)"
                )
            )
            connection.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS uq_group_accepted_owner "
                    "ON group_members (group_id) "
                    "WHERE role = 'owner' AND status = 'accepted'"
                )
            )

    if isinstance(bind, Connection):
        _apply_additive(bind)
    else:
        with bind.begin() as connection:
            _apply_additive(connection)

    inspector = inspect(bind)
    if "projects" not in tables:
        return
    owner_column = next(
        column for column in inspector.get_columns("projects") if column["name"] == "owner_id"
    )
    owner_foreign_key = next(
        (
            key
            for key in inspector.get_foreign_keys("projects")
            if key["constrained_columns"] == ["owner_id"]
        ),
        None,
    )
    if (
        owner_column["nullable"]
        and owner_foreign_key is not None
        and (owner_foreign_key.get("options", {}).get("ondelete", "").upper() == "SET NULL")
    ):
        return

    # SQLite cannot alter nullability or an FK action. Keep child tables in
    # place and rebuild only projects with legacy rename behavior enabled so
    # versions/project_groups continue to reference the new `projects` table.
    rebuild_statements = [
        "ALTER TABLE projects RENAME TO projects_legacy",
        """
            CREATE TABLE projects (
                id VARCHAR(36) NOT NULL PRIMARY KEY,
                owner_id VARCHAR(36) REFERENCES accounts(id) ON DELETE SET NULL,
                created_by_id VARCHAR(36) REFERENCES accounts(id) ON DELETE SET NULL,
                organization_id VARCHAR(36) REFERENCES organizations(id) ON DELETE SET NULL,
                slug VARCHAR(100) NOT NULL,
                title VARCHAR(100) NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                visibility VARCHAR(16) NOT NULL,
                tags_json TEXT NOT NULL DEFAULT '[]',
                thumbnail_type VARCHAR(20),
                views INTEGER NOT NULL DEFAULT 0,
                fork_count INTEGER NOT NULL DEFAULT 0,
                featured BOOLEAN NOT NULL DEFAULT 0,
                delete_protected BOOLEAN NOT NULL DEFAULT 0,
                share_role VARCHAR(8) NOT NULL DEFAULT 'edit',
                share_expires_at VARCHAR(32),
                share_password_hash VARCHAR(200),
                created_at VARCHAR(32) NOT NULL,
                updated_at VARCHAR(32) NOT NULL,
                CONSTRAINT uq_project_owner_slug UNIQUE (owner_id, slug),
                CONSTRAINT uq_project_org_slug UNIQUE (organization_id, slug)
            )
        """,
        """
            INSERT INTO projects (
                id, owner_id, created_by_id, organization_id, slug, title,
                description, visibility, tags_json, thumbnail_type, views,
                fork_count, featured, delete_protected, share_role, share_expires_at,
                share_password_hash, created_at, updated_at
            )
            SELECT id, owner_id, COALESCE(created_by_id, owner_id), organization_id,
                slug, title, description, visibility, tags_json, thumbnail_type,
                views, fork_count, featured, delete_protected, share_role, share_expires_at,
                share_password_hash, created_at, updated_at
            FROM projects_legacy
        """,
        "DROP TABLE projects_legacy",
        "CREATE INDEX ix_projects_owner_id ON projects (owner_id)",
        "CREATE INDEX ix_projects_created_by_id ON projects (created_by_id)",
        "CREATE INDEX ix_projects_organization_id ON projects (organization_id)",
        "CREATE INDEX ix_projects_updated_at ON projects (updated_at)",
    ]
    if isinstance(bind, Connection):
        # SQLite ignores PRAGMA foreign_keys inside an active transaction, and
        # renaming `projects` while FK enforcement is ON rewrites child FKs to
        # `projects_legacy` so the subsequent DROP fires ON DELETE CASCADE.
        if bind.execute(text("PRAGMA foreign_keys")).scalar():
            raise RuntimeError(
                "upgrade_sqlite_schema cannot rebuild legacy 'projects' on a "
                "Connection with PRAGMA foreign_keys=ON; disable foreign keys "
                "before starting the migration transaction or pass an Engine."
            )
        # Alembic's SQLite dialect sets transactional_ddl = False and Python's
        # sqlite3 driver does not implicitly open a transaction for DDL, so
        # start an explicit transaction when the DBAPI connection is idle.
        bind.execute(text("PRAGMA legacy_alter_table=ON"))
        driver_conn = bind.connection.driver_connection
        started_tx = False
        try:
            if not getattr(driver_conn, "in_transaction", False):
                bind.exec_driver_sql("BEGIN")
                started_tx = True
            for statement in rebuild_statements:
                bind.execute(text(statement))
            if started_tx:
                bind.exec_driver_sql("COMMIT")
        except Exception:
            if started_tx:
                bind.exec_driver_sql("ROLLBACK")
            raise
        finally:
            bind.execute(text("PRAGMA legacy_alter_table=OFF"))
        return

    raw = bind.raw_connection()
    try:
        cursor = raw.cursor()
        cursor.execute("PRAGMA foreign_keys=OFF")
        cursor.execute("PRAGMA legacy_alter_table=ON")
        cursor.execute("BEGIN")
        for statement in rebuild_statements:
            cursor.execute(statement)
        raw.commit()
        cursor.execute("PRAGMA foreign_keys=ON")
    except Exception:
        raw.rollback()
        raise
    finally:
        raw.close()
