from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.domain.models import AdminSetupClaim, Tenant, User


_CLAIM_ID = "initial-admin"
LOCAL_TENANT_ID = "local-tenant"


def lock_account_directory(db: Session) -> None:
    """Serialize global login-name reservations and changes of administrator access."""
    if db.get_bind().dialect.name == "sqlite":
        connection = db.connection()
        if not connection.connection.driver_connection.in_transaction:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
    else:
        db.execute(select(Tenant.id).where(Tenant.id == LOCAL_TENANT_ID).with_for_update())


def admin_setup_complete(db: Session) -> bool:
    if db.get(AdminSetupClaim, _CLAIM_ID) is not None:
        return True
    # Preserve existing installations, including a retired legacy bootstrap account.
    return db.scalar(select(User.id).where(
        User.id != "demo-user",
        (User.is_system_admin.is_(True) | (User.id == "bootstrap-admin")),
    ).limit(1)) is not None


def claim_admin_setup(db: Session) -> bool:
    """Reserve initialization in the caller's transaction; rollback releases it."""
    dialect = db.get_bind().dialect.name
    insert = {"sqlite": sqlite_insert, "postgresql": pg_insert}[dialect]
    stmt = insert(AdminSetupClaim).values(id=_CLAIM_ID).on_conflict_do_nothing(
        index_elements=[AdminSetupClaim.id],
    ).returning(AdminSetupClaim.id)
    return db.execute(stmt).scalar_one_or_none() is not None
