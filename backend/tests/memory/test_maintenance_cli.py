"""Reopen an isolated database in a fresh interpreter at every maintenance boundary."""
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys

from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.database import Base
from app.domain.memory_event_models import MemoryBudget, MemoryGuard
from app.domain.models import MemoryRecord
from app.services.memory_governance import Owner, digest


def test_maintenance_restart_and_external_barrier(tmp_path):
    path = tmp_path / "fixture.db"
    target = f"sqlite:///{path.as_posix()}"
    owner = Owner("tenant", "workspace", "actor")
    engine = create_engine(target)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        for key in ("a", "b"):
            db.add(MemoryRecord(id=key, title=key, content_hash=key, relative_path="", tenant_id="tenant",
                                workspace_id="workspace", subject_user_id="actor", lifecycle_status="retracted"))
        db.commit()
    engine.dispose()

    def command(name, *args, succeeds=True):
        script = Path(__file__).resolve().parents[2] / "scripts" / "memory_maintenance.py"
        env = {**os.environ, "LG_MEMORY_MAINTENANCE_URL": target, "LEARNGRAPH_ENV": "test",
               "LEARNGRAPH_DATABASE_URL": "sqlite:///:memory:", "LEARNGRAPH_SECRET_PROVIDER": "environment"}
        run = subprocess.run([sys.executable, str(script), name, "--tenant", "tenant", "--workspace", "workspace",
            "--subject", "actor", "--batch", "1", *args], cwd=tmp_path, env=env, text=True, capture_output=True, timeout=90)
        assert (run.returncode == 0) is succeeds, run.stderr
        print(name, run.returncode, run.stdout.strip())
        return json.loads(run.stdout) if succeeds else run.stderr

    before = sha256(path.read_bytes()).hexdigest()
    assert command("preview")["counts"]["revoked"] == 2
    assert "--apply" in command("resume", succeeds=False)
    assert sha256(path.read_bytes()).hexdigest() == before
    assert not command("resume", "--apply")["complete"]
    report = command("resume", "--apply", "--pages", "2")
    assert report["complete"] and report["counts"]["scanned"] == 1
    ledger = tmp_path / "external.json"
    receipt = command("ledger", "--apply", "--file", ledger)
    assert command("restrict", "--apply")["phase"] == "restricted"
    assert "digest" in command("restore", "--apply", "--file", ledger, "--trusted-digest", "wrong", succeeds=False)
    with Session(engine) as db:
        assert db.get(MemoryGuard, owner.key).phase == "restricted"
    assert command("restore", "--apply", "--file", ledger, "--trusted-digest", receipt["digest"])["phase"] == "serving"
    dimensions = ("cpu_us", "reads", "writes", "wal_bytes", "disk_bytes", "peak_bytes")
    from app.services.memory_budget import budget_day
    payload = {"format": "lg-measured-replacement/v1", "scope": owner.key, "source": "synthetic-test", "day": budget_day(),
        "workload": "fixture", "before": dict.fromkeys(dimensions, 10), "after": dict.fromkeys(dimensions, 4),
        "bound": dict.fromkeys(dimensions, 3)}
    ticket = tmp_path / "ticket.json"
    ticket.write_text(json.dumps(payload), encoding="utf-8")
    args = ["--apply", "--file", ticket, "--trusted-digest", digest(payload)]
    assert command("replacement", *args)["local_tickets"] == 2
    assert command("replacement", *args)["local_tickets"] == 0
    with Session(engine) as db:
        for key in [owner.key, "instance"]:
            assert db.get(MemoryBudget, key).limits["operator_slots"] == 2
    engine.dispose()
