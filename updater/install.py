"""Install the bundled release using only the NAS host's Docker Engine."""
from __future__ import annotations

import argparse
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys

BUNDLE = Path("/opt/learngraph/deployment")
BOOTSTRAP = r'''
import json, os, sys, urllib.request
from pathlib import Path
token = Path(os.environ['SANDBOXD_ADMIN_TOKEN_FILE']).read_text().strip()
image = sys.argv[1]
digest = None
for kind in ('python-node', 'python-node-browser'):
    request = urllib.request.Request(
        'http://127.0.0.1:8090/v1/bootstrap/jobs',
        data=json.dumps({'runtime_kind': kind, 'image_tag': digest or image}).encode(),
        headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'},
        method='POST',
    )
    with urllib.request.urlopen(request, timeout=1800) as response:
        result = json.load(response)
    if result.get('smoke_status') != 'passed':
        raise RuntimeError('Sandbox initialization did not pass its execution probe')
    current = result.get('image_digest', '')
    if '@sha256:' not in current and not current.startswith('sha256:'):
        raise RuntimeError('Sandbox initialization returned an unpinned image')
    if digest and current != digest:
        raise RuntimeError('Code and browser runtimes must use the same image')
    digest = current
    print(kind + ': execution probe passed', flush=True)
'''


def host_name(value: str) -> str:
    value = value.strip().strip("[]")
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        if len(value) > 253 or not all(
            re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", part)
            for part in value.split(".")
        ):
            raise argparse.ArgumentTypeError("--host must be the NAS IP address or hostname")
        return value
    if address.is_unspecified or address.is_multicast:
        raise argparse.ArgumentTypeError("--host must be an address the browser can reach")
    return f"[{address}]" if address.version == 6 else str(address)


def prepare(root: Path, bundle: Path, *, host: str, port: int, preview_port: int, project: str) -> bool:
    root = root.resolve()
    values = {
        "COMPOSE_PROJECT_NAME": project,
        "LG_DEPLOY_DIR": root.as_posix(),
        "LEARNGRAPH_LISTEN_HOST": "0.0.0.0",
        "LEARNGRAPH_PORT": str(port),
        "LEARNGRAPH_PREVIEW_PORT": str(preview_port),
        "LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN": f"http://{host}:{preview_port}",
        "LEARNGRAPH_CORS_ORIGINS": json.dumps([f"http://{host}:{port}"]),
    }
    files = {name: (bundle / name).read_bytes() for name in ("docker-compose.yml", "VERSION")}
    files[".env"] = "".join(f"{k}={json.dumps(v)}\n" for k, v in values.items()).encode()
    existing = [name for name in files if (root / name).exists()]
    if existing:
        if len(existing) != len(files) or any((root / name).read_bytes() != data for name, data in files.items()):
            raise RuntimeError("Deployment files already exist. Use a new empty directory; existing settings were preserved.")
        return False  # An identical invocation can resume a failed download/start.
    root.mkdir(parents=True, exist_ok=True)
    for name, data in files.items():
        with (root / name).open("xb") as handle:
            handle.write(data)
    return True


def run(args: list[str], *, capture: bool = False) -> str:
    result = subprocess.run(args, check=True, text=True, encoding="utf-8",
                            stdout=subprocess.PIPE if capture else None)
    return result.stdout.strip() if capture else ""


def bootstrap() -> None:
    model = json.loads(run(["docker", "compose", "config", "--format", "json"], capture=True))
    image = model["services"]["app"]["environment"]["LEARNGRAPH_SANDBOX_PREBUILT_IMAGE"]
    run(["docker", "compose", "exec", "-T", "sandboxd", "python", "-c", BOOTSTRAP, image])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", type=host_name, required=True)
    parser.add_argument("--port", type=int, default=18000)
    parser.add_argument("--preview-port", type=int, default=18001)
    parser.add_argument("--project", default="learngraph")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", args.project):
        parser.error("Invalid Compose project name")
    if not all(1 <= p <= 65535 for p in (args.port, args.preview_port)) or args.port == args.preview_port:
        parser.error("Choose two distinct ports between 1 and 65535")
    engine = json.loads(run(["docker", "info", "--format", "{{json .}}"], capture=True))
    if engine.get("OSType") != "linux" or engine.get("Architecture") not in {"amd64", "x86_64"}:
        parser.error("This release bundle requires a Linux x86_64 Docker Engine")
    run(["docker", "compose", "version"])
    root = Path.cwd()
    fresh = not any((root / name).exists() for name in ("docker-compose.yml", "VERSION", ".env"))
    if fresh and run(["docker", "ps", "-aq", "--filter", f"label=com.docker.compose.project={args.project}"], capture=True):
        raise RuntimeError("That Compose project already exists. Use its original deployment directory or another --project.")
    prepare(root, BUNDLE, host=args.host, port=args.port, preview_port=args.preview_port, project=args.project)
    # Compose runs in the same absolute directory on the host and installer.
    # This is also the path the updater validates before performing upgrades.
    os.environ["COMPOSE_PROJECT_NAME"] = args.project
    os.environ["LG_DEPLOY_DIR"] = root.as_posix()
    run(["docker", "compose", "config", "--quiet"])
    run(["docker", "compose", "pull"])
    run(["docker", "compose", "up", "-d", "--no-build", "--wait", "--wait-timeout", "600"])
    bootstrap()
    run(["docker", "compose", "exec", "-T", "app", "python", "-m", "app.container_runtime", "health"])
    run(["docker", "compose", "ps"])
    print(f"\nLearnGraph is ready: http://{args.host}:{args.port}\nRegister the first administrator account now.", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.CalledProcessError) as exc:
        print(f"Installation stopped: {exc}\nExisting data was retained. Fix the error and rerun the same command.", file=sys.stderr)
        sys.exit(1)
