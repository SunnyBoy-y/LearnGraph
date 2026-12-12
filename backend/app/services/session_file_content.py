"""Resolve browser-readable session files without starting an execution sandbox."""
from dataclasses import dataclass
import hashlib
import json
from pathlib import PurePosixPath
from urllib.parse import quote

from sqlalchemy import select

from app.core.errors import AppError
from app.domain.models import ContentBlob
from app.providers.ports.storage import ObjectStoragePort
from app.providers.remote.sandbox import SandboxCapabilityMismatch, validate_agent_workspace_path
from app.providers.storage_factory import object_storage_provider
from app.services.authorization import AuthorizationService
from app.services.files import FileService
from app.services.session_files import has_session_file
from app.services.session_workspace import SessionWorkspaceService


def attachment_headers(name: str):
    return {
        "Cache-Control": "private, no-store",
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name, safe='')}",
        "X-Content-Type-Options": "nosniff",
    }


@dataclass(frozen=True)
class SessionFileObject:
    storage: ObjectStoragePort
    key: str
    size: int
    revision: str
    name: str
    mime_type: str = "application/octet-stream"
    weak_revision: bool = False

    def iter_bytes(self, key: str, *, offset: int, length: int):
        return self.chunks(offset, length)

    def chunks(self, offset: int, length: int):
        remaining = length
        try:
            if length == 0:
                self.storage.read_bytes(self.key, limit_bytes=1)
                return
            for chunk in self.storage.iter_bytes(self.key, offset=offset, length=length):
                if len(chunk) > remaining:
                    raise OSError("Object exceeded requested range")
                remaining -= len(chunk)
                yield chunk
            if remaining:
                raise OSError("Incomplete object range")
        except (OSError, AppError) as exc:
            if getattr(self.storage,'native_live',False) and isinstance(exc,AppError):
                raise
            raise AppError(410, "session_file_not_persisted", "文件内容未持久化或已清理，无法读取。") from exc


class NativeSessionStorage:
    """A request-scoped, pinned live file; no filesystem work in the web thread."""
    native_live=True

    def __init__(self,root,required,revision,size):
        self.root,self.required,self.revision,self.size=root,required,revision,size

    def iter_bytes(self,key,*,offset=0,length=None,chunk_size=4*1024*1024):
        from app.services.desktop_file_io import request
        remaining=self.size-offset if length is None else length
        while remaining:
            count=min(remaining,chunk_size,4*1024*1024)
            _,data=request({'action':'range','root':self.root,'path':key,'require_root':self.required,
                'revision':self.revision,'offset':offset,'length':count,'limit_bytes':4*1024*1024})
            if len(data)!=count: raise AppError(409,'session_file_changed','文件内容已变化，请刷新预览。')
            yield data
            offset+=count;remaining-=count

    def read_bytes(self,key,*,limit_bytes):
        if self.size>limit_bytes: raise AppError(413,'file_preview_limit','文件超过读取限制。')
        if self.size==0:
            from app.services.desktop_file_io import request
            request({'action':'range','root':self.root,'path':key,'require_root':self.required,
                'revision':self.revision,'offset':0,'length':0,'limit_bytes':1})
        return b''.join(self.iter_bytes(key,offset=0,length=self.size))


def workspace_stream_key(session_id,path,revision):
    value=json.dumps([session_id,path,revision],ensure_ascii=False,separators=(',',':'))
    return 'workspace-path-v1:'+hashlib.sha256(value.encode('utf-8')).hexdigest()


def range_response(request,item,*,preview_limit=None,media_type=None):
    from itertools import chain
    from fastapi.responses import Response,StreamingResponse
    etag=('W/' if item.weak_revision else '')+f'"session-{item.revision}"'
    headers={**attachment_headers(item.name),'Accept-Ranges':'bytes','ETag':etag}
    if_match=request.headers.get('if-match')
    if if_match and if_match.strip()!='*' and (item.weak_revision or if_match.strip()!=etag):
        return Response(status_code=412,headers=headers)
    raw=request.headers.get('range')
    if_range=request.headers.get('if-range')
    if raw and if_range and (item.weak_revision or if_range.strip()!=etag): raw=None
    start,end,status=0,item.size-1,200
    if raw:
        try:
            if raw[:6].casefold()!='bytes=' or ',' in raw: raise ValueError('Unsupported range')
            left,right=raw[6:].split('-',1)
            if not left:
                suffix=int(right)
                if suffix<=0: raise ValueError('Invalid suffix')
                start=max(0,item.size-suffix)
            else:
                start=int(left);end=int(right) if right else end
            if start<0 or start>=item.size or end<start: raise ValueError('Unsatisfiable range')
            end=min(end,item.size-1);status=206
        except (ValueError,TypeError):
            return Response(status_code=416,headers={**headers,'Content-Range':f'bytes */{item.size}'})
    elif preview_limit is not None and item.size>preview_limit:
        raise AppError(413,'file_preview_limit','文件超过在线预览限制，请下载后查看。')
    length=max(0,end-start+1)
    headers['Content-Length']=str(length)
    if status==206: headers['Content-Range']=f'bytes {start}-{end}/{item.size}'
    stream=item.chunks(start,length)
    try:
        first=next(stream,b'')  # Surface missing/changed/timeout before response headers.
    except BaseException:
        stream.close();raise
    def body():
        try: yield from chain((first,),stream)
        finally: stream.close()
    return StreamingResponse(body(),status_code=status,media_type=media_type or item.mime_type,headers=headers)


def session_file_object(db, context, settings, session_id: str, *, path=None, file_id=None):
    workspace_id = context.workspace_id
    if (path is None) == (file_id is None):
        raise AppError(422, "invalid_session_file", "请选择一个会话文件。")
    if file_id is not None:
        if not AuthorizationService(db, context.principal).can_access_resource(context.workspace, "file", file_id, "read"):
            raise AppError(404, "not_found", "文件不存在或无权访问。")
        if not has_session_file(db, workspace_id=workspace_id, session_id=session_id, file_id=file_id):
            raise AppError(404, "session_file_not_found", "该文件不属于此会话。")
        files = FileService(db, workspace_id, context.principal.user_id, settings)
        record = files.content_record(file_id)
        return SessionFileObject(files.storage, record.object_key, record.size_bytes, record.sha256, record.original_name,record.mime_type)
    from app.services import desktop_shell
    if desktop_shell.is_native_host(settings):
        from types import SimpleNamespace as NS
        runtime=NS(settings=settings,workspace_id=workspace_id,actor_id=context.principal.user_id,
                   extensions=NS(db=db,principal=context.principal))
        from app.services.desktop_files import worker_request
        value,_=worker_request(runtime,session_id,'stat',path)
        scope=value['scope_key'];root=value['root'];raw_revision=value['revision']
        revision=hashlib.sha256(json.dumps([root,scope,raw_revision],ensure_ascii=False).encode('utf-8')).hexdigest()
        storage=NativeSessionStorage(root,scope!='terminal-workspace',raw_revision,value['size_bytes'])
        return SessionFileObject(storage,value['path'],value['size_bytes'],revision,value['filename'],value['mime_type'],True)
    try:
        if validate_agent_workspace_path(path) != path:
            raise ValueError("Noncanonical workspace path")
    except (SandboxCapabilityMismatch, ValueError) as exc:
        raise AppError(404, "session_file_not_found", "会话文件不存在。") from exc
    try:
        entry = SessionWorkspaceService(
            db, workspace_id, context.principal.user_id, settings,
        ).get_entry(session_id, path)
    except AppError as exc:
        if exc.code != "session_workspace_entry_not_found":
            raise
        raise AppError(404, "session_file_not_found", "会话文件不存在或无权访问。") from exc
    blob = db.scalar(select(ContentBlob).where(ContentBlob.workspace_id == workspace_id, ContentBlob.sha256 == entry.blob_sha256))
    if blob is None:
        raise AppError(410, "session_file_not_persisted", "文件未持久化或已清理，无法读取。")
    storage = object_storage_provider(db, workspace_id, settings)
    return SessionFileObject(storage, blob.object_key, blob.size_bytes, blob.sha256, PurePosixPath(path).name,blob.mime_type)


def archive_response(item: SessionFileObject, entry: int | None, revision: str | None, settings):
    from fastapi.responses import JSONResponse, Response
    from app.services.archive_preview import open_archive, read_entry, safe_entry

    if entry is not None and revision != item.revision:
        raise AppError(409, "archive_changed", "压缩包已更改，请刷新目录后重试。")
    with open_archive(item, item.key, item.size, max_size=settings.file_preview_zip_bytes,
                      max_entries=settings.file_preview_zip_entries, timeout=settings.file_preview_zip_seconds) as (archive, deadline):
        if entry is None:
            return JSONResponse({"revision": item.revision, "entries": [
                {"index": index, "path": info.filename, "size": info.file_size, "directory": info.is_dir()}
                for index, info in enumerate(archive.infolist()) if safe_entry(info)
            ]}, headers={"Cache-Control": "private, no-store"})
        name, data = read_entry(archive, entry, deadline, settings.file_preview_zip_member_bytes)
    return Response(data, media_type="application/octet-stream", headers=attachment_headers(name))
