"""Continue a passed, owned PostgreSQL fixture with update-recovery faults.

Run after postgresql_roundtrip --keep. All Docker access uses its isolation gate.
The caller can then remove the owned fixture using the same guarded agent.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import threading
import uuid
from unittest.mock import patch

from updater.agent import TERMINAL, UpdateError, atomic_json, now
from updater.tests.docker_isolation import require, validate_fixture
from updater.tests.postgresql_roundtrip import FixtureAgent, wait_until

ROWS = """import json
from sqlalchemy import select
from app.core.database import SessionLocal
from app.domain.models import ChatSession
with SessionLocal() as db:
    print(json.dumps(sorted(db.scalars(select(ChatSession.id)).all())))
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    args = parser.parse_args()
    root = args.root.resolve()
    marker, _ = validate_fixture(root)
    report = json.loads((root / "verification.json").read_text(encoding="utf-8"))
    require(report.get("passed") is True and report.get("project") == marker["project"], "passed native fixture required")
    report["recovery_passed"] = False
    agent = FixtureAgent(root, "LearnGraph/UpdateFixture", marker["image"], ["compose.json"], timeout=100)
    require(not agent.active(), "fixture still has a live update")
    services = agent.services()
    require("preview" in services, "separate preview fixture required")
    images = {tag: agent.image_info(marker["image"] + ":" + tag)["Id"] for tag in ("v1.0.0", "v1.1.0", "v1.2.0")}
    app = agent.containers()["app"]["Id"]
    rows = agent.command(["exec", app, "learngraph-entrypoint", "python", "-c", ROWS])
    checks = []

    def record(message):
        checks.append(message)
        report["recovery_checks"] = checks
        (root / "verification.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(message, flush=True)

    def pending(previous, target):
        app = agent.containers()["app"]["Id"]
        job = {"id": uuid.uuid4().hex[:24], "kind": "update", "created_at": now(),
               "target_version": target, "previous_version": previous,
               "previous_images": dict.fromkeys(services, images[previous]),
               "target_images": dict.fromkeys(services, images[target]),
               "database": agent.database_status(agent.containers()["app"]),
               "compose_project": marker["project"], "maintenance_reserved": True}
        agent.state["jobs"].append(job)
        agent.phase(job, "preparing", "isolated recovery fault fixture")
        agent.maintenance(app, "reserve", "--owner", job["id"])
        agent.phase(job, "applying", "isolated recovery fault fixture")
        return job

    # Model a source rebuild performed without the old private image selection.
    atomic_json(agent.override, {"services": {}})
    agent.compose(["up", "-d", "--no-deps", "--no-build", "--wait", "--wait-timeout", "160", *services], 240)
    before = {name: item["Id"] for name, item in agent.containers().items()}
    old = pending("v1.1.0", "v1.2.0")
    agent.write_images(old["target_images"])
    agent.recover()
    require(old["status"] == "failed" and old.get("external_deployment_reconciled") and not agent.active(), "rebuilt deployment not reconciled")
    require({name: item["Id"] for name, item in agent.containers().items()} == before, "healthy external containers were replaced")
    agent.verify_configuration(agent.containers())
    require((agent.private / (old["id"] + "-superseded-compose.json")).is_file(), "stale selection was not archived")
    record("healthy source-style redeployment adopted without replacing containers; stale image selection archived and real maintenance lock released")

    agent.state["releases"] = [{"version": "v1.1.0"}]
    agent.save()
    job = agent.submit(target="v1.1.0", request_id=uuid.uuid4().hex)
    complete = wait_until(lambda: agent.state["jobs"][-1] if agent.state["jobs"][-1]["id"] == job["id"]
                          and agent.state["jobs"][-1]["status"] in TERMINAL and not agent.active() else None, timeout=360)
    require(complete["status"] == "succeeded", "next update blocked after source repair")
    record("a subsequent real PostgreSQL-backed update succeeds after source repair")

    missing = pending("v1.1.0", "v1.2.0")
    preview = agent.containers()["preview"]["Id"]
    agent.command(["rm", "-f", preview])
    with patch.object(agent, "replace", side_effect=UpdateError("Injected transient Docker failure", 503)):
        agent.recover()
    require(missing["status"] == "rollback_failed" and missing["maintenance_reserved"] and agent.active(), "failed recovery lost its reservation")
    missing["recovery_retry_at"] = 0
    stop = threading.Event()
    worker = threading.Thread(target=agent.poll, args=(stop, 3600), daemon=True)
    worker.start()
    try:
        wait_until(lambda: missing["status"] == "rolled_back" and not agent.active(), timeout=240)
    finally:
        stop.set()
        worker.join(timeout=5)
    agent.verify_configuration(agent.containers())
    app = agent.containers()["app"]["Id"]
    require(agent.command(["exec", app, "learngraph-entrypoint", "python", "-c", ROWS]) == rows, "PostgreSQL conversation rows changed during recovery")
    record("deleted preview container plus injected rollback failure recovered by background retry; PostgreSQL rows unchanged and reservation cleared")
    report["recovery_passed"] = True
    (root / "verification.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"passed": True, "recovery_checks": len(checks), "evidence": str(root / "verification.json")}), flush=True)


if __name__ == "__main__":
    main()
