from types import SimpleNamespace as NS

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.admin_setup import admin_setup_complete, claim_admin_setup
from app.core.database import Base
from app.domain.models import AdminSetupClaim, Tenant, User, Workspace
from app.services.desktop_identity import ensure_desktop_owner


@pytest.fixture
def db(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'identity.db').as_posix()}")
    with engine.begin() as schema_connection:
        # Batch fixture DDL; application operations keep their normal durability.
        schema_connection.exec_driver_sql("BEGIN")
        Base.metadata.create_all(schema_connection, tables=[model.__table__ for model in (Tenant, User, Workspace, AdminSetupClaim)])
    try:
        with Session(engine) as session:
            yield session
    finally:
        engine.dispose()


def test_new_desktop_owner_is_persisted_without_a_web_registration(db):
    settings = NS(deployment_profile="personal_desktop")
    user = ensure_desktop_owner(db, settings)
    password_hash = user.password_hash
    db.commit()
    assert user.id == "bootstrap-admin" and user.is_system_admin
    assert not user.must_change_password and user.status == "active"
    workspace = db.get(Workspace, "admin-workspace")
    assert workspace.owner_user_id == user.id
    assert workspace.workspace_kind == "personal" and admin_setup_complete(db)
    assert ensure_desktop_owner(db, settings).password_hash == password_hash
    assert len(db.scalars(select(User)).all()) == 1


def test_web_deployment_cannot_seed_a_local_admin(db):
    with pytest.raises(RuntimeError, match="desktop deployment"):
        ensure_desktop_owner(db, NS(deployment_profile="self_hosted_team"))
    assert not db.scalars(select(User)).all()


def test_disabled_owner_is_not_reactivated(db):
    settings = NS(deployment_profile="personal_desktop")
    user = ensure_desktop_owner(db, settings)
    user.status = "disabled"
    db.commit()
    with pytest.raises(RuntimeError, match="unavailable"):
        ensure_desktop_owner(db, settings)
    assert user.status == "disabled"


def test_claimed_but_removed_owner_is_not_recreated(db):
    assert claim_admin_setup(db)
    db.commit()
    with pytest.raises(RuntimeError, match="another identity"):
        ensure_desktop_owner(db, NS(deployment_profile="personal_desktop"))
    assert not db.scalars(select(User)).all()


def test_existing_non_desktop_account_is_not_adopted(db):
    db.add(User(id="registered-user", tenant_id="local-tenant", username="existing",
                username_normalized="existing", password_hash="unused", status="active"))
    db.commit()
    with pytest.raises(RuntimeError, match="another identity"):
        ensure_desktop_owner(db, NS(deployment_profile="personal_desktop"))
    assert db.get(User, "bootstrap-admin") is None
