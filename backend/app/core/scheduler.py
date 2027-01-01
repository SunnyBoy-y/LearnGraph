from __future__ import annotations

import asyncio
import logging
import os
import shutil
import stat
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import bindparam, func, inspect, select, text, update

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.core.database import active_stream_count
from app.core.database import commit_with_locked_retry
from app.core.database import run_sqlite_gate_watchdog, run_wal_checkpoint
from app.core.admission import snapshot_admission_metrics
from app.core.database import snapshot_sqlite_metrics
from app.core.process_lock import acquire_advisory_lock, release_advisory_lock
from app.domain.models import (
    MemoryProfileSnapshot,
    SandboxAgentCommand,
    SandboxInstance,
    SandboxSession,
    Workspace,
    WorkspaceSetting,
    utc_now,
)
from app.domain.schemas.learning import MasterySchedulerTickView
from app.providers.local.memory import LocalWorkspaceMemoryProvider
from app.services.mastery import MasteryService
from app.services.memory import MemoryService
from app.providers.ports.sandbox import SandboxSessionHandle
from app.providers.sandbox_registry import get_sandbox_backend_registry


logger = logging.getLogger(__name__)

_SANDBOX_COMMAND_SNAPSHOT_PREFIX = ".learngraph-command-snapshot-"

# Windows refuses to unlink files that carry the read-only attribute, and
# snapshot copies preserve it through shutil.copy2. Clear the bit and retry a
# few times so transient locks (e.g. antivirus scanners) do not fail the sweep.
_WIN_RM_RETRIES = 5
_WIN_RM_RETRY_DELAY_SECONDS = 0.2

# P3-S1: consecutive-defer counters per sweep name. When agent streams are
# active a sweep defers up to ``sqlite_sweep_defer_max_skips`` ticks, then runs
# anyway so long-running interactive sessions cannot starve maintenance work.
_SWEEP_DEFER_LOCK = threading.Lock()
_SWEEP_DEFER_COUNTERS: dict[str, int] = {}


def _acquire_advisory_lock_in_worker(
    name: str, *, ttl_seconds: int
) -> str | None:
    """Claim a scheduler lease without touching the event-loop thread."""

    with SessionLocal() as db:
        return acquire_advisory_lock(db, name, ttl_seconds=ttl_seconds)


def _release_advisory_lock_in_worker(name: str, token: str) -> None:
    """Release a scheduler lease without touching the event-loop thread."""

    with SessionLocal() as db:
        release_advisory_lock(db, name, token)


def _should_defer_sweep(name: str) -> bool:
    """True when the named non-urgent sweep should skip this round.

    Deferral happens only while at least one agent stream is generating, and
    is bounded by ``sqlite_sweep_defer_max_skips`` consecutive skips. The
    counter resets whenever the sweep actually runs (caller must call
    ``_note_sweep_ran(name)`` after running).
    """
    if active_stream_count() <= 0:
        with _SWEEP_DEFER_LOCK:
            _SWEEP_DEFER_COUNTERS.pop(name, None)
        return False
    max_skips = max(0, get_settings().sqlite_sweep_defer_max_skips)
    with _SWEEP_DEFER_LOCK:
        skips = _SWEEP_DEFER_COUNTERS.get(name, 0)
        if skips >= max_skips:
            _SWEEP_DEFER_COUNTERS[name] = 0
            return False
        _SWEEP_DEFER_COUNTERS[name] = skips + 1
        return True


def _note_sweep_ran(name: str) -> None:
    with _SWEEP_DEFER_LOCK:
        _SWEEP_DEFER_COUNTERS.pop(name, None)


def _force_rmtree(path: Path) -> None:
    """Remove a directory tree even when entries carry the read-only attribute.

    Plain ``shutil.rmtree`` raises PermissionError (WinError 5) on Windows as
    soon as a copied file kept its read-only bit. The per-entry error handler
    clears the attribute and briefly retries; on other platforms this behaves
    exactly like ``shutil.rmtree``.
    """

    if os.name != "nt":
        shutil.rmtree(path)
        return

    def _on_rm_error(func, target, exc) -> None:
        # Python 3.12+ onexc passes the OSError; older onerror passes a 3-tuple.
        error = exc[1] if isinstance(exc, tuple) else exc
        if isinstance(error, FileNotFoundError) and Path(target) != path:
            # Raced with a concurrent deletion of an inner entry: fine.
            return
        try:
            os.chmod(target, stat.S_IWRITE)
        except OSError:
            pass
        for attempt in range(_WIN_RM_RETRIES):
            try:
                func(target)
                return
            except OSError as retry_error:
                if attempt == _WIN_RM_RETRIES - 1:
                    raise retry_error from error
                time.sleep(_WIN_RM_RETRY_DELAY_SECONDS)

    try:
        # onexc (OSError instance) is available since Python 3.12.
        shutil.rmtree(path, onexc=_on_rm_error)
    except TypeError:
        shutil.rmtree(path, onerror=_on_rm_error)


def _prune_orphaned_sandbox_snapshots(
    workspace_root: Path,
    *,
    now: datetime,
    grace_seconds: int,
) -> int:
    """Remove stale command safety snapshots left behind by crashed workers.

    A live Agent command owns exactly one snapshot below its user directory and
    removes it in ``finally``. The grace period must stay above the maximum
    command runtime so the periodic sweep cannot race a healthy execution.
    Symlinks and unexpected filesystem entries are never followed or removed.
    """

    cutoff_timestamp = now.timestamp() - max(1, grace_seconds)
    removed = 0
    try:
        owner_directories = tuple(workspace_root.iterdir())
    except OSError:
        logger.exception("Sandbox snapshot root scan failed")
        return 0
    for owner_directory in owner_directories:
        try:
            if owner_directory.is_symlink() or not owner_directory.is_dir():
                continue
            candidates = tuple(owner_directory.iterdir())
        except OSError:
            logger.exception(
                "Sandbox snapshot owner scan failed",
                extra={"owner_directory": str(owner_directory)},
            )
            continue
        for candidate in candidates:
            if not candidate.name.startswith(_SANDBOX_COMMAND_SNAPSHOT_PREFIX):
                continue
            try:
                if candidate.is_symlink() or not candidate.is_dir():
                    continue
                if candidate.stat().st_mtime > cutoff_timestamp:
                    continue
                _force_rmtree(candidate)
                removed += 1
            except FileNotFoundError:
                continue
            except OSError:
                logger.exception(
                    "Orphaned sandbox command snapshot cleanup failed",
                    extra={"snapshot_path": str(candidate)},
                )
    return removed


def run_workspace_mastery_tick(
    workspace_id: str,
    *,
    now: datetime | None = None,
    execute: bool = True,
    actor_id: str = "system:scheduler",
) -> MasterySchedulerTickView:
    with SessionLocal() as db:
        return MasteryService(db, workspace_id, actor_id).scheduler_tick(
            now=now,
            execute=execute,
        )


def run_mastery_ticks(
    *,
    now: datetime | None = None,
    execute: bool = True,
) -> list[MasterySchedulerTickView]:
    # P3-S1: defer to the next tick while agent streams are generating so the
    # single SQLite writer serves interactive traffic first.
    if _should_defer_sweep("sweep.mastery"):
        return []
    # B1-7: cross-process mutex so multiple workers do not all run the sweep.
    with SessionLocal() as lock_db:
        lock_token = acquire_advisory_lock(lock_db, "sweep.mastery", ttl_seconds=600)
    if lock_token is None:
        return []
    try:
        with SessionLocal() as db:
            workspace_ids = list(db.scalars(select(Workspace.id)))
        results: list[MasterySchedulerTickView] = []
        for workspace_id in workspace_ids:
            try:
                results.append(
                    run_workspace_mastery_tick(
                        workspace_id,
                        now=now,
                        execute=execute,
                    )
                )
            except Exception:
                # One workspace cannot suppress durable work in the others. Its
                # queued/running rows remain in SQLite for the next tick.
                logger.exception(
                    "Mastery scheduler tick failed for workspace %s",
                    workspace_id,
                )
        _note_sweep_ran("sweep.mastery")
        return results
    finally:
        with SessionLocal() as lock_db:
            release_advisory_lock(lock_db, "sweep.mastery", lock_token)


async def mastery_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    interval = max(
        1,
        interval_seconds
        if interval_seconds is not None
        else get_settings().mastery_scheduler_interval_seconds,
    )
    while not stop.is_set():
        try:
            await asyncio.to_thread(run_mastery_ticks)
        except Exception:
            logger.exception("Periodic mastery scheduler wake-up failed")
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue


def run_workspace_memory_retention(
    workspace_id: str,
    *,
    now: datetime | None = None,
) -> dict[str, int]:
    """Destroy expired keys and reconcile due temporal memory atoms."""

    settings = get_settings()
    with SessionLocal() as db:
        workspace = db.get(Workspace, workspace_id)
        if workspace is None:
            return {"content_keys_destroyed": 0, "journal_entries_removed": 0}
        provider = LocalWorkspaceMemoryProvider(settings.memory_root, workspace.id)
        retention = MemoryService(
            db,
            workspace,
            "system:memory-retention",
            provider,
            settings.memory_root,
        ).purge_expired(now=now)
        from app.services.memory_profile import reconcile_workspace_temporal_atoms

        temporal = reconcile_workspace_temporal_atoms(
            db,
            workspace,
            settings,
            now=now,
        )
        from app.services.memory_zones import reconcile_memory_zones

        zones = reconcile_memory_zones(db, workspace_id, now=now)
        db.commit()
        return {
            **retention,
            **temporal,
            "zones_reviewed": zones.reviewed,
            "zones_changed": zones.changed,
        }


_EVAL_WORKSPACE_SETTING_KEY = "memory.eval_context"


def _sweep_workspace_ids(db) -> list[str]:
    """Return workspace IDs eligible for background memory maintenance sweeps.

    Excludes isolated benchmark/eval workspaces (tagged with
    ``memory.eval_context``) so hundreds of historical eval sandboxes do not
    consume periodic scheduler and profile-refresh cycles.
    """

    eval_ws = select(WorkspaceSetting.workspace_id).where(
        WorkspaceSetting.key == _EVAL_WORKSPACE_SETTING_KEY
    )
    return list(
        db.scalars(select(Workspace.id).where(Workspace.id.not_in(eval_ws)))
    )


def _stale_profile_owner_ids(db, workspace_id: str, *, limit: int = 3) -> list[str]:
    """Return owners whose *latest* profile snapshot is ``stale``.

    Older superseded snapshots also carry ``status == 'stale'``; querying raw
    rows without filtering to each owner's max version caused ready profiles to
    be re-scanned on every 120s sweep.
    """

    latest_versions = (
        select(
            MemoryProfileSnapshot.owner_subject_id.label("owner_subject_id"),
            func.max(MemoryProfileSnapshot.version).label("max_version"),
        )
        .where(MemoryProfileSnapshot.workspace_id == workspace_id)
        .group_by(MemoryProfileSnapshot.owner_subject_id)
        .subquery()
    )
    rows = db.scalars(
        select(MemoryProfileSnapshot.owner_subject_id)
        .join(
            latest_versions,
            (
                MemoryProfileSnapshot.owner_subject_id
                == latest_versions.c.owner_subject_id
            )
            & (MemoryProfileSnapshot.version == latest_versions.c.max_version),
        )
        .where(
            MemoryProfileSnapshot.workspace_id == workspace_id,
            MemoryProfileSnapshot.status == "stale",
        )
        .order_by(MemoryProfileSnapshot.updated_at.desc())
        .limit(limit)
    ).all()
    return list(dict.fromkeys(rows))


def run_memory_retention_sweeps(*, now: datetime | None = None) -> dict[str, int]:
    # P3-S1: defer while agent streams are generating.
    if _should_defer_sweep("sweep.retention"):
        return {
            "content_keys_destroyed": 0,
            "journal_entries_removed": 0,
            "expired_drafts_closed": 0,
            "reviewed": 0,
            "lapsed": 0,
            "zones_reviewed": 0,
            "zones_changed": 0,
        }
    with SessionLocal() as db:
        workspace_ids = _sweep_workspace_ids(db)
    totals = {
        "content_keys_destroyed": 0,
        "journal_entries_removed": 0,
        "expired_drafts_closed": 0,
        "reviewed": 0,
        "lapsed": 0,
        "zones_reviewed": 0,
        "zones_changed": 0,
    }
    for workspace_id in workspace_ids:
        try:
            result = run_workspace_memory_retention(workspace_id, now=now)
        except Exception:
            logger.exception("Memory retention sweep failed for workspace %s", workspace_id)
            continue
        for key in totals:
            totals[key] += result.get(key, 0)
    _note_sweep_ran("sweep.retention")
    return totals


async def memory_retention_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    interval = max(
        1,
        interval_seconds
        if interval_seconds is not None
        else get_settings().memory_retention_interval_seconds,
    )
    while not stop.is_set():
        # B1-7: only one process runs each sweep round.
        lock_token = await asyncio.to_thread(
            _acquire_advisory_lock_in_worker,
            "sweep.retention",
            ttl_seconds=600,
        )
        if lock_token is None:
            try:
                await asyncio.wait_for(stop.wait(), timeout=interval)
            except TimeoutError:
                continue
            continue
        try:
            await asyncio.to_thread(run_memory_retention_sweeps)
            await asyncio.to_thread(
                _release_advisory_lock_in_worker,
                "sweep.retention",
                lock_token,
            )
        except Exception:
            logger.exception("Periodic memory retention wake-up failed")
            await asyncio.to_thread(
                _release_advisory_lock_in_worker,
                "sweep.retention",
                lock_token,
            )
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue


PROFILE_REFRESH_BACKOFF_SECONDS = 1800
# ``(workspace_id, owner_id) -> monotonic deadline``. A profile rewrite that
# fails costs a full model round-trip inside the shared sweep loop, so a broken
# provider must not be retried every 120s forever. In-process on purpose: only
# the process holding the ``sweep.extraction`` advisory lock runs this loop.
_profile_refresh_blocked_until: dict[tuple[str, str], float] = {}


def run_memory_extraction_sweeps() -> dict[str, int]:
    """ChatGPT-dreaming-style pass over quiet sessions.

    Two independent per-workspace jobs share this cadence: memory extraction
    (MemoryDrafts) and rolling LLM context summaries (ContextSummary
    kind='model'). Each is gated by its own workspace enhancement settings.
    """

    # P3-S1: defer while agent streams are generating.
    if _should_defer_sweep("sweep.extraction"):
        return {
            "sessions_processed": 0,
            "drafts_created": 0,
            "auto_committed": 0,
            "sessions_summarized": 0,
            "profiles_rewritten": 0,
        }

    from app.services.memory_enhancement import (
        run_workspace_extraction_sweep,
        run_workspace_summarization_sweep,
    )

    settings = get_settings()
    totals = {
        "sessions_processed": 0,
        "drafts_created": 0,
        "auto_committed": 0,
        "sessions_summarized": 0,
        "profiles_rewritten": 0,
    }
    with SessionLocal() as db:
        workspace_ids = _sweep_workspace_ids(db)
    for workspace_id in workspace_ids:
        try:
            with SessionLocal() as db:
                workspace = db.get(Workspace, workspace_id)
                if workspace is None:
                    continue
                result = run_workspace_extraction_sweep(
                    db,
                    workspace,
                    settings,
                    idle_seconds=settings.memory_extraction_idle_seconds,
                    sessions_per_sweep=settings.memory_extraction_sessions_per_sweep,
                )
                summarized = run_workspace_summarization_sweep(
                    db,
                    workspace,
                    settings,
                    idle_seconds=settings.memory_extraction_idle_seconds,
                    sessions_per_sweep=settings.memory_extraction_sessions_per_sweep,
                )
                profiles_rewritten = 0
                from app.services.memory_enhancement import load_enhancement_config
                from app.services.memory_profile import (
                    MemoryProfileService,
                    _eligible_profile_records,
                )

                config = load_enhancement_config(db, workspace.id)
                if config["summarization"]["enabled"]:
                    owner_ids = _stale_profile_owner_ids(db, workspace.id, limit=3)
                    owner_has_snapshot = db.scalar(
                        select(MemoryProfileSnapshot.id)
                        .where(
                            MemoryProfileSnapshot.workspace_id == workspace.id,
                            MemoryProfileSnapshot.owner_subject_id
                            == workspace.owner_user_id,
                        )
                        .limit(1)
                    )
                    if (
                        workspace.owner_user_id
                        and owner_has_snapshot is None
                        and bool(_eligible_profile_records(db, workspace.id))
                    ):
                        owner_ids.insert(0, workspace.owner_user_id)
                    for owner_id in owner_ids:
                        backoff_key = (workspace.id, owner_id)
                        if time.monotonic() < _profile_refresh_blocked_until.get(
                            backoff_key, 0.0
                        ):
                            continue
                        try:
                            view = MemoryProfileService(
                                db,
                                workspace,
                                owner_id,
                                settings,
                            ).refresh_profile()
                            profiles_rewritten += int(view.status == "ready")
                            _profile_refresh_blocked_until.pop(backoff_key, None)
                        except Exception:
                            _profile_refresh_blocked_until[backoff_key] = (
                                time.monotonic() + PROFILE_REFRESH_BACKOFF_SECONDS
                            )
                            logger.exception(
                                "Memory profile rewrite failed for workspace %s owner %s",
                                workspace.id,
                                owner_id,
                            )
                result = {
                    **result,
                    **summarized,
                    "profiles_rewritten": profiles_rewritten,
                }
        except Exception:
            logger.exception(
                "Memory extraction sweep failed for workspace %s", workspace_id
            )
            continue
        for key in totals:
            totals[key] += result.get(key, 0)
    _note_sweep_ran("sweep.extraction")
    return totals


async def memory_extraction_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    interval = max(
        1,
        interval_seconds
        if interval_seconds is not None
        else get_settings().memory_extraction_interval_seconds,
    )
    while not stop.is_set():
        # B1-7: only one process runs each sweep round.
        lock_token = await asyncio.to_thread(
            _acquire_advisory_lock_in_worker,
            "sweep.extraction",
            ttl_seconds=600,
        )
        if lock_token is None:
            try:
                await asyncio.wait_for(stop.wait(), timeout=interval)
            except TimeoutError:
                continue
            continue
        try:
            await asyncio.to_thread(run_memory_extraction_sweeps)
            await asyncio.to_thread(
                _release_advisory_lock_in_worker,
                "sweep.extraction",
                lock_token,
            )
        except Exception:
            logger.exception("Periodic memory extraction wake-up failed")
            await asyncio.to_thread(
                _release_advisory_lock_in_worker,
                "sweep.extraction",
                lock_token,
            )
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue


def run_sandbox_cleanup_sweep(*, now: datetime | None = None) -> dict[str, int]:
    # P3-S1: defer while agent streams are generating, but still prune idle
    # in-memory web_fetch pool containers to prevent unbounded pool growth.
    if _should_defer_sweep("sweep.sandbox_cleanup"):
        try:
            from app.providers.sandbox_fetch_pool import prune_fetch_pools

            prune_fetch_pools()
        except Exception:  # noqa: BLE001 - best-effort pool cleanup
            logger.exception("Deferred fetch pool prune failed")
        return {
            "cooled": 0,
            "cleaned": 0,
            "recovered": 0,
            "cleanup_blocked": 0,
            "snapshots_cleaned": 0,
        }
    settings = get_settings()
    current = now or utc_now()
    totals = {
        "cooled": 0,
        "cleaned": 0,
        "recovered": 0,
        "cleanup_blocked": 0,
        "snapshots_cleaned": 0,
    }
    workspace_root = settings.resolved_sandbox_workspace_root
    workspace_root.mkdir(parents=True, exist_ok=True)
    # Warm web_fetch pool containers are not DB-tracked; prune idle ones here
    # so a long-idle process can never leak warm containers. Best-effort.
    try:
        from app.providers.sandbox_fetch_pool import prune_fetch_pools

        prune_fetch_pools()
    except Exception:
        logger.exception("Web fetch container pool prune failed")

    # Derived egress-policy snapshots have no other owner; reclaim only the
    # provably dead ones (expired beyond grace + no live session + all
    # authorization gone). Best-effort, and never a workspace-data operation.
    try:
        from app.services.egress_policy_maintenance import prune_derived_egress_policies

        with SessionLocal() as policy_db:
            policy_totals = prune_derived_egress_policies(policy_db, settings, now=current)
        if policy_totals.get("pruned"):
            logger.info(
                "Egress policy snapshot prune removed %s file(s)",
                policy_totals["pruned"],
            )
    except Exception:
        logger.exception("Egress policy snapshot prune failed")

    snapshot_grace_seconds = max(
        settings.sandbox_snapshot_cleanup_grace_seconds,
        settings.sandbox_wall_time_seconds + 120,
    )
    totals["snapshots_cleaned"] = _prune_orphaned_sandbox_snapshots(
        workspace_root,
        now=current,
        grace_seconds=snapshot_grace_seconds,
    )

    def aware(value: datetime | None) -> datetime | None:
        if value is not None and value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value

    with SessionLocal() as db:
        sessions = list(
            db.scalars(
                select(SandboxSession).where(
                    SandboxSession.cleanup_status != "cleaned",
                )
            ).all()
        )
        for session in sessions:
            runtime_last = aware(session.runtime_last_used_at)
            runtime_started = aware(session.runtime_started_at)
            workspace_expires = aware(session.workspace_expires_at) or aware(
                session.expires_at
            )
            absolute_expires = aware(session.absolute_expires_at) or workspace_expires
            workspace_expired = bool(
                (workspace_expires and workspace_expires <= current)
                or (absolute_expires and absolute_expires <= current)
            )
            if session.lifecycle_state in {"STARTING", "RUNNING"}:
                lease_expires = aware(session.lease_expires_at)
                heartbeat = aware(session.heartbeat_at)
                legacy_stale_at = heartbeat or runtime_last or runtime_started or aware(
                    session.updated_at
                )
                legacy_stale = bool(
                    legacy_stale_at
                    and legacy_stale_at
                    + timedelta(seconds=settings.sandbox_wall_time_seconds + 60)
                    <= current
                )
                lease_stale = bool(lease_expires and lease_expires <= current)
                if not lease_stale and not (lease_expires is None and legacy_stale):
                    continue
                observed_command_id = session.active_command_id
                observed_lease_token = session.lease_token_hash
                observed_generation = session.command_generation
                claimed = db.execute(
                    update(SandboxSession)
                    .where(
                        SandboxSession.id == session.id,
                        SandboxSession.active_command_id == observed_command_id,
                        SandboxSession.lease_token_hash == observed_lease_token,
                        SandboxSession.command_generation == observed_generation,
                    )
                    .values(
                        lifecycle_state="RECOVERING",
                        lease_token_hash=None,
                        lease_expires_at=None,
                    )
                )
                if claimed.rowcount != 1:
                    db.rollback()
                    continue
                db.commit()
                if session.backend_session_ref:
                    try:
                        get_sandbox_backend_registry().for_backend_id(
                            session.backend_id, settings, session.runtime_kind
                        ).delete(
                            SandboxSessionHandle(session.id, session.backend_session_ref)
                        )
                    except Exception as exc:
                        session.cleanup_status = "cleanup_blocked"
                        error_class = type(exc).__name__
                        session.cleanup_error_class = error_class
                        totals["cleanup_blocked"] += 1
                        commit_with_locked_retry(
                            db,
                            redo=lambda: (
                                setattr(session, "cleanup_status", "cleanup_blocked"),
                                setattr(session, "cleanup_error_class", error_class),
                            ),
                        )
                        continue
                if observed_command_id:
                    command = db.get(SandboxAgentCommand, observed_command_id)
                    if command is not None and command.status in {"created", "running"}:
                        command.status = "failed"
                        command.error_class = "sandbox_command_interrupted"
                        command.error_message = "Sandbox command lease expired during backend interruption"
                session.backend_session_ref = None
                session.lifecycle_state = "RECOVERING"
                session.active_command_id = None
                session.lease_token_hash = None
                session.lease_expires_at = None
                session.heartbeat_at = current
                db.commit()
                totals["recovered"] += 1
            runtime_expired = bool(
                session.backend_session_ref
                and session.lifecycle_state != "RUNNING"
                and (
                    (
                        runtime_last
                        and runtime_last
                        + timedelta(
                            seconds=settings.sandbox_container_idle_ttl_seconds
                        )
                        <= current
                    )
                    or (
                        runtime_started
                        and runtime_started
                        + timedelta(
                            seconds=settings.sandbox_container_absolute_ttl_seconds
                        )
                        <= current
                    )
                )
            )
            if not workspace_expired and not runtime_expired:
                continue
            if not workspace_expired and session.backend_session_ref and db.scalar(
                select(SandboxInstance.id).where(SandboxInstance.backend_resource_ref == session.backend_session_ref,
                                                 SandboxInstance.state != 'DESTROYED')):
                # The pool owns idle suspension. Keep the namespace pinned to its volume.
                continue
            session.cleanup_status = "running"
            commit_with_locked_retry(
                db,
                redo=lambda: setattr(session, "cleanup_status", "running"),
            )
            try:
                if session.backend_session_ref:
                    shared_instance = db.scalar(
                        select(SandboxInstance).where(
                            SandboxInstance.backend_resource_ref == session.backend_session_ref,
                            SandboxInstance.state != "DESTROYED",
                        )
                    )
                    if shared_instance is None:
                        get_sandbox_backend_registry().for_backend_id(
                            session.backend_id, settings, session.runtime_kind
                        ).delete(
                            SandboxSessionHandle(session.id, session.backend_session_ref)
                        )
                session.backend_session_ref = None
                session.cleanup_error_class = None
                if workspace_expired:
                    if session.workspace_relative_path:
                        candidate = (
                            workspace_root / session.workspace_relative_path
                        ).resolve()
                        if (
                            candidate == workspace_root
                            or workspace_root not in candidate.parents
                        ):
                            raise RuntimeError(
                                "Sandbox workspace cleanup escaped managed root"
                            )
                        if candidate.exists():
                            _force_rmtree(candidate)
                    session.status = "deleted"
                    session.lifecycle_state = "EXPIRED"
                    session.cleanup_status = "cleaned"
                    totals["cleaned"] += 1
                else:
                    session.status = "ready"
                    session.lifecycle_state = "COLD"
                    session.cleanup_status = "not_started"
                    totals["cooled"] += 1
            except Exception as exc:
                session.cleanup_status = "cleanup_blocked"
                session.cleanup_error_class = type(exc).__name__
                totals["cleanup_blocked"] += 1
            db.commit()
    _note_sweep_ran("sweep.sandbox_cleanup")
    return totals


def run_execution_pool_sweep(*, now: datetime | None = None) -> dict[str, int]:
    """Execution-pool lifecycle sweep (execution pool design doc §9).

    Owns the NEW tables (sandbox_instances / sandbox_workspaces /
    sandbox_reservations). The legacy SandboxSession sweep above keeps the
    compatible runtime view. Rules:

    - reservations past their TTL are released;
    - workspaces past retention TTL are cleaned (instance untouched);
    - idle sandboxd instances release compute while retaining their volume;
    - instances past max age are drained (no new jobs), then destroyed once
      active work reaches zero. A running instance is never deleted by TTL.
    """
    from app.domain.models import (
        SandboxInstance,
        SandboxReservation,
        SandboxSession,
        SandboxWorkspace,
    )
    from app.services.sandbox import _sandbox_workspace_path
    # _force_rmtree is defined in this module (scheduler.py) — reuse it.

    settings = get_settings()
    current = now or utc_now()
    totals = {
        "reservations_expired": 0,
        "workspaces_cleaned": 0,
        "instances_destroyed": 0,
        "instances_drained": 0,
        "instances_suspended": 0,
        "instances_blocked": 0,
    }

    def destroy_instance(instance: SandboxInstance) -> None:
        """Delete the real backend resource, then mark the instance destroyed.

        Workspace/chat data lives in the instance volume (sandboxd named
        volume), so destroying an instance also removes its volume; the
        ``SandboxWorkspace`` retention rows are cleaned separately and may be
        re-materialized on the next instance. Failures quarantine the instance
        (state preserved, cleanup_status=cleanup_blocked) so a half-deleted
        resource is never handed to another user.
        """
        if instance.backend_resource_ref:
            try:
                backend = get_sandbox_backend_registry().for_backend_id(
                    instance.backend_id, settings, instance.runtime_profile
                )
                backend.delete(
                    SandboxSessionHandle(instance.id, instance.backend_resource_ref)
                )
            except Exception:  # noqa: BLE001 - quarantine instead of losing the ledger
                logger.exception(
                    "execution-pool instance backend delete failed for %s",
                    instance.id,
                )
                instance.cleanup_status = "cleanup_blocked"
                instance.cleanup_error_class = "backend_delete_failed"
                totals["instances_blocked"] += 1
                return
        destroyed_ref = instance.backend_resource_ref
        instance.backend_resource_ref = None
        instance.state = "DESTROYED"
        instance.cleanup_status = "cleaned"
        instance.cleanup_error_class = None
        if destroyed_ref:
            db.execute(
                update(SandboxSession)
                .where(
                    SandboxSession.backend_session_ref == destroyed_ref,
                    SandboxSession.status != "deleted",
                )
                .values(backend_session_ref=None, lifecycle_state="WARM_IDLE")
            )
        totals["instances_destroyed"] += 1

    with SessionLocal() as db:
        released = db.execute(
            update(SandboxReservation)
            .where(
                SandboxReservation.status.in_(('PENDING', 'HELD')),
                SandboxReservation.expires_at <= current,
                ~select(SandboxAgentCommand.id).where(SandboxAgentCommand.job_id == SandboxReservation.job_id,
                    SandboxAgentCommand.status == 'running').exists(),
            )
            .values(status="EXPIRED", released_at=current)
        )
        totals["reservations_expired"] = int(released.rowcount or 0)
        db.commit()

        # Workspace retention: idle/absolute TTLs are stored on the row; clean
        # the on-disk chat subtree, keep the instance.
        expired_workspaces = list(
            db.scalars(
                select(SandboxWorkspace).where(
                    SandboxWorkspace.cleanup_status != "cleaned",
                    (
                        (SandboxWorkspace.retention_idle_at.is_not(None))
                        & (SandboxWorkspace.retention_idle_at <= current)
                    )
                    | (
                        (SandboxWorkspace.retention_abs_at.is_not(None))
                        & (SandboxWorkspace.retention_abs_at <= current)
                    ),
                )
            ).all()
        )
        for workspace in expired_workspaces:
            try:
                relative = f"{workspace.owner_user_id}/{workspace.workspace_key}"
                target = _sandbox_workspace_path(settings, relative)
                if target.exists():
                    _force_rmtree(target)
                workspace.cleanup_status = "cleaned"
                totals["workspaces_cleaned"] += 1
            except Exception:  # noqa: BLE001 - quarantine instead of crashing
                logger.exception(
                    "execution-pool workspace cleanup failed for %s",
                    workspace.id,
                )
                workspace.cleanup_status = "cleanup_blocked"
        db.commit()

        from app.services.sandbox_scheduler import host_pressure, request_dispatch
        from app.domain.models import SandboxJob
        from app.services.sandbox_thermal import retention, eviction_score
        pressure = .5
        backlog = 0
        memory = {}
        if settings.sandbox_adaptive_idle and db.scalar(select(SandboxInstance.id).where(
                SandboxInstance.state == 'READY').limit(1)):
            backlog = db.scalar(select(func.count()).select_from(SandboxJob).where(SandboxJob.status == 'QUEUED',
                SandboxJob.reason.in_(('waiting_capacity', 'waiting_resource_pressure')))) or 0
            try:
                snapshot = get_sandbox_backend_registry().default(settings).host_capacity_snapshot()
                pressure = host_pressure(snapshot)
                memory = snapshot.get('memory_by_sandbox', {})
            except Exception:
                logger.debug('No sandbox pressure sample during idle sweep', exc_info=True)
        # Instance lifecycle.
        instances = list(
            db.scalars(
                select(SandboxInstance).where(
                    SandboxInstance.state.notin_(("DESTROYED", "DESTROYING"))
                )
            ).all()
        )
        if settings.sandbox_adaptive_idle:
            instances.sort(key=lambda row: eviction_score(row, current, memory), reverse=True)
        for instance in instances:
            if instance.active_executions and instance.active_executions > 0:
                # A running instance is never removed by TTL.
                continue
            held_reservation = db.scalar(
                select(func.count(SandboxReservation.id)).where(
                    SandboxReservation.instance_id == instance.id,
                    SandboxReservation.status == "HELD",
                )
            )
            if held_reservation and held_reservation > 0:
                continue
            idle_since = instance.idle_since or instance.updated_at or instance.created_at
            if idle_since is not None and getattr(idle_since, "tzinfo", None) is None:
                idle_since = idle_since.replace(tzinfo=current.tzinfo)
            expires_at = instance.expires_at
            if expires_at is not None and getattr(expires_at, "tzinfo", None) is None:
                expires_at = expires_at.replace(tzinfo=current.tzinfo)
            idle_ttl = retention(settings, instance, pressure, backlog > totals['instances_suspended'])
            warm_idle = (
                idle_since is not None
                and idle_since + timedelta(seconds=idle_ttl) <= current
            )
            max_age = expires_at is not None and expires_at <= current
            if instance.state in ('SUSPENDING', 'PROVISIONING') and idle_since and idle_since < current - timedelta(minutes=5):
                instance.state = 'READY' if instance.backend_resource_ref else 'ERROR'
                continue
            if max_age and instance.state in ('READY', 'BUSY', 'SATURATED', 'SUSPENDED'):
                changed = db.execute(update(SandboxInstance).where(SandboxInstance.id == instance.id,
                    SandboxInstance.state == instance.state, SandboxInstance.active_executions == 0,
                    SandboxInstance.updated_at == instance.updated_at).values(state='DRAINING'))
                totals['instances_drained'] += changed.rowcount
            elif max_age and instance.state == 'DRAINING':
                destroy_instance(instance)
            elif warm_idle and instance.state in {'READY', 'BUSY', 'SATURATED'}:
                if instance.backend_id != 'sandboxd' or not instance.backend_resource_ref:
                    destroy_instance(instance)
                    continue
                claimed = db.execute(update(SandboxInstance).where(
                    SandboxInstance.id == instance.id, SandboxInstance.active_executions == 0,
                    SandboxInstance.state == instance.state, SandboxInstance.updated_at == instance.updated_at,
                    ~select(SandboxReservation.id).where(SandboxReservation.instance_id == instance.id,
                        SandboxReservation.status == 'HELD').exists()).values(state='SUSPENDING'))
                db.commit()
                if not claimed.rowcount:
                    continue
                try:
                    backend = get_sandbox_backend_registry().for_backend_id(
                        instance.backend_id, settings, instance.runtime_profile)
                    stopped = backend.suspend_idle(SandboxSessionHandle(instance.id, instance.backend_resource_ref))
                except Exception:
                    logger.warning('Sandbox idle stop failed for %s', instance.id, exc_info=True)
                    stopped = False
                instance.state = 'SUSPENDED' if stopped else 'READY'
                if stopped:
                    instance.observed_metrics = {**(instance.observed_metrics or {}), 'stopped_at': current.timestamp()}
                    totals['instances_suspended'] += 1
                    db.execute(update(SandboxJob).where(SandboxJob.status == 'QUEUED',
                        SandboxJob.reason == 'waiting_capacity').values(available_at=current))
                else:
                    instance.idle_since = current
                db.commit()
                if stopped:
                    request_dispatch()
            elif instance.state == "ERROR":
                error_since = instance.updated_at or instance.created_at
                if error_since is not None and getattr(error_since, "tzinfo", None) is None:
                    error_since = error_since.replace(tzinfo=current.tzinfo)
                if error_since is None or (
                    error_since + timedelta(seconds=settings.sandbox_container_idle_ttl_seconds) <= current
                ):
                    destroy_instance(instance)
            else:
                continue
        db.commit()
        if settings.sandboxd_scale_url and settings.sandboxd_nodes and settings.sandbox_backend == 'sandboxd':
            waiting = bool(db.scalar(select(SandboxJob.id).where(SandboxJob.status == 'QUEUED',
                SandboxJob.reason.in_(('waiting_capacity', 'waiting_resource_pressure')),
                SandboxJob.queued_at < current - timedelta(seconds=30)).limit(1)))
            db.commit()
            try:
                get_sandbox_backend_registry().default(settings).reconcile_node_scale(waiting)
            except Exception:
                logger.warning('Sandbox node scaling request failed')
    return totals


async def sandbox_cleanup_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    interval = max(
        1,
        interval_seconds
        if interval_seconds is not None
        else get_settings().sandbox_cleanup_interval_seconds,
    )
    while not stop.is_set():
        # B1-7: only one process runs each sweep round.
        lock_token = await asyncio.to_thread(
            _acquire_advisory_lock_in_worker,
            "sweep.sandbox_cleanup",
            ttl_seconds=600,
        )
        if lock_token is None:
            try:
                await asyncio.wait_for(stop.wait(), timeout=interval)
            except TimeoutError:
                continue
            continue
        try:
            await asyncio.to_thread(run_sandbox_cleanup_sweep)
            await asyncio.to_thread(run_execution_pool_sweep)
            await asyncio.to_thread(
                _release_advisory_lock_in_worker,
                "sweep.sandbox_cleanup",
                lock_token,
            )
        except Exception:
            logger.exception("Periodic sandbox cleanup wake-up failed")
            await asyncio.to_thread(
                _release_advisory_lock_in_worker,
                "sweep.sandbox_cleanup",
                lock_token,
            )
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue


async def sandbox_execution_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    """Run queue ticks; job admission and finalization are protected by DB CAS.

    Foreground submissions already tick concurrently. A process-wide advisory
    lease would delay crash recovery until the dead process's lease expires.
    """
    interval = max(
        1,
        interval_seconds
        if interval_seconds is not None
        else get_settings().sandbox_scheduler_interval_seconds,
    )
    from app.services.sandbox_scheduler import dispatch_notifications, run_scheduler_tick
    with dispatch_notifications() as wake:
        stopping = asyncio.create_task(stop.wait())
        try:
            while not stop.is_set():
                wake.clear()
                try:
                    await asyncio.to_thread(run_scheduler_tick)
                except Exception:
                    logger.exception("Sandbox execution scheduler tick failed")
                signal = asyncio.create_task(wake.wait())
                try:
                    await asyncio.wait((signal, stopping), timeout=interval, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    signal.cancel()
        finally:
            stopping.cancel()


def run_mcp_runner_cleanup_sweep(*, now: datetime | None = None) -> dict[str, int]:
    """Reap orphaned isolated MCP stdio runner containers.

    A process crash between ``provision`` and ``terminate`` leaves a durable
    ``MCPRunnerSession`` record in ``running`` state. This sweep deletes every
    ``running`` container whose ``expires_at`` has passed and marks the record
    ``terminated``. The offline deny-by-default posture is unchanged — it only
    removes leaked containers.
    """

    from app.domain.extension_models import MCPRunnerSession
    from app.providers.ports.sandbox import SandboxSessionHandle

    # P3-S1: defer while agent streams are generating.
    if _should_defer_sweep("sweep.mcp_runner_cleanup"):
        return {"terminated": 0, "deleted": 0, "skipped": 0}

    settings = get_settings()
    current = now or utc_now()
    totals = {"terminated": 0, "deleted": 0, "skipped": 0}
    with SessionLocal() as db:
        sessions = list(
            db.scalars(
                select(MCPRunnerSession).where(
                    MCPRunnerSession.status == "running",
                    MCPRunnerSession.expires_at <= current,
                )
            ).all()
        )
        for session in sessions:
            try:
                backend = get_sandbox_backend_registry().for_backend_id(
                    session.backend_id, settings, "python-node"
                )
                backend.delete(SandboxSessionHandle(session.session_id, session.backend_ref))
            except Exception:  # A transient daemon error should be retried next sweep.
                totals["skipped"] += 1
                continue
            totals["deleted"] += 1
            totals["terminated"] += 1
            session.status = "terminated"
        db.commit()
    _note_sweep_ran("sweep.mcp_runner_cleanup")
    return totals


async def mcp_runner_cleanup_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    interval = max(
        1,
        interval_seconds
        if interval_seconds is not None
        else get_settings().mcp_stdio_cleanup_interval_seconds,
    )
    while not stop.is_set():
        try:
            await asyncio.to_thread(run_mcp_runner_cleanup_sweep)
        except Exception:
            logger.exception("Periodic MCP runner cleanup wake-up failed")
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue


def run_voice_turn_sweep() -> dict[str, Any]:
    """Settle voice turns no worker ever acknowledged (see ``voice/turns.py``).

    Worker-local sweeps cover a live call, but not a worker that died, a pipeline
    rebuilt mid-turn, or a call that ended while a turn was still ``accepted``.
    This is the process-wide backstop: one indexed query for the sessions that
    still hold open turns, then an age- and evidence-gated close per session.
    """
    from app.voice.turns import run_stale_turn_sweep

    totals = run_stale_turn_sweep()
    if totals.get("closed"):
        logger.warning(
            "Voice turn sweep closed %s stuck turns across %s sessions",
            totals["closed"],
            totals["sessions"],
        )
    return totals


async def voice_turn_sweep_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    """Periodic aging sweep for stuck voice turns."""

    interval = max(
        5,
        interval_seconds
        if interval_seconds is not None
        else int(get_settings().voice_turn_sweep_interval_seconds),
    )
    while not stop.is_set():
        try:
            await asyncio.to_thread(run_voice_turn_sweep)
        except Exception:
            logger.debug("Voice turn sweep round skipped", exc_info=True)
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue


def run_voice_session_reaper() -> dict[str, Any]:
    """Close abandoned calls (see ``voice/reaper.py``).

    The durable session TTL: a call whose peer is gone but whose row still says
    ``active`` keeps a realtime ASR session and a bidirectional TTS stream open
    for ever.  Nothing else in the system ends it.
    """
    from app.voice.reaper import run_voice_session_idle_sweep

    totals = run_voice_session_idle_sweep()
    if totals.get("closed"):
        logger.warning(
            "Voice session reaper closed %s abandoned session(s) (%s idle, %s kept "
            "because their pipeline is still live)",
            totals["closed"],
            totals.get("idle"),
            totals.get("skipped_local"),
        )
    return totals


async def voice_session_reaper_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    """Periodic idle sweep over active voice sessions."""

    interval = max(
        15,
        interval_seconds
        if interval_seconds is not None
        else int(get_settings().voice_session_reaper_interval_seconds),
    )
    while not stop.is_set():
        try:
            await asyncio.to_thread(run_voice_session_reaper)
        except Exception:
            logger.debug("Voice session reaper round skipped", exc_info=True)
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue


async def sqlite_layout_scheduler(stop: asyncio.Event) -> None:
    """Keep expensive rollback verification off the startup and checkpoint paths."""
    from app.core.database import active_stream_count, reclaim_layout

    first = True
    while not stop.is_set():
        try:
            if first or not active_stream_count():
                await asyncio.to_thread(reclaim_layout, healthy=True, collect=not first)
                first = False
        except Exception:
            logger.warning('SQLite layout maintenance deferred', exc_info=True)
        try:
            await asyncio.wait_for(stop.wait(), timeout=300)
        except TimeoutError:
            continue


async def wal_checkpoint_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    """Periodically compact the SQLite WAL so autocheckpoint stays cheap.

    See ``app.core.database.run_wal_checkpoint`` for why: a multi-MB WAL turns
    the first write commit past the autocheckpoint threshold into a long-lived
    holder of the single SQLite write lock, which can starve concurrent
    message streams with ``database is locked``.  The checkpoint itself is
    best-effort and never waits on a busy database; this loop only keeps the
    WAL small so normal commits stay fast.  Disabled when
    ``wal_checkpoint_interval_seconds`` is 0.
    """

    interval = interval_seconds if interval_seconds is not None else get_settings().wal_checkpoint_interval_seconds
    if interval <= 0:
        return
    interval = max(5, interval)
    metrics_ticks = 0
    while not stop.is_set():
        try:
            await asyncio.to_thread(run_wal_checkpoint)
        except Exception:
            logger.debug("WAL checkpoint round skipped", exc_info=True)
        # v2.0: write-gate watchdog — force-release a stranded hold (possible
        # leak) so the service self-heals instead of wedging every writer.
        try:
            await asyncio.to_thread(run_sqlite_gate_watchdog)
        except Exception:
            logger.debug("SQLite gate watchdog round skipped", exc_info=True)
        # P4-L2: periodically surface SQLite contention/throughput so lock
        # storms and commit pressure stay observable without an external
        # metrics backend. ~once per minute.
        metrics_ticks += 1
        if metrics_ticks >= max(1, round(60 / interval)):
            metrics_ticks = 0
            try:
                metrics = await asyncio.to_thread(snapshot_sqlite_metrics)
                from app.services.sqlite_telemetry import sample_metrics
                await asyncio.to_thread(sample_metrics, metrics)
                logger.info(
                    "SQLite metrics: write_gate_contentions=%s gate_wait_ms=%s "
                    "write_ms=%s locked_retries=%s gate_timeouts=%s "
                    "release_failures=%s gate_held_seconds=%s "
                    "gate_watchdog_resets=%s wal_bytes=%s",
                    int(metrics.get("gate_contentions") or 0),
                    int(metrics.get("gate_wait_ms") or 0),
                    int(metrics.get("write_ms") or 0),
                    int(metrics.get("locked_retries") or 0),
                    int(metrics.get("gate_timeouts") or 0),
                    int(metrics.get("release_failures") or 0),
                    int(metrics.get("gate_held_seconds") or 0),
                    int(metrics.get("gate_watchdog_resets") or 0),
                    int(metrics.get("wal_bytes") or 0),
                )
            except Exception:
                logger.debug("SQLite metrics snapshot failed", exc_info=True)
            # P0-4: surface agent-stream admission so an operator can see
            # whether the deployment is actually saturating before users
            # report it. rejected>0 means callers got an explicit busy
            # response, which is the intended behaviour at the ceiling — but
            # a sustained non-zero rate means the ceiling is too low for the
            # real workload, not that the gate is broken.
            try:
                admission = await asyncio.to_thread(snapshot_admission_metrics)
                logger.info(
                    "Agent stream admission: enabled=%s limit=%s in_flight=%s "
                    "peak=%s acquired=%s released=%s rejected=%s "
                    "pool_capacity=%s conns_per_stream=%s",
                    admission.get("enabled"),
                    admission.get("limit"),
                    admission.get("in_flight"),
                    admission.get("peak_in_flight"),
                    admission.get("acquired"),
                    admission.get("released"),
                    admission.get("rejected"),
                    admission.get("pool_capacity"),
                    admission.get("connections_per_stream"),
                )
            except Exception:
                logger.debug("Admission metrics snapshot failed", exc_info=True)
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue


def _purge_replay_batch(db, table, cutoff, batch):
    # The legacy archive is CREATE TABLE AS SELECT: no primary key/index. Use
    # physical row identities instead of re-scanning the archive for each UUID.
    if table not in ('message_stream_events', 'message_stream_events_archive'):
        raise ValueError('Unexpected replay table')
    pg = db.get_bind().dialect.name == 'postgresql'
    identity = 'ctid' if pg else 'rowid'
    order = 'ORDER BY e.created_at' if table == 'message_stream_events' else ''
    expired = '''e.created_at < :cutoff AND (EXISTS (
            SELECT 1 FROM messages m WHERE m.id=e.message_id AND m.workspace_id=e.workspace_id
            AND m.status IN ('completed','failed','cancelled') AND m.updated_at < :cutoff
        ) OR NOT EXISTS (SELECT 1 FROM messages m WHERE m.id=e.message_id))'''
    candidates = f'SELECT e.{identity} FROM {table} e WHERE {expired} {order} LIMIT :batch'
    params = {'cutoff': cutoff, 'batch': batch}
    if pg:
        return db.execute(text(f'DELETE FROM {table} WHERE ctid IN ({candidates} FOR UPDATE SKIP LOCKED)'), params).rowcount
    # SQLite has one writer. Scan without a write lock, then recheck eligibility
    # for just these rowids in case the message resumed or a rowid was reused.
    from app.core.database import active_stream_count
    rowids = list(db.scalars(text(candidates), params))
    if not rowids or active_stream_count():
        return 0
    sql = text(f'DELETE FROM {table} AS e WHERE e.rowid IN :ids AND {expired}').bindparams(bindparam('ids', expanding=True))
    return db.execute(sql, {'ids': rowids, 'cutoff': cutoff}).rowcount


def run_stream_events_retention(*, now: datetime | None = None) -> int:
    """Purge stream events of long-terminal messages (P4-L1).

    ``message_stream_events`` is an append-only transport/replay projection;
    the authoritative rows are ``messages``/``message_parts``. Events belonging
    to messages that reached a terminal status (completed/failed/cancelled)
    older than ``stream_event_retention_days`` and expired replays of deleted
    messages are deleted so the table cannot
    grow without bound. In-flight streams (pending/streaming/interrupted) are
    never touched. Deferred while agent streams are generating, and fenced by
    the advisory lock so multiple processes cannot purge concurrently. Returns
    the number of deleted rows.
    """

    settings = get_settings()
    if not settings.stream_event_retention_enabled:
        return 0
    retention_days = settings.stream_event_retention_days
    if retention_days <= 0:
        return 0
    if _should_defer_sweep("sweep.stream_events_retention"):
        return 0
    cutoff = (now or utc_now()) - timedelta(days=retention_days)
    with SessionLocal() as lock_db:
        lock_token = acquire_advisory_lock(
            lock_db, "sweep.stream_events_retention", ttl_seconds=600
        )
    if lock_token is None:
        return 0
    try:
        from app.core.database import active_stream_count

        batch_size = 2_000
        deleted = 0
        with SessionLocal() as db:
            tables = ['message_stream_events']
            if inspect(db.connection()).has_table('message_stream_events_archive'):
                tables.append('message_stream_events_archive')
            for table in tables:
                for _ in range(16):
                    if active_stream_count() > 0:
                        break
                    n = _purge_replay_batch(db, table, cutoff, batch_size)
                    commit_with_locked_retry(db)
                    deleted += n
                    if n < batch_size:
                        break
        if deleted:
            logger.info(
                "Stream-event retention purged %s rows (older than %s days)",
                deleted,
                retention_days,
            )
        _note_sweep_ran("sweep.stream_events_retention")
        return deleted
    except Exception:
        logger.exception("Stream-event retention sweep failed")
        return 0
    finally:
        try:
            with SessionLocal() as lock_db:
                release_advisory_lock(
                    lock_db, "sweep.stream_events_retention", lock_token
                )
        except Exception:  # pragma: no cover - defensive
            pass


async def stream_events_retention_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    """Periodically purge old terminal-message stream events (P4-L1)."""

    interval = max(
        300,
        interval_seconds
        if interval_seconds is not None
        else get_settings().stream_event_retention_interval_seconds,
    )
    while not stop.is_set():
        try:
            await asyncio.to_thread(run_stream_events_retention)
        except Exception:
            logger.exception("Stream-event retention wake-up failed")
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue


# M5: hot append-only projection tables whose authoritative rows live
# elsewhere (messages/message_parts for stream events; sandbox_agent_tasks
# for agent events). Rows older than the archive window move into same-schema
# ``*_archive`` cold tables instead of being deleted. memory_events is NOT
# here: it is the event-sourced authoritative store and replay depends on it.
_HOT_ARCHIVE_TABLES: tuple[tuple[str, str], ...] = (
    ("message_stream_events", "message_stream_events_archive"),
    ("sandbox_agent_events", "sandbox_agent_events_archive"),
)


def _archive_sqlite_batch(db, source, archive, cutoff, batch):
    from app.core.database import WritePriority, active_stream_count, sqlite_write_priority

    if (source, archive) not in _HOT_ARCHIVE_TABLES:
        raise ValueError("Unexpected archive table")
    eligible = "e.created_at < :cutoff"
    if source == "message_stream_events":
        eligible += """ AND EXISTS (SELECT 1 FROM messages m
            WHERE m.id=e.message_id AND m.workspace_id=e.workspace_id
            AND m.status IN ('completed','failed','cancelled') AND m.updated_at < :cutoff)"""
    # The potentially long search runs before acquiring SQLite's writer. A
    # resumed message or a reused rowid must pass the predicate again below.
    rowids = list(db.scalars(text(
        f"SELECT e.rowid FROM {source} e WHERE {eligible} ORDER BY e.created_at,e.rowid LIMIT :batch"
    ), {"cutoff": cutoff, "batch": batch}))
    if not rowids or active_stream_count():
        return 0
    predicate = f"e.rowid IN :ids AND {eligible}"
    params = {"ids": rowids, "cutoff": cutoff}
    with sqlite_write_priority(WritePriority.BACKGROUND):
        inserted = db.execute(text(
            f"INSERT INTO {archive} SELECT e.* FROM {source} e WHERE {predicate}"
        ).bindparams(bindparam("ids", expanding=True)), params).rowcount
        deleted = db.execute(text(
            f"DELETE FROM {source} AS e WHERE {predicate}"
        ).bindparams(bindparam("ids", expanding=True)), params).rowcount
        if deleted != inserted:
            db.rollback()
            raise RuntimeError(f"Archive mismatch for {source}: inserted={inserted} deleted={deleted}")
        commit_with_locked_retry(db)
    return inserted


def run_hot_table_archive(*, now: datetime | None = None) -> dict[str, int]:
    """Archive old rows of hot append-only projection tables into cold tables.

    Batch-moves rows older than ``hot_table_archive_days`` from
    ``message_stream_events`` / ``sandbox_agent_events`` into same-schema
    ``*_archive`` tables (created on demand), then deletes them from the hot
    table. Fenced by the advisory lock and deferred while agent streams are
    generating, like the other maintenance sweeps. Returns
    ``{source_table: moved_rows}``.
    """

    settings = get_settings()
    if not settings.hot_table_archive_enabled:
        return {}
    days = settings.hot_table_archive_days
    if days <= 0:
        return {}
    if _should_defer_sweep("sweep.hot_table_archive"):
        return {}
    cutoff = (now or utc_now()) - timedelta(days=days)
    with SessionLocal() as lock_db:
        lock_token = acquire_advisory_lock(
            lock_db, "sweep.hot_table_archive", ttl_seconds=1200
        )
    if lock_token is None:
        return {}
    moved: dict[str, int] = {}
    try:
        batch = max(100, min(int(settings.hot_table_archive_batch_size), 20_000))
        with SessionLocal() as db:
            for source, archive in _HOT_ARCHIVE_TABLES:
                replay = source == 'message_stream_events'
                if (replay and settings.stream_event_retention_enabled
                        and 0 < settings.stream_event_retention_days <= days):
                    # Expired events will be purged directly. Do not race the
                    # retention job by copying them into the same DB first.
                    moved[source] = 0
                    continue
                eligible = 'created_at < :cutoff'
                if replay:
                    eligible += (" AND message_id IN (SELECT id FROM messages WHERE "
                                 "status IN ('completed','failed','cancelled') AND updated_at < :cutoff)")
                db.execute(
                    text(
                        f"CREATE TABLE IF NOT EXISTS {archive} AS "
                        f"SELECT * FROM {source} WHERE 1=0"
                    )
                )
                db.commit()
                table_total = 0
                from app.core.database import active_stream_count

                postgres = db.connection().dialect.name == "postgresql"
                chunk = batch if postgres else min(batch, 500)
                while postgres or table_total < 32_000:
                    if active_stream_count() > 0:
                        break
                    if postgres:
                        inserted = int(db.execute(text(
                            f"WITH removed AS (DELETE FROM {source} WHERE id IN ("
                            f"SELECT id FROM {source} WHERE {eligible} ORDER BY created_at, id LIMIT :batch) RETURNING *) "
                            f"INSERT INTO {archive} SELECT * FROM removed"
                        ), {"cutoff": cutoff, "batch": batch}).rowcount or 0)
                        db.commit()
                        table_total += inserted
                        if inserted < batch:
                            break
                        continue
                    inserted = _archive_sqlite_batch(db, source, archive, cutoff, min(chunk, 32_000 - table_total))
                    table_total += inserted
                    if inserted < chunk:
                        break
                moved[source] = table_total
                if table_total:
                    logger.info(
                        "Hot-table archive moved %s rows %s -> %s",
                        table_total,
                        source,
                        archive,
                    )
        _note_sweep_ran("sweep.hot_table_archive")
        return moved
    except Exception:
        logger.exception("Hot-table archive sweep failed")
        return {}
    finally:
        try:
            with SessionLocal() as lock_db:
                release_advisory_lock(
                    lock_db, "sweep.hot_table_archive", lock_token
                )
        except Exception:  # pragma: no cover - defensive
            pass


async def hot_table_archive_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    """Periodically archive old rows of hot append-only projection tables."""

    interval = max(
        600,
        interval_seconds
        if interval_seconds is not None
        else get_settings().hot_table_archive_interval_seconds,
    )
    while not stop.is_set():
        try:
            await asyncio.to_thread(run_hot_table_archive)
        except Exception:
            logger.exception("Hot-table archive wake-up failed")
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue


async def living_agent_heartbeat_scheduler(
    stop: asyncio.Event,
    interval_seconds: int | None = None,
) -> None:
    """Zero-LLM pre-screened periodic heartbeat for enabled Living Agents."""
    from app.services.living_agent_runtime import run_living_agent_heartbeat_sweep

    interval = max(
        300,
        interval_seconds
        if interval_seconds is not None
        else get_settings().living_agent_heartbeat_interval_seconds,
    )
    while not stop.is_set():
        try:
            await asyncio.to_thread(run_living_agent_heartbeat_sweep)
        except Exception:
            logger.exception("Living agent heartbeat sweep failed")
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            continue
