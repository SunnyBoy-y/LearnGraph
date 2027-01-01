"""Explicitly scoped offline maintenance. No default DB, model, provider or scheduler."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from sqlalchemy import create_engine, inspect, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
# The ORM imports the application's engine and route registry. Never let that
# bootstrap consult the operator's installed workspace when running offline.
if __name__ == "__main__":
    _scratch = TemporaryDirectory(prefix="lg-offline-maintenance-")
    scratch = Path(_scratch.name)
    os.environ.update(PYTHON_DOTENV_DISABLED="1", LEARNGRAPH_DATABASE_URL=f"sqlite:///{scratch.as_posix()}/unused.db",
        LEARNGRAPH_STORAGE_ROOT=str(scratch / "storage"), LEARNGRAPH_MEMORY_ROOT=str(scratch / "memory"),
        LEARNGRAPH_SECRET_PROVIDER="environment", LEARNGRAPH_MODELS_DEV_REFRESH_ENABLED="false")
from app.domain.memory_event_models import MemoryGuard
from app.domain.models import MemoryRecord
from app.services import memory_upgrade as upgrade
from app.services.memory_budget import credit_replacement, install_profile_calibration
from app.services.memory_governance import Owner, digest


def run(db, owner, args):
    if args.command == "preview":
        cursor = ""
        from collections import Counter
        totals = Counter()
        while page := upgrade.preview(db, owner, after=cursor, limit=args.batch):
            totals.update(upgrade.counts(page))
            cursor = page[-1].record_id
            db.expunge_all()
        return {"counts": dict(totals), "writes": False}
    if args.command == "resume":
        return upgrade.resume(db, owner, page_size=args.batch, max_pages=args.pages)
    if args.command == "restrict":
        upgrade.restrict(db, owner)
    elif args.command == "ledger":
        ledger = upgrade.withdrawal_ledger(db, owner)
        with args.file.open("x", encoding="utf-8") as fh:
            json.dump(ledger, fh, separators=(",", ":"), ensure_ascii=False)
            fh.flush()
            os.fsync(fh.fileno())
        return {"digest": digest(ledger), "revoked": len(ledger["revoked"]), "epoch": ledger["epoch"]}
    elif args.command in {"restore", "replacement", "calibrate-profile"}:
        payload = json.loads(args.file.read_text(encoding="utf-8"))
        if not args.trusted_digest or digest(payload) != args.trusted_digest:
            raise ValueError("Trusted digest does not match the external artifact")
        if args.command == "calibrate-profile":
            install_profile_calibration(db, owner, payload, args.trusted_digest)
            db.commit()
            return {"local_tickets": 0, "expires": payload["expires"]}
        if args.command == "replacement":
            if (payload.get("scope") != owner.key or payload.get("format") != "lg-measured-replacement/v1"
                    or not payload.get("source") or not payload.get("workload")):
                raise ValueError("A measured scope-specific replacement receipt is required")
            issued = credit_replacement(db, owner, payload["source"], before=payload["before"],
                after=payload["after"], bound=payload["bound"], evidence_hash=args.trusted_digest,
                day=payload.get("day"), workload=payload["workload"])
            db.commit()
            return {"local_tickets": issued}
        if not upgrade.restore(db, owner, payload, trusted_digest=args.trusted_digest):
            raise ValueError("Restore refused: current withdrawal barrier not established")
    state = db.get(MemoryGuard, owner.key)
    result = {"phase": state.phase, "privacy_epoch": state.privacy_epoch, "seq": state.epoch}
    db.commit()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("preview", "resume", "restrict", "ledger", "restore", "replacement", "calibrate-profile"))
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--workspace", required=True)
    parser.add_argument("--subject", required=True)
    parser.add_argument("--batch", type=int, default=64)
    parser.add_argument("--pages", type=int, default=1)
    parser.add_argument("--file", type=Path)
    parser.add_argument("--trusted-digest")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.command != "preview" and not args.apply:
        parser.error("Writes and ledger export require --apply")
    if args.command in {"ledger", "restore", "replacement", "calibrate-profile"} and not args.file:
        parser.error("An independent --file is required")
    target = os.environ.get("LG_MEMORY_MAINTENANCE_URL")
    if not target:
        parser.error("Set LG_MEMORY_MAINTENANCE_URL explicitly. No application DB fallback.")
    url = make_url(target)
    if url.get_backend_name() == "sqlite":
        path = Path(url.database or "")
        if not path.is_absolute() or not path.is_file() or url.query:
            parser.error("Use an existing absolute SQLite database path")
    elif url.get_backend_name() != "postgresql":
        parser.error("Unsupported database")
    engine = create_engine(url, hide_parameters=True)
    try:
        owner = Owner(args.tenant, args.workspace, args.subject)
        with Session(engine) as db:
            if args.command == "preview":
                db.execute(text("PRAGMA query_only=ON" if engine.dialect.name == "sqlite" else "SET TRANSACTION READ ONLY"))
            if engine.dialect.name == "postgresql":
                from sqlalchemy import event
                def bind_scope(session, txn, connection):
                    connection.execute(text("SELECT set_config('app.tenant_id', :t, true), "
                        "set_config('app.workspace_id', :w, true), set_config('app.user_id', :s, true)"),
                        {"t": owner.tenant_id, "w": owner.workspace_id, "s": owner.subject_user_id})
                event.listen(db, "after_begin", bind_scope)
                if db.in_transaction():
                    bind_scope(db, None, db.connection())
            if not inspect(db.connection()).has_table(MemoryGuard.__tablename__):
                parser.error("Apply schema migrations separately before the content upgrade")
            existing = db.scalar(select(MemoryRecord.id).where(*upgrade._scope(MemoryRecord, owner)).limit(1))
            if not existing and not db.get(MemoryGuard, owner.key):
                parser.error("Unrecognized or empty owner scope")
            result = run(db, owner, args)
            print(json.dumps({"scope": owner.key, "command": args.command, **result}, sort_keys=True))
    finally:
        engine.dispose()


if __name__ == "__main__":
    with _scratch:
        main()
