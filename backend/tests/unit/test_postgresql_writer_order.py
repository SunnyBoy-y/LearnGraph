from sqlalchemy import create_engine, event

from app.core.database_routing import install_postgres_writer_order


def test_invalidated_rollback_does_not_reconnect_from_the_writer_callback():
    engine = create_engine("sqlite:///:memory:")
    connected = []
    event.listen(engine, "connect", lambda *args: connected.append(True))
    install_postgres_writer_order(engine)
    try:
        with engine.connect() as connection:
            connection.exec_driver_sql("SELECT 1")
            connection.info["_lg_pg_writer"] = True
            connection.invalidate()
            assert connection.invalidated
            connection.rollback()
            assert connection.invalidated and len(connected) == 1
            assert connection.exec_driver_sql("SELECT 1").scalar_one() == 1
            assert len(connected) == 2 and "_lg_pg_writer" not in connection.info
    finally:
        engine.dispose()


def test_healthy_commit_and_savepoint_rollback_clear_the_cached_writer_flag():
    engine = create_engine("sqlite:///:memory:")
    install_postgres_writer_order(engine)
    try:
        with engine.connect() as connection:
            connection.exec_driver_sql("SELECT 1")
            connection.info["_lg_pg_writer"] = True
            savepoint = connection.begin_nested()
            savepoint.rollback()
            assert "_lg_pg_writer" not in connection.info
            connection.info["_lg_pg_writer"] = True
            connection.commit()
            assert "_lg_pg_writer" not in connection.info
    finally:
        engine.dispose()
