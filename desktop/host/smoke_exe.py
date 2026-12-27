"""Windows Release acceptance: launch the shipped EXE in an isolated profile."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from urllib.error import URLError
from urllib.parse import urlsplit


def remove_release_profile(root: Path, timeout: float = 15) -> None:
    """Remove only this smoke's generated profile after WebView2 releases it."""
    expected = root.absolute()
    temporary = Path(tempfile.gettempdir()).resolve()
    if expected.parent.resolve() != temporary or not expected.name.startswith('LearnGraphRelease-'):
        raise RuntimeError('Refusing cleanup outside the owned release smoke profile')
    deadline = time.monotonic() + timeout
    while True:
        if expected.is_symlink() or expected.resolve() != expected:
            raise RuntimeError('The release smoke profile changed its cleanup target')
        try:
            shutil.rmtree(expected)
            return
        except FileNotFoundError:
            return
        except PermissionError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.1)


def native_window(pid: int):
    import ctypes
    import ctypes.wintypes as wt

    user = ctypes.WinDLL("user32", use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    user.EnumWindows.argtypes = [callback_type, wt.LPARAM]
    user.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
    user.GetClassNameW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
    user.GetMenu.argtypes = [wt.HWND]
    user.GetMenu.restype = wt.HMENU
    user.GetSystemMenu.argtypes = [wt.HWND, wt.BOOL]
    user.GetSystemMenu.restype = wt.HMENU
    user.GetMenuState.argtypes = [wt.HMENU, wt.UINT, wt.UINT]
    user.GetMenuState.restype = wt.UINT
    windows = []

    @callback_type
    def collect(hwnd, _):
        owner = wt.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            name = ctypes.create_unicode_buffer(128)
            user.GetClassNameW(hwnd, name, len(name))
            if name.value in ("FLUTTER_RUNNER_WIN32_WINDOW", "LEARNGRAPH_NATIVE_WINDOW"):
                windows.append(hwnd)
        return True

    user.EnumWindows(collect, 0)
    assert len(windows) == 1, "Expected one LearnGraph native window"
    hwnd = windows[0]
    assert not user.GetMenu(hwnd), "Desktop must not have a top native menu bar"
    menu = user.GetSystemMenu(hwnd, False)
    for command in (0xA010, 0xA020, 0xA030, 0xA040, 0xA050):
        assert user.GetMenuState(menu, command, 0) != 0xFFFFFFFF, "Desktop system-menu command missing"
    return user, hwnd


def has_workspace_surface(user, hwnd):
    import ctypes
    import ctypes.wintypes as wt

    callback_type = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    user.EnumChildWindows.argtypes = [wt.HWND, callback_type, wt.LPARAM]
    user.GetWindowLongW.argtypes = [wt.HWND, ctypes.c_int]
    user.GetWindowLongW.restype = wt.LONG
    found = []

    @callback_type
    def collect(child, _):
        name = ctypes.create_unicode_buffer(128)
        user.GetClassNameW(child, name, len(name))
        # A native status label is also Static. Only the WebView container has
        # WS_CLIPCHILDREN, so retry-screen labels cannot fake a live WebView.
        if name.value == "Static" and user.GetWindowLongW(child, -16) & 0x02000000:
            found.append(child)
        return True

    user.EnumChildWindows(hwnd, collect, 0)
    return bool(found)


def wait_for_page(port: int, launched: subprocess.Popen) -> int:
    from websockets.sync.client import connect

    deadline = time.monotonic() + 260
    diagnostic = {"stage": "waiting_for_debugger"}
    previous = None
    while time.monotonic() < deadline:
        if launched.poll() is not None:
            raise RuntimeError(f"EXE exited before startup: {launched.returncode}")
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as response:
                tabs = json.load(response)
            diagnostic = {"stage": "waiting_for_page", "targets": len(tabs),
                          "local_pages": sum(tab.get("type") == "page" and
                              urlsplit(tab.get("url", "")).hostname == "127.0.0.1" for tab in tabs)}
            for tab in tabs:
                url = urlsplit(tab.get("url", ""))
                if tab.get("type") != "page" or url.scheme != "http" or url.hostname != "127.0.0.1":
                    continue
                if "/__desktop/start/" in tab["url"]:
                    continue
                with connect(tab["webSocketDebuggerUrl"], open_timeout=3, close_timeout=1) as ws:
                    ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate", "params": {
                        "expression": """(async () => {
                            const token = sessionStorage.getItem('learngraph.access_token');
                            const mounted = !!document.querySelector('#root')?.children.length;
                            if (!token || !mounted) return {ready: false, token: !!token, mounted};
                            const result = await fetch('/api/v1/auth/me', {headers:{Authorization:'Bearer '+token}});
                            const profileResponse = await fetch('/api/v1/deployment/profile');
                            const profile = await profileResponse.json();
                            return {ready: result.ok && profile.single_user && !profile.sandbox_enabled,
                                token: true, mounted, auth_status: result.status, profile_status: profileResponse.status,
                                single_user: profile.single_user, sandbox_enabled: profile.sandbox_enabled};
                        })()""", "awaitPromise": True, "returnByValue": True}}))
                    while True:
                        frame = json.loads(ws.recv(timeout=4))
                        if frame.get("id") == 1:
                            result = frame.get("result", {})
                            value = result.get("result", {}).get("value")
                            diagnostic = {"stage": "evaluating_workspace",
                                          "exception": "exceptionDetails" in result,
                                          "cdp_error": "error" in frame, "state": value}
                            if isinstance(value, dict) and value.get("ready") is True:
                                return url.port
                            break
        except (OSError, TimeoutError, URLError) as error:
            diagnostic = {"stage": "debugger_transport", "error": type(error).__name__,
                          "errno": getattr(error, "errno", None), "status": getattr(error, "code", None)}
        if diagnostic != previous:
            print("Desktop workspace probe: " + json.dumps(diagnostic), flush=True)
            previous = diagnostic
        time.sleep(1)
    raise RuntimeError("Release EXE did not load an authenticated React workspace before timeout: "
                       + json.dumps(diagnostic))


def wait_for_host_exit(log_path: Path) -> None:
    """Await the specific isolated Windows host, not just its listening socket."""
    import ctypes
    import ctypes.wintypes as wt
    import re

    if not log_path.is_file():
        return
    pids = re.findall(r"Started server process \[([0-9]+)\]", log_path.read_text(encoding="utf-8", errors="replace"))
    if not pids:
        return
    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
    api.OpenProcess.restype = wt.HANDLE
    api.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
    api.WaitForSingleObject.restype = wt.DWORD
    api.CloseHandle.argtypes = [wt.HANDLE]
    handle = api.OpenProcess(0x00100000, False, int(pids[-1]))  # SYNCHRONIZE
    if not handle:
        if ctypes.get_last_error() == 87:  # ERROR_INVALID_PARAMETER: PID exited.
            return
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if api.WaitForSingleObject(handle, 15_000) != 0:
            raise RuntimeError("Released the HTTP port but the isolated desktop backend process did not exit.")
    finally:
        api.CloseHandle(handle)


def verify_canvas_library(port: int, *, screenshot_path: Path | None = None) -> None:
    from websockets.sync.client import connect

    with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=3) as response:
        tabs = json.load(response)
    page = next(tab for tab in tabs if tab.get("type") == "page" and tab.get("url", "").startswith("http://127.0.0.1:"))
    expression = """(async () => {
        const manifest = await (await fetch('/api/v1/runtime-libs/manifest.json')).json();
        if (!manifest.imports?.three) throw new Error('Shipped Three.js module is unavailable');
        const moduleUrl = location.origin + '/api/v1/runtime-libs/' + manifest.imports.three;
        document.getElementById('native-three-render-proof')?.remove();
        const frame = document.createElement('iframe');
        frame.id = 'native-three-render-proof';
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.style.cssText = 'position:fixed;left:16px;top:16px;width:400px;height:330px;' +
            'border:1px solid #64748b;background:#101827;z-index:2147483647';
        const result = new Promise((resolve, reject) => {
            const timer = setTimeout(() => { window.removeEventListener('message', listener); reject(new Error('Native Three.js render timeout')); }, 15000);
            const listener = event => {
                if (event.source === frame.contentWindow && event.data?.kind === 'native-library-qa') {
                    clearTimeout(timer);
                    window.removeEventListener('message', listener);
                    resolve({...event.data, origin: event.origin});
                }
            };
            window.addEventListener('message', listener);
        });
        const moduleSource = `
            try {
                const THREE = await import(MODULE_URL);
                const width = 320, height = 240;
                const renderer = new THREE.WebGLRenderer({antialias: false, preserveDrawingBuffer: true});
                renderer.setPixelRatio(1);
                renderer.setSize(width, height);
                document.body.appendChild(renderer.domElement);
                const scene = new THREE.Scene();
                scene.background = new THREE.Color(0x101827);
                const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 100);
                camera.position.set(3, 2.4, 4);
                camera.lookAt(0, 0, 0);
                const gl = renderer.getContext();
                renderer.render(scene, camera);
                const background = new Uint8Array(4);
                gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, background);
                const cube = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.6, 1.6),
                    new THREE.MeshStandardMaterial({color: 0x36c9f0, roughness: 0.45, metalness: 0.1}));
                cube.rotation.set(0.2, 0.45, 0);
                scene.add(cube);
                scene.add(new THREE.HemisphereLight(0xffffff, 0x26344a, 1.2));
                const light = new THREE.DirectionalLight(0xffffff, 3);
                light.position.set(3, 5, 4);
                scene.add(light);
                renderer.render(scene, camera);
                gl.finish();
                const pixels = new Uint8Array(width * height * 4);
                gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
                const differs = offset => Math.abs(pixels[offset] - background[0]) +
                    Math.abs(pixels[offset + 1] - background[1]) +
                    Math.abs(pixels[offset + 2] - background[2]) > 24;
                let nonBackgroundPixels = 0;
                for (let offset = 0; offset < pixels.length; offset += 4) {
                    if (differs(offset)) nonBackgroundPixels++;
                }
                const centerOffset = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
                const glError = gl.getError();
                const rendered = !gl.isContextLost() && glError === gl.NO_ERROR &&
                    renderer.info.render.triangles >= 12 && nonBackgroundPixels > 1000 &&
                    nonBackgroundPixels < width * height * 0.8 && differs(centerOffset);
                const evidence = {kind: 'native-library-qa', revision: THREE.REVISION, rendered,
                    width, height, nonBackgroundPixels, totalPixels: width * height,
                    triangles: renderer.info.render.triangles, glError,
                    backgroundPixel: Array.from(background),
                    centerPixel: Array.from(pixels.slice(centerOffset, centerOffset + 4)),
                    webglVersion: gl.getParameter(gl.VERSION)};
                document.getElementById('proof-status').textContent =
                    evidence.triangles + ' triangles · ' + nonBackgroundPixels + ' rendered pixels';
                parent.postMessage(evidence, '*');
            } catch (error) {
                parent.postMessage({kind: 'native-library-qa', rendered: false, error: String(error)}, '*');
            }
        `;
        frame.srcdoc = '<!doctype html><html><head><style>' +
            'body{margin:0;padding:16px;background:#101827;color:#edf2f7;font:14px Segoe UI,sans-serif}' +
            'h1{margin:0 0 8px;font-size:17px}p{margin:0 0 12px;color:#b6c3d4}canvas{display:block;margin:auto}' +
            '</style></head><body><h1>Three.js WebGL rendering</h1><p id="proof-status">Rendering cube</p>' +
            '<script type="module">' + moduleSource.replace('MODULE_URL', JSON.stringify(moduleUrl)) + '</script></body></html>';
        document.body.appendChild(frame);
        const evidence = await result;
        await new Promise(resolve => setTimeout(resolve, 100));
        const bounds = frame.getBoundingClientRect();
        return {...evidence, bounds: {x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height}};
    })()"""
    with connect(page["webSocketDebuggerUrl"], open_timeout=3, close_timeout=1) as ws:
        def command(request_id, method, params):
            ws.send(json.dumps({"id": request_id, "method": method, "params": params}))
            deadline = time.monotonic() + 20
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("Native canvas verification CDP timeout")
                message = json.loads(ws.recv(timeout=remaining))
                if message.get("id") == request_id:
                    assert "error" not in message, message
                    return message.get("result", {})

        try:
            response = command(1, "Runtime.evaluate", {
                "expression": expression, "awaitPromise": True, "returnByValue": True})
            assert "exceptionDetails" not in response, response
            value = response.get("result", {}).get("value")
            assert isinstance(value, dict) and value.get("revision"), value
            assert value.get("origin") == "null" and value.get("rendered") is True, value
            assert value["nonBackgroundPixels"] > 1000 and value["triangles"] >= 12, value
            proof_directory = os.environ.get("LEARNGRAPH_SMOKE_SCREENSHOT_DIR")
            if screenshot_path is None and proof_directory:
                screenshot_path = Path(proof_directory) / f"threejs-webview2-{port}.png"
            if screenshot_path is not None:
                import base64

                screenshot = command(2, "Page.captureScreenshot", {"format": "png",
                    "fromSurface": True, "clip": {**value["bounds"], "scale": 1}})
                screenshot_path.parent.mkdir(parents=True, exist_ok=True)
                screenshot_path.write_bytes(base64.b64decode(screenshot["data"], validate=True))
            print("PASS: native Three.js WebGL render " + json.dumps({**value,
                "screenshot": str(screenshot_path) if screenshot_path else None}, ensure_ascii=False))
        finally:
            command(3, "Runtime.evaluate", {
                "expression": "document.getElementById('native-three-render-proof')?.remove()"})


def test_exe(release: Path, *, recover=False) -> None:
    if (release / 'learngraph.portable').is_file():
        raise RuntimeError('This smoke isolates installed profiles via LOCALAPPDATA. Use a disposable portable copy and portable data-root assertions instead.')
    with tempfile.TemporaryDirectory(prefix="LearnGraphRelease-") as root:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = dict(os.environ, LOCALAPPDATA=root, WEBVIEW2_USER_DATA_FOLDER=str(Path(root) / "WebView2"),
                   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1",
                   LEARNGRAPH_DATABASE_URL="postgresql://invalid/must-not-be-used")
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        process = subprocess.Popen([str(release / "learngraph.exe")], cwd=release, env=env,
                                   startupinfo=startup, creationflags=subprocess.CREATE_NO_WINDOW)
        backend_port = None
        try:
            backend_port = wait_for_page(port, process)
            verify_canvas_library(port)
            assert (Path(root) / "LearnGraphDesktop" / "learngraph.db").is_file()
            user, hwnd = native_window(process.pid)
            assert has_workspace_surface(user, hwnd), "Expected an active workspace WebView"
            if recover:
                import re
                import signal
                log = Path(root) / "LearnGraphDesktop" / "startup.log"
                pids = re.findall(r"Started server process \[([0-9]+)\]", log.read_text(encoding="utf-8", errors="replace"))
                assert pids, "No isolated backend PID in startup log"
                os.kill(int(pids[-1]), signal.SIGTERM)
                deadline = time.monotonic() + 15
                while has_workspace_surface(user, hwnd) and time.monotonic() < deadline:
                    time.sleep(0.1)
                assert process.poll() is None, "Backend failure must not close the desktop app"
                assert not has_workspace_surface(user, hwnd), "Failed WebView must reveal the retry screen"
        except Exception:
            log = Path(root) / "LearnGraphDesktop" / "startup.log"
            if log.exists():
                print(log.read_text(encoding="utf-8", errors="replace")[-5000:], file=sys.stderr)
            raise
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=15)
            for _ in range(100 if backend_port else 0):
                try:
                    with socket.create_connection(("127.0.0.1", backend_port), timeout=0.2):
                        pass
                except OSError:
                    break
                time.sleep(0.1)
            else:
                if backend_port:
                    raise RuntimeError("Window exited but its local backend remained reachable.")
            wait_for_host_exit(Path(root) / "LearnGraphDesktop" / "startup.log")
            remove_release_profile(Path(root))
    print("PASS: Release EXE has no top menu, retains system-menu actions, "
          + ("reveals retry UI after backend failure." if recover else "loads local React and stops its backend on exit."))


if __name__ == "__main__":
    test_exe(Path(sys.argv[1]).resolve())
    test_exe(Path(sys.argv[1]).resolve(), recover=True)
