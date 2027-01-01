from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.timeline_tokens import install_tokens, read_token, tokens_installed


def test_upgrade_external_writes_snapshot_and_schema_repair(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'old.db'}")
    with engine.begin() as conn:
        conn.exec_driver_sql('PRAGMA journal_mode=WAL')
        conn.exec_driver_sql('CREATE TABLE chat_sessions(id TEXT PRIMARY KEY, workspace_id TEXT, parent_session_id TEXT)')
        conn.exec_driver_sql('CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, content TEXT)')
        conn.exec_driver_sql("INSERT INTO chat_sessions VALUES('s','w',NULL),('t','w',NULL),('child','w','s')")
        conn.exec_driver_sql("INSERT INTO messages VALUES('m','s','before')")
        assert not tokens_installed(conn)
        install_tokens(conn)
        assert tokens_installed(conn)

    def token(sid, workspace='w'):
        with Session(engine) as session:
            return read_token(session, workspace, sid)

    s, t = token('s'), token('t')
    assert s and t and s != t and token('s', 'other') is None and token('child') is None
    with Session(engine) as session:
        assert read_token(session, 'w', 's') == s
        with engine.begin() as conn:
            conn.exec_driver_sql("UPDATE messages SET session_id='t',content='after' WHERE id='m'")
        assert session.connection().exec_driver_sql('SELECT content FROM messages').scalar_one() == 'before'
    assert token('s') != s and token('t') != t
    s, t = token('s'), token('t')
    with engine.begin() as conn:
        conn.exec_driver_sql("INSERT OR REPLACE INTO messages VALUES('m','s','replace')")
    assert token('s') != s and token('t') != t
    s = token('s')
    with engine.begin() as conn:
        install_tokens(conn)
    assert token('s') == s
    with engine.begin() as conn:
        conn.exec_driver_sql('DROP TRIGGER _lg_timeline_update')
        conn.exec_driver_sql("UPDATE messages SET content='untracked'")
    assert token('s') is None
    with engine.begin() as conn:
        install_tokens(conn)
    assert token('s') and token('s') != s
    with engine.begin() as conn:
        conn.exec_driver_sql("DELETE FROM chat_sessions WHERE id='s'")
        assert not conn.exec_driver_sql("SELECT 1 FROM _lg_timeline_tokens WHERE session_id='s'").first()
    engine.dispose()
