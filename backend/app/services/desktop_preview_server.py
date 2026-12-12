"""Loopback-only live files using the web preview runtime and subapp SDK."""
import json
from pathlib import PurePosixPath
import re
import secrets
import socket
import threading
import time

from fastapi import FastAPI, Request
from fastapi.responses import Response
import uvicorn

from app.core.config import get_settings
from app.core.errors import AppError, install_error_handlers
from app.services import desktop_file_io, desktop_shell


class PreviewServer:
    def __init__(self, settings, prepared, *, subapp_mode=False):
        from app import preview
        from app.api.routers import runtime_libs

        self.login = desktop_shell._login
        self.prepared = prepared
        self.subapp_mode = subapp_mode
        self.settings = settings
        self.token = secrets.token_urlsafe(32)
        self.socket = socket.socket()
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        self.socket.bind(('127.0.0.1', 0))
        self.socket.listen()
        self.origin = f'http://127.0.0.1:{self.socket.getsockname()[1]}'
        app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)
        install_error_handlers(app)
        app.dependency_overrides[get_settings] = lambda: settings
        app.include_router(preview.router)
        app.include_router(runtime_libs.router, prefix='/api/v1')

        @app.middleware('http')
        async def local_owner(request: Request, call_next):
            if request.headers.get('host') != self.origin[7:] or self.login != desktop_shell._login:
                return Response(status_code=403)
            return await call_next(request)

        @app.api_route('/native/' + self.token + '/{path:path}', methods=['GET', 'HEAD'])
        def serve_file(path: str, request: Request):
            from app.services.runtime_libs import runtime_libs_import_map
            from app.services.subapp_bundles import MAX_BUNDLE_FILE_BYTES, _mime_type

            name = desktop_file_io.normalize(path or 'index.html')
            # Only selected web output is exposed through this capability.
            suffix = PurePosixPath(name).suffix.lower()
            allowed = {'.html', '.htm', '.css', '.js', '.mjs', '.json', '.wasm', '.png', '.jpg', '.jpeg',
                '.gif', '.webp', '.avif', '.svg', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.ogg',
                '.wav', '.webm', '.mp4', '.gltf', '.glb'}
            if any(part.startswith('.') for part in PurePosixPath(name).parts) or suffix not in allowed:
                return Response(status_code=404)
            relative = '/'.join(part for part in (prepared['path'], name) if part)
            proof = {'action': 'prepare', 'root': prepared['root'], 'path': prepared['path'],
                     'identity': prepared['identity'], 'must_exist': True}
            desktop_file_io.request(proof)
            value, data = desktop_file_io.request({'action': 'snapshot', 'root': prepared['root'],
                'path': relative, 'require_root': True, 'limit_bytes': MAX_BUNDLE_FILE_BYTES})
            if self.login != desktop_shell._login:
                return Response(status_code=403)
            mime = _mime_type(value['path'])
            headers = {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
                'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'cross-origin',
                'Access-Control-Allow-Origin': '*',
                'Content-Security-Policy': "default-src 'none'; base-uri 'none'; connect-src 'none'; "
                    "form-action 'none'; frame-src 'none'; object-src 'none'; manifest-src 'none'; "
                    "script-src 'self' 'unsafe-inline' https: http:; style-src 'self' 'unsafe-inline' https: http:; "
                    "img-src 'self' data: blob: https: http:; font-src 'self' data: https: http:; "
                    "media-src 'self' data: blob: https: http:; worker-src blob:"}
            if mime == 'text/html':
                # Vite and other static builders commonly emit root-relative
                # asset links. Keep those within this preview capability.
                prefix = '/native/' + self.token
                text = data.decode('utf-8', errors='replace')
                text = re.sub(r'((?:src|href)\s*=\s*[\"\x27])/(?!/)',
                              lambda match: match.group(1) + prefix + '/', text, flags=re.IGNORECASE)
                data = text.encode('utf-8')
                imports = runtime_libs_import_map(settings)
                data = preview._inject_runtime_shim(data, subapp_mode=self.subapp_mode,
                    import_map_json=json.dumps(imports, separators=(',', ':')) if imports['imports'] else None)
            return Response(content=b'' if request.method == 'HEAD' else data, media_type=mime, headers=headers)

        self.app = app
        self.server = uvicorn.Server(uvicorn.Config(app, lifespan='off', access_log=False, log_level='error',
            proxy_headers=False, timeout_graceful_shutdown=2))
        self.thread = threading.Thread(target=self.server.run, kwargs={'sockets': [self.socket]}, daemon=True)
        self.thread.start()
        deadline = time.monotonic() + 5
        while not self.server.started and self.thread.is_alive() and time.monotonic() < deadline:
            time.sleep(.01)
        if not self.server.started:
            self.stop()
            raise AppError(503, 'desktop_preview_unavailable', 'Native preview listener could not start')

    def stop(self):
        self.server.should_exit = True
        self.thread.join(timeout=5)
        self.socket.close()
