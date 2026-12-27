"""Virtual directories retain every readable location of a single library file."""
from collections import defaultdict

from sqlalchemy import select

from app.domain.models import ChatSession, FileReference, Project
from app.domain.schemas.files import FileDirectory


def attach_directories(db, context, authz, files, links, readable_sessions):
    workspace = context.workspace_id
    sessions, seen = {}, set()
    pending = set(readable_sessions)
    while pending:
        seen.update(pending)
        rows = db.execute(select(ChatSession.id, ChatSession.parent_session_id, ChatSession.project_id, ChatSession.title).where(
            ChatSession.workspace_id == workspace, ChatSession.id.in_(pending),
        )).all()
        sessions.update((row.id, row) for row in rows)
        pending = {row.parent_session_id for row in rows if row.parent_session_id and row.parent_session_id not in seen}
    file_ids = [file.id for file in files]
    project_links = db.execute(select(FileReference.file_id, FileReference.target_id).where(
        FileReference.workspace_id == workspace, FileReference.target_type == 'project', FileReference.file_id.in_(file_ids),
    )).all()
    project_ids = {row.project_id for row in sessions.values() if row.project_id} | {project_id for _, project_id in project_links}
    projects = dict(db.execute(select(Project.id, Project.title).where(
        Project.workspace_id == workspace, Project.id.in_(project_ids),
    )).all())
    readable_projects = authz.filter_accessible_ids(context.workspace, 'project', list(projects), 'read')
    locations = defaultdict(dict)

    def add_project(file_id, project_id):
        if project_id in readable_projects:
            key = f'project:{project_id}'
            locations[file_id][key] = FileDirectory(id=key, title=projects[project_id], kind='project')

    for file_id, project_id in project_links:
        add_project(file_id, project_id)
    roots = {}
    for file_id, session_id, *_ in links:
        if session_id not in readable_sessions:
            continue
        root = sessions.get(session_id)
        if root is None:
            continue
        visited = set()
        while root.parent_session_id in sessions and root.id not in visited:
            visited.add(root.id)
            root = sessions[root.parent_session_id]
        if root.id in visited:
            continue
        if root.project_id:
            add_project(file_id, root.project_id)
        else:
            roots[session_id] = root.id
    allowed = authz.filter_accessible_ids(context.workspace, 'session', list(set(roots.values())), 'read')
    for file_id, session_id, *_ in links:
        root_id = roots.get(session_id)
        if root_id in allowed:
            key = f'session:{root_id}'
            locations[file_id][key] = FileDirectory(id=key, title=sessions[root_id].title, kind='session')
    for file in files:
        file.directories = list(locations[file.id].values())
