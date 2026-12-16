"""Shared local and Actions preflight. Never start the deployment stack."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[2]
ISOLATED_RUN = ["docker", "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL"]


def check_fresh_install_defaults():
    # A developer's .env or shell overrides must not mask a broken fresh install.
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(('LEARNGRAPH_', 'COMPOSE_', 'LG_'))}
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / 'docker-compose.yml').write_bytes((ROOT / 'docker-compose.yml').read_bytes())
        for template in (False, True):
            if template:
                (root / '.env').write_bytes((ROOT / '.env.example').read_bytes())
            config = subprocess.check_output(['docker', 'compose', 'config', '--format', 'json'], cwd=root, env=env)
            services = json.loads(config)['services']
            updater = services['release-updater']['environment']
            app = services['app']['environment']
            if (updater.get('LEARNGRAPH_UPDATE_SERVICE_ENABLED') != 'true'
                    or app.get('LEARNGRAPH_UPDATE_AGENT_URL') != 'http://release-updater:34116'
                    or app.get('LEARNGRAPH_UPDATE_AGENT_TOKEN_FILE') != '/run/secrets/learngraph-updater/token'):
                raise RuntimeError(f'Fresh Docker install must enable in-app updates (template={template})')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", help="Keep the built image for the hosted Compose smoke test")
    parser.add_argument("--unit-tests", action="store_true", help="Also run the Linux updater test suite")
    args = parser.parse_args()
    check_fresh_install_defaults()

    if args.unit_tests:
        # Windows skips shell/symlink tests. Their fake Docker CLI needs an executable tmpfs.
        subprocess.run([
            *ISOLATED_RUN, "--tmpfs", "/tmp:exec,nosuid,nodev",
            "--mount", f"type=bind,src={ROOT / 'updater'},dst=/work/updater,readonly",
            "--mount", f"type=bind,src={ROOT / 'scripts/docker-update.sh'},dst=/work/scripts/docker-update.sh,readonly",
            "-w", "/work", "python:3.12-slim", "python", "-B", "-m", "unittest", "discover", "-s", "updater/tests",
        ], cwd=ROOT, check=True)

    # Compose needs a Linux container path even when invoked from Windows.
    env = {**os.environ, "LG_DEPLOY_DIR": "/opt/learngraph/deploy" if os.name == "nt" else str(ROOT)}
    for override in (None, "sandbox", "updater", "updater-service"):
        files = ["-f", "docker-compose.yml"]
        if override:
            files.extend(["-f", f"docker-compose.{override}.yml"])
        subprocess.run(["docker", "compose", *files, "config", "--quiet"], cwd=ROOT,
                       env=env if override == "updater-service" else None, check=True)

    # Run by image ID so local checks never replace a deployment tag.
    tag = ["--tag", args.tag] if args.tag else []
    image = subprocess.check_output(["docker", "build", "--load", "--quiet", *tag, "updater"],
                                    cwd=ROOT, text=True).strip()
    subprocess.run([*ISOLATED_RUN, "--tmpfs", "/tmp", "-w", "/tmp",
                    image, "--sidecar", "--init-only"], cwd=ROOT, check=True)


if __name__ == "__main__":
    main()
