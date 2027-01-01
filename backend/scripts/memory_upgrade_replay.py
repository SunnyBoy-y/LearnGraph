"""Build a disposable fixture with an older checkout, then upgrade or audit identical copies.

Run with the candidate backend as cwd and LG_REPLAY_BASELINE set to the old backend
source directory. All data paths are private to one TemporaryDirectory.
"""
from __future__ import annotations

from collections import Counter
from datetime import datetime, timezone, timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
from shutil import copyfile
from subprocess import run
import sys
from tempfile import TemporaryDirectory, gettempdir
from time import process_time_ns, perf_counter_ns

from sqlalchemy import create_engine, event, inspect, select, text
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool


def isolate(tmp):
    sys.path.insert(0, str(Path.cwd()))
    os.environ.update(LEARNGRAPH_ENV="test", LEARNGRAPH_DATABASE_URL=f"sqlite:///{tmp.as_posix()}/empty.db",
        LEARNGRAPH_STORAGE_ROOT=str(tmp / "storage"), LEARNGRAPH_MEMORY_ROOT=str(tmp / "memory"),
        LEARNGRAPH_SECRET_PROVIDER="environment", LEARNGRAPH_MODELS_DEV_REFRESH_ENABLED="false")

    def no_network(event, args):
        if event == "socket.connect":
            raise PermissionError("Offline replay only")
    sys.addaudithook(no_network)


def fixture(tmp):
    from app.core.database import Base, _compute_schema_checksum
    from app.core.migrations import apply_schema_migrations
    from app.domain.memory_event_models import LearningNodeState
    from app.domain.models import (ChatSession, MemoryEvidence, MemoryRecord, MemoryRevision, Message,
                                   Workspace, WorkspaceSetting)
    # Register the historical checkout's entire model catalog before its first DDL.
    _compute_schema_checksum()
    engine = create_engine(f"sqlite:///{tmp.as_posix()}/legacy.db")
    with engine.begin() as conn:
        Base.metadata.create_all(conn)
        apply_schema_migrations(conn)
        assert not inspect(conn).has_table("memory_guards")
        assert "performance_json" not in LearningNodeState.__table__.c
        version = conn.scalar(text("SELECT revision FROM schema_revisions WHERE revision='v1.36.0'"))
        assert version
    with Session(engine) as db:
        db.add(Workspace(id="w", tenant_id="t", owner_user_id="a", name="isolated"))
        db.add(WorkspaceSetting(workspace_id="w", key="memory.shared_policy", value={"workspace_enabled": True}))
        db.add(ChatSession(id="s", workspace_id="w", title="history", memory_enabled=True))
        db.flush()
        for i in range(50):
            key, ref, ev = f"row-{i:03}", f"statement-{i:03}", f"ev-{i:03}"
            value = f"我在学习第{i}章的数据库原理。"
            source = value if i % 4 else f"我在学习第{i}章的离散数学。"
            content_hash = sha256(("课程\0"+value).encode()).hexdigest()
            at = datetime(2026, 11, 1, tzinfo=timezone.utc)+timedelta(days=i % 28)
            db.add(Message(id=ref, workspace_id="w", session_id="s", role="user", status="completed",
                content=source, created_at=at, updated_at=at))
            db.add(MemoryEvidence(id=ev, workspace_id="w", source_kind="user_statement", source_id=ref,
                message_id=ref, authorship="user", profile_eligible=True, observed_at=at, excerpt=source,
                content_hash=sha256(source.encode()).hexdigest()))
            db.add(MemoryRecord(id=key, workspace_id="w", tenant_id="t", subject_user_id="a" if i < 48 else "b",
                conversation_id="s", source="draft:memory_extraction", title="课程", relative_path="", content_hash=content_hash,
                evidence_ids=[ev], record_kind="semantic_memory", structured_payload={"source_quote": value},
                confirmation_count=1, assertion_type="explicit", summary_eligibility="durable", created_at=at, updated_at=at))
            db.flush()
            db.add(MemoryRevision(memory_id=key, workspace_id="w", revision=1, operation="ADD", title="课程", content=value,
                                  content_hash=content_hash, actor_id="system:memory-extraction", is_active=True))
        db.commit()
    engine.dispose()


def measure(tmp, scenario):
    from scripts.memory_package_replay import peak_rss, open_metered
    from app.core.migrations import apply_schema_migrations
    from app.domain.memory_event_models import MemoryDecision, MemoryBudget, MemoryReceipt
    from app.domain.models import MemoryRecord, WorkspaceSetting
    from app.services import memory_upgrade as upgrade, memory_dream as dream
    from app.services.memory_governance import Owner, lock_guard
    dest = tmp/(scenario+".db")
    copyfile(tmp/"legacy.db", dest)
    dbapi, meter = open_metered(dest)
    dbapi.execute("PRAGMA journal_mode=WAL")
    dbapi.execute("PRAGMA wal_autocheckpoint=0")
    engine = create_engine("sqlite://", creator=lambda: dbapi, poolclass=StaticPool)
    owner = Owner("t", "w", "a")
    sql = Counter()

    @event.listens_for(engine, "before_cursor_execute")
    def observe(connection, cursor, statement, *args):
        sql[statement.split()[0]] += 1

    def sample():
        pages = meter()
        return {"cpu_ms": process_time_ns()/1e6, "elapsed_ms": perf_counter_ns()/1e6, "sql": dict(sql),
                "db_read_pages": pages["misses"] if pages else None, "db_write_pages": pages["writes"] if pages else None,
                "wal_bytes": sum(f.stat().st_size for f in tmp.glob(dest.name+"-wal")), "disk_bytes": dest.stat().st_size,
                "db_and_sidecars": sum(f.stat().st_size for f in tmp.glob(dest.name+"*")), "peak_rss_bytes": peak_rss()}

    samples = {"start": sample()}
    with engine.begin() as conn:
        apply_schema_migrations(conn)
        apply_schema_migrations(conn)
        assert conn.scalar(text("SELECT count(*) FROM schema_revisions WHERE revision='v1.37.0'")) == 1
        assert "performance_json" in {c["name"] for c in inspect(conn).get_columns("learning_node_states")}
    samples["schema"] = sample()
    result = {"scenario": scenario, "samples": samples, "fixture": sha256((tmp/"legacy.db").read_bytes()).hexdigest()}
    if scenario == "upgrade":
        with Session(engine) as db:
            preview = upgrade.counts(upgrade.preview(db, owner))
            assert preview["scanned"] == 48 and preview["reclassified"] == 36 and preview["blocked"] == 12, preview
        samples["preview"] = sample()
        assert samples["schema"]["db_write_pages"] == samples["preview"]["db_write_pages"]
        pages = []
        for _ in range(9):
            with Session(engine) as db:
                page = upgrade.resume(db, owner, page_size=8)
                pages.append(page)
            samples[f"page-{len(pages)}"] = sample()
            if page["phase"] == "serving":
                break
        actual = sum((Counter(p["counts"]) for p in pages), Counter())
        assert actual == Counter(preview) and pages[-1]["phase"] == "serving"
        with Session(engine) as db:
            again = upgrade.resume(db, owner, page_size=8, max_pages=8)
            assert again["counts"]["unchanged"] == 48
            assert len(db.scalars(select(MemoryDecision)).all()) == 48
            assert not db.get(MemoryRecord, "row-048").auto_recall_suppressed
            from app.domain.memory_event_models import MemorySearchDocument, MemoryScopeContext
            from app.services.memory_retrieval import MemoryHybridRetriever
            indexed = set(db.scalars(select(MemorySearchDocument.target_id)))
            assert indexed == {f"row-{i:03}" for i in range(48) if i % 4}
            hits = MemoryHybridRetriever(db).search(MemoryScopeContext("t", "a", "w"), "数据库原理", top_k=8)
            selected = {item.target_id for item in hits.candidates}
            assert selected and selected <= indexed, hits.excluded
            result.update(indexed=len(indexed), matched=len(selected))
        result.update(preview=preview, applied=dict(actual), reentry=again, pages=pages)
    else:
        with Session(engine) as db:
            setting = db.scalars(select(WorkspaceSetting).where(WorkspaceSetting.key == "memory.shared_policy")).one()
            setting.value = {**setting.value, "dream_enabled": scenario == "enabled"}
            lock_guard(db, owner)
            for key in [owner.key, "instance"]:
                db.add(MemoryBudget(id=key, limits={"operator_slots": 64, "root_reads": 1024, "write_slots": 64}))
            db.commit()
        samples["funded_fixture"] = sample()
        actions = []
        for i in range(64):
            with Session(engine) as db:
                outcome = dream.dream_tick(db)
                actions.append(outcome)
                if outcome == "idle":
                    break
        samples["settled"] = sample()
        with Session(engine) as db:
            blocked = set(db.scalars(select(MemoryRecord.id).where(MemoryRecord.auto_recall_suppressed.is_(True))))
            expected = {f"row-{i:03}" for i in range(0, 48, 4)} if scenario == "enabled" else set()
            assert blocked == expected, (blocked, actions)
            assert actions[-1] == "idle"
            retained = set(db.scalars(select(MemoryRecord.id).where(MemoryRecord.subject_user_id == "a",
                MemoryRecord.auto_recall_suppressed.is_(False), MemoryRecord.lifecycle_status == "active")))
            legal = {f"row-{i:03}" for i in range(48) if i % 4}
            assert legal <= retained
            result.update(actions=dict(Counter(actions)), withdrawn=len(blocked), valid_retained=len(legal & retained),
                          receipts=len(db.scalars(select(MemoryReceipt.id)).all()), spent=db.get(MemoryBudget, owner.key).spent)
        samples["before_idle"] = sample()
        for _ in range(8):
            with Session(engine) as db:
                assert dream.dream_tick(db) == "idle"
        samples["after_idle"] = sample()
        assert samples["after_idle"]["db_write_pages"] == samples["before_idle"]["db_write_pages"]
    samples["end"] = sample()
    dbapi.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
    result["stable_bytes"] = dest.stat().st_size
    result["peak_db_and_sidecars"] = max(v["db_and_sidecars"] for v in samples.values())
    assert dbapi.execute("PRAGMA quick_check(1)").fetchone()[0] == "ok"
    engine.dispose()
    return result


if __name__ == "__main__":
    if len(sys.argv) > 1:
        tmp = Path(sys.argv[1]).resolve(strict=True)
        if not tmp.name.startswith("lg-upgrade-synthetic-") or tmp.parent != Path(gettempdir()).resolve():
            raise SystemExit("Only private synthetic fixtures are allowed")
        isolate(tmp)
        if sys.argv[2] == "fixture":
            if (tmp/"legacy.db").exists():
                raise SystemExit("Refusing to overwrite fixture")
            fixture(tmp)
        elif sys.argv[2] in {"upgrade", "enabled", "disabled"}:
            print(json.dumps(measure(tmp, sys.argv[2])))
    else:
        with TemporaryDirectory(prefix="lg-upgrade-synthetic-") as folder:
            source = Path(os.environ["LG_REPLAY_BASELINE"]).resolve(strict=True)
            cmd = [sys.executable, str(Path(__file__).resolve()), folder]
            run(cmd+["fixture"], cwd=source, check=True)
            results = []
            for label in ["upgrade", "disabled", "enabled"]:
                output = run(cmd+[label], stdout=-1, check=True)
                results.append(json.loads(output.stdout.splitlines()[-1]))
            assert len({row["fixture"] for row in results}) == 1
            print(json.dumps(results))
