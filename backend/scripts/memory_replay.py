"""Offline projection workload. Run from either backend checkout, never its configured DB."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from datetime import datetime, timedelta, timezone
from time import perf_counter_ns, process_time_ns


def replay(root: Path) -> dict:
    sys.path.insert(0, str(Path.cwd()))
    os.environ.update(LEARNGRAPH_ENV="test", LEARNGRAPH_DATABASE_URL=f"sqlite:///{root.as_posix()}/engine.db",
                      LEARNGRAPH_STORAGE_ROOT=str(root / "files"), LEARNGRAPH_MEMORY_ROOT=str(root / "memory"),
                      LEARNGRAPH_SECRET_PROVIDER="environment", LEARNGRAPH_MODELS_DEV_REFRESH_ENABLED="false")
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import Session
    from app.core.database import Base
    from app.domain.models import Evidence, Workspace
    from app.domain.memory_event_models import MemoryScopeContext, StrategyMemory
    from app.services.agent_run_memory import StrategyPromotionService
    from app.services.learning_state import LearningStateProjector

    path = root / "replay.sqlite"
    engine = create_engine(f"sqlite:///{path.as_posix()}")
    with engine.connect() as conn:
        conn.exec_driver_sql("PRAGMA journal_mode=WAL")
        conn.exec_driver_sql("PRAGMA wal_autocheckpoint=0")
    Base.metadata.create_all(engine)
    cases = {"stable": "1111", "questions": "1111????", "recovery": "00001111", "decline": "11110000",
             "resolved": "000011111111", "mixed": "1111xxxx", "assisted": "0+++", "inquiry": "????"}
    workload = json.dumps(cases, sort_keys=True).encode()
    with Session(engine) as db:
        db.add(Workspace(id="w", tenant_id="t", owner_user_id="a", name="isolated"))
        for key, seq in cases.items():
            for i, ch in enumerate(seq):
                time = datetime(2026, 12, 1, tzinfo=timezone.utc) + timedelta(days=i)
                db.add(Evidence(id=f"{key}-{i}", workspace_id="w", node_id=key, source_type="conversation" if ch == "?" else "exercise",
                    summary="synthetic", confidence=1, result="observed" if ch == "?" else "correct" if ch in "1+" else "incorrect",
                    score=None if ch == "?" else float(ch in "1+"), assistance_level=float(ch == "+"),
                    created_at=time, updated_at=time, status="accepted", metadata_json={
                        "subject_user_id": "b" if ch == "x" else "a", "opportunity_id": f"{key}-{i}",
                        "item_family": str(i % 2), "variant_id": str(i), "attempt_index": 1,
                        "error_code": "diagnostic" if ch == "0" else None, "tests_error": "diagnostic"}))
        db.commit()
        db.connection().exec_driver_sql("PRAGMA wal_checkpoint(TRUNCATE)")
        db.commit()
        statements = []
        event.listen(engine, "before_cursor_execute", lambda c, cur, s, p, ctx, many: statements.append(s.split()[0]))
        tic = process_time_ns()
        samples = []
        results = {}
        for batch in range(4):
            for key in cases:
                start = perf_counter_ns()
                row = LearningStateProjector(db).rebuild_node(MemoryScopeContext("t", "a", "w"), key, head_event_id=key).state
                db.commit()
                db.refresh(row)
                samples.append((perf_counter_ns() - start) / 1e6)
                results[key] = {"score": row.mastery_score, "count": row.evidence_count, "errors": len(row.misconceptions_json)}
        strategy = StrategyMemory(tenant_id="t", workspace_id="w", subject_user_id="a", title="synthetic", head_event_id="x",
                                  successful_run_ids_json=["a", "b"], failed_run_ids_json=list(map(str, range(98))))
        db.add(strategy)
        StrategyPromotionService(db).evaluate(strategy)
        db.commit()
        strategy_state = strategy.status
        elapsed = (process_time_ns() - tic) / 1e6
        wal = Path(str(path) + "-wal").stat().st_size
    engine.dispose()
    return {"source": str(Path.cwd().name), "workloadId": hashlib.sha256(workload).hexdigest(), "cases": cases,
            "results": results, "strategy": strategy_state, "cpu_ms": elapsed, "wal_bytes": wal,
            "disk_bytes": path.stat().st_size, "sql_count": len(statements), "projection_ms": samples,
            "calls": 0, "scope": "synthetic, projection only; no provider, not answer quality"}


if __name__ == "__main__":
    with TemporaryDirectory(prefix="lg-isolated-replay-") as scratch:
        print(json.dumps(replay(Path(scratch))))
