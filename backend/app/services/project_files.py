"""Project file operations over the same logical paths used by chat tools."""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

from app.core.config import running_in_container
from app.core.errors import AppError
from app.domain.models import FileRecord, Project, WorkspaceSetting
from app.providers.remote.sandbox import SandboxCapabilityMismatch, validate_agent_workspace_path
from app.services.authorization import AuthorizationService
from app.services.desktop_shell import is_native_host
from app.services.session_file_scope import resolve_session_file_scope
from app.services.session_files import collect_session_files
from app.services.session_workspace import SessionWorkspaceService


class ProjectFileAction(BaseModel):
    operation: Literal['mkdir', 'attach', 'move']
    path: str = Field(min_length=1, max_length=255)
    previous_path: str | None = Field(default=None, max_length=255)
    file_id: str | None = Field(default=None, max_length=64)


def available(settings) -> bool:
    return running_in_container() and not is_native_host(settings)


def checked_path(path: str) -> str:
    try:
        if (validate_agent_workspace_path(path) == path
                and all(part.strip() == part for part in path.split('/'))
                and all(c.isprintable() for c in path)):
            return path
    except SandboxCapabilityMismatch:
        pass
    raise AppError(422, 'invalid_project_path', '文件名或路径无效。')


def parent_paths(path: str):
    while '/' in path:
        path = path.rsplit('/', 1)[0]
        yield path


class ProjectFiles:
    def __init__(self, db, context, settings, session_id: str, *, write: bool):
        self.db = db
        self.workspace = context.workspace
        self.auth = AuthorizationService(db, context.principal)
        self.session_id = session_id
        workspace_id = context.workspace_id
        scope = resolve_session_file_scope(db, workspace_id, session_id)
        if not available(settings) or not scope.key.startswith('project:'):
            raise AppError(404, 'project_required', '仅项目会话支持管理文件。')
        project_id = scope.key.removeprefix('project:')
        is_project_scope = session_id.startswith('project:')
        self.can_write = False if is_project_scope else (self.allowed('project', project_id, 'write') and self.allowed('session', session_id, 'write'))
        if not self.allowed('project', project_id) or (write and not self.can_write):
            raise AppError(403, 'project_access_denied', '无权管理项目文件。')
        if write:
            # Serialize path checks across sessions, including SQLite where FOR UPDATE is ignored.
            lock = db.execute(update(Project).where(
                Project.workspace_id == workspace_id, Project.id == project_id, Project.status == 'active',
            ).values(updated_at=Project.updated_at))
            if not lock.rowcount or resolve_session_file_scope(db, workspace_id, session_id).key != scope.key:
                raise AppError(409, 'project_changed', '项目已变动，请刷新重试。')
        self.service = SessionWorkspaceService(db, workspace_id, context.principal.user_id, settings, defer_storage=True)
        self.folder_key = f'project-folders:{project_id}'
        self.setting = db.scalar(select(WorkspaceSetting).where(
            WorkspaceSetting.workspace_id == workspace_id, WorkspaceSetting.key == self.folder_key,
        ))
        self.explicit = set(self.setting.value if self.setting else [])
        self.files = collect_session_files(db, workspace_id=workspace_id, session_id=session_id, include_native=False)
        self.paths = {item['path'] or item['filename'] for item in self.files}
        self.folders = self.explicit.copy()
        for path in self.paths | self.explicit:
            self.folders.update(parent_paths(path))

    def allowed(self, kind, key, permission='read'):
        return self.auth.can_access_resource(self.workspace, kind, key, permission)

    def perform(self, action: ProjectFileAction):
        path = checked_path(action.path)
        parent = path.rpartition('/')[0]
        if parent and parent not in self.folders:
            raise AppError(409, 'folder_missing', '目标文件夹已变动，请刷新重试。')
        if path in self.paths or path in self.folders or self.paths.intersection(parent_paths(path)):
            raise AppError(409, 'project_path_exists', '已有同名文件或文件夹。')
        if action.operation == 'mkdir':
            self.explicit.add(path)
        elif action.operation == 'attach':
            if any(item['file_id'] == action.file_id for item in self.files):
                raise AppError(409, 'project_file_exists', '该文件已在项目中，可直接移动。')
            self.link(action.file_id, path)
        else:
            self.move(action, path)
        if self.explicit:
            if self.setting is None:
                self.setting = WorkspaceSetting(workspace_id=self.workspace.id, key=self.folder_key)
                self.db.add(self.setting)
            self.setting.value = sorted(self.explicit)
        try:
            self.db.commit()
        except IntegrityError as exc:
            self.db.rollback()
            raise AppError(409, 'project_changed', '文件已变动，请刷新重试。') from exc

    def link(self, file_id, path):
        if not file_id or not self.allowed('file', file_id):
            raise AppError(404, 'file_not_found', '文件不存在或无权访问。')
        record = self.db.get(FileRecord, file_id)
        if not record or record.storage_status != 'stored':
            raise AppError(409, 'file_unavailable', '文件暂时不可用。')
        self.service.link_file_record(chat_session_id=self.session_id, file=record, path=path,
                                      exact_path=True, materialize_native=False)

    def move(self, action, path):
        source = next((item for item in self.files if item['file_id'] == action.file_id
                       and (item['path'] or item['filename']) == action.previous_path), None)
        if source is None:
            raise AppError(409, 'project_changed', '文件已变动，请刷新重试。')
        if source['path'] is None:
            self.link(action.file_id, path)
            return
        entry = self.service.get_entry(self.session_id, source['path'])
        if entry.file_id != action.file_id or not self.allowed('session', entry.chat_session_id, 'write'):
            raise AppError(403, 'file_access_denied', '无权移动此文件。')
        self.explicit.update(parent_paths(entry.path))
        entry.path = path
