from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.admin_setup import admin_setup_complete, claim_admin_setup
from app.domain.models import AdminSetupClaim


def test_admin_setup_is_claimed_once_across_connections(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'setup.db').as_posix()}")
    AdminSetupClaim.__table__.create(engine)
    ready = Barrier(2)

    def claim():
        with Session(engine) as db:
            assert db.get(AdminSetupClaim, "initial-admin") is None
            ready.wait(timeout=5)
            claimed = claim_admin_setup(db)
            db.commit()
            return claimed

    try:
        with ThreadPoolExecutor(max_workers=2) as workers:
            claims = [workers.submit(claim) for _ in range(2)]
            assert sorted(result.result(timeout=10) for result in claims) == [False, True]
        with Session(engine) as db:
            assert admin_setup_complete(db)
    finally:
        engine.dispose()


def test_admin_setup_can_retry_after_rollback(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'setup.db').as_posix()}")
    AdminSetupClaim.__table__.create(engine)
    try:
        with Session(engine) as db:
            assert claim_admin_setup(db)
            db.rollback()
        with Session(engine) as db:
            assert claim_admin_setup(db)
            db.commit()
            assert admin_setup_complete(db)
    finally:
        engine.dispose()
