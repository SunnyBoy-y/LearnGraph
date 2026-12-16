"""Physical project roots for the standalone desktop, never server directories."""
from __future__ import annotations

import hashlib
import json
import os
import mimetypes
from datetime import datetime, timezone
from types import SimpleNamespace
from pathlib import Path
import re
import subprocess
import threading
import tempfile

from sqlalchemy import func, select

from app.core.errors import AppError
from app.domain.models import Project
from app.services import desktop_shell

_picker = threading.Lock()
_root_binding = threading.Lock()


def native_enabled(settings) -> bool:
    return desktop_shell.is_native_host(settings)


def require_owner(settings, workspace_id, principal) -> Path:
    runtime = SimpleNamespace(settings=settings, workspace_id=workspace_id, actor_id=principal.user_id,
                              extensions=SimpleNamespace(principal=principal))
    if not desktop_shell.enabled(runtime):
        raise AppError(403, "desktop_directory_unavailable", "Only the signed-in desktop owner can select local directories")
    return desktop_shell._login[1].parent / "projects"


def prepare_directory(db, settings, workspace_id, principal, project, requested: str | None) -> Path | None:
    if not native_enabled(settings):
        if requested is not None:
            raise AppError(422, "local_project_desktop_only", "Local project directories are only available in the desktop app")
        return None
    default_root = require_owner(settings, workspace_id, principal)
    try:
        if requested is not None:
            target = Path(requested.strip()).expanduser()
            if not target.is_absolute():
                raise AppError(422, "invalid_project_directory", "Project directory must be an absolute path")
            target = target.resolve()
        else:
            default_root.mkdir(parents=True, exist_ok=True)
            name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", project.title).strip(" .")[:80].rstrip(" .") or "project"
            if name.split(".")[0].upper() in {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(10)), *(f"LPT{i}" for i in range(10))}:
                name = "_" + name
            target = default_root / name
            if target.exists():
                target = default_root / f"{name}-{project.id[:8]}"
        if db.scalar(select(Project.id).where(func.lower(Project.local_path) == str(target).lower(), Project.id != project.id)):
            raise AppError(409, "project_directory_in_use", "This folder already belongs to a project, including archived projects")
        if target.exists() and not target.is_dir():
            raise AppError(422, "invalid_project_directory", "Project path is not a folder")
        # Only create the requested leaf. A typo must not create an arbitrary tree.
        target.mkdir(exist_ok=True)
        project.local_path = str(target)
        return target
    except (OSError, ValueError) as exc:
        raise AppError(422, "project_directory_failed", "Cannot use this project folder; check its parent directory and permissions") from exc


def project_root(project: Project, settings, *, verify=True) -> Path | None:
    if not native_enabled(settings) or not project.local_path:
        return None
    root = Path(project.local_path)
    if verify and (root.resolve() != root or not root.is_dir()):
        raise AppError(409, "project_directory_missing", "The project folder is missing or redirected; restore it before continuing")
    return root


def session_project_root(db, settings, workspace_id: str, session_id: str, *, verify=True) -> Path | None:
    if not native_enabled(settings):
        return None
    from app.services.session_file_scope import resolve_session_file_scope
    scope = resolve_session_file_scope(db, workspace_id, session_id)
    if not scope.key.startswith("project:"):
        return None
    return bound_project_root(db, settings, workspace_id, scope.key[8:], verify=verify)


def bound_project_root(db, settings, workspace_id: str, project_id: str, *, verify=True) -> Path:
    project = db.scalar(select(Project).where(Project.workspace_id == workspace_id, Project.id == project_id))
    if project is None or not native_enabled(settings):
        raise AppError(404, 'project_not_found', 'Project was not found')
    if not project.local_path:
        # Existing desktop projects predate local_path. Bind them once to the
        # same physical directory convention used by new projects.
        with _root_binding:
            db.refresh(project, attribute_names=['local_path'])
            if not project.local_path:
                principal = SimpleNamespace(user_id='bootstrap-admin', session_id=desktop_shell._login[0])
                prepare_directory(db, settings, workspace_id, principal, project, None)
                db.flush()
    root = project_root(project, settings, verify=verify)
    if root is None:
        raise AppError(409, 'project_directory_missing', 'The project folder is unavailable')
    return root


def local_file(root: Path, path: str) -> Path:
    from pathlib import PurePosixPath
    relative = PurePosixPath(path)
    if not path or relative.is_absolute() or ".." in relative.parts or any(c in path for c in '\\:\0'):
        raise AppError(404, "session_file_not_found", "Project file was not found")
    target = root.joinpath(*relative.parts)
    if target.resolve() != target or not target.is_relative_to(root):
        raise AppError(404, "session_file_not_found", "Project file is redirected or outside the project")
    return target


def directory_files(root: Path) -> list[dict]:
    entries = []
    visited = 0
    for directory, folders, names in os.walk(root, followlinks=False):
        visited += 1
        folders[:] = sorted(name for name in folders if name not in {".git", "node_modules", ".venv", "__pycache__"}
                            and (Path(directory) / name).resolve() == Path(directory) / name)
        if visited > 2000 or len(entries) + len(names) > 5000:
            raise AppError(413, "project_directory_too_large", "Project folder has too many files to list; use the local terminal")
        for name in sorted(names):
            target = Path(directory) / name
            if target.resolve() != target or not target.is_file():
                continue
            stat = target.stat()
            mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
            entries.append({"file_id": None, "filename": name, "path": target.relative_to(root).as_posix(),
                            "mime_type": mime, "size_bytes": stat.st_size, "origin": "agent_workspace_file",
                            "source": "desktop_project", "message_id": None, "relation": None,
                            "is_image": mime.startswith("image/"), "storage_status": "stored", "prompt_summary": None,
                            "created_at": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat()})
    return entries


def write_session_file(db, settings, workspace_id, session_id, path, data) -> None:
    root = session_project_root(db, settings, workspace_id, session_id)
    if root is None:
        return
    target = local_file(root, path)
    temp = None
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        local_file(root, path)
        with tempfile.NamedTemporaryFile(dir=target.parent, prefix=".learngraph-", suffix=".tmp", delete=False) as output:
            temp = Path(output.name)
            output.write(data)
        os.replace(temp, target)
    except OSError as exc:
        raise AppError(422, "project_file_write_failed", "Cannot write the project file; check folder permissions") from exc
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def choose_directory(settings, workspace_id, principal) -> dict:
    require_owner(settings, workspace_id, principal)
    if not _picker.acquire(blocking=False):
        raise AppError(409, "project_directory_picker_busy", "A folder picker is already open")
    try:
        from app.services import desktop_platform
        if desktop_platform.runtime() == desktop_platform.MACOS:
            script = 'POSIX path of (choose folder with prompt "LearnGraph - Select project folder")'
            result = subprocess.run(["/usr/bin/osascript", "-e", script],
                                    capture_output=True, timeout=120)
            require_owner(settings, workspace_id, principal)
            if result.returncode:
                if b"User canceled" in result.stderr or b"(-128)" in result.stderr:
                    return {"path": None}
                raise OSError("Folder picker failed")
            selected = result.stdout.decode("utf-8", "replace").strip()
            path = str(Path(selected)) if selected else None
        else:
            binary = desktop_shell._system_directory() / "WindowsPowerShell/v1.0/powershell.exe"
            script = (
                "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); "
                "Add-Type -AssemblyName System.Windows.Forms; "
                "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog; "
                "$dialog.Description = 'LearnGraph - Select project folder'; "
                "$dialog.ShowNewFolderButton = $true; "
                "try { if ($dialog.ShowDialog() -eq 'OK') { ConvertTo-Json -Compress -InputObject $dialog.SelectedPath } "
                "else { 'null' } } finally { $dialog.Dispose() }"
            )
            result = subprocess.run([str(binary), "-NoLogo", "-NoProfile", "-STA", "-Command", script],
                                    capture_output=True, timeout=120, creationflags=subprocess.CREATE_NO_WINDOW)
            require_owner(settings, workspace_id, principal)
            if result.returncode:
                raise OSError("Folder picker failed")
            path = json.loads(result.stdout.decode("utf-8-sig").strip())
        if path is not None and (not isinstance(path, str) or not Path(path).is_dir()):
            raise ValueError("Invalid folder picker result")
        return {"path": path}
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise AppError(503, "project_directory_picker_failed", "Cannot open the folder picker; enter an absolute folder path instead") from exc
    finally:
        _picker.release()


def import_project_file(db, settings, workspace_id: str, project_id: str, record, storage) -> None:
    project = db.scalar(select(Project).where(Project.workspace_id == workspace_id, Project.id == project_id))
    root = project_root(project, settings) if project else None
    if root is None:
        return
    name = Path(record.original_name).name
    if not name or any(char in name for char in '<>:"/\\|?*\0'):
        raise AppError(422, "invalid_project_filename", "File name cannot be used in a Windows folder")
    data = storage.read_bytes(record.object_key, limit_bytes=settings.max_upload_bytes)
    for name in (name, f"{Path(name).stem}-{record.id}{Path(name).suffix}"):
        target = root / name
        if target.resolve() != target:
            raise AppError(409, "project_file_redirected", "The destination file is redirected")
        created = False
        try:
            with target.open("xb") as output:
                created = True
                output.write(data)
            return
        except FileExistsError:
            if target.is_file() and target.stat().st_size == len(data):
                with target.open("rb") as source:
                    if hashlib.file_digest(source, "sha256").hexdigest() == record.sha256:
                        return
        except OSError as exc:
            if created:
                target.unlink(missing_ok=True)
            raise AppError(422, "project_file_write_failed", "Cannot import the project file; check folder permissions") from exc
    raise AppError(409, "project_file_conflict", "The project already contains a different file at this path")
